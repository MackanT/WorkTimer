"""Update sends only what changed (src/work_items.py's load and update, spec
next-ui-build-7 D6), and NiceGUI's update dialog, which loads and saves
through them (src/ui/work_item_handlers.py).

- `load` gives the cached row's type, title, project and parent (matched by
  customer + id) with the tracker's live values and description, written
  through to the copy; not connected, the cached values.
- `update` sends only the keys it gets: no re-sent board column, so an item in
  a split column's Done half stays there, and "" clears the assignee or the
  description. A refused column move is a failure; Jira's refused transition
  after its fields saved is a warning. The copy gets what the tracker kept.
- The dialog sends only the fields the user changed and that differ from
  what it loaded; its hidden board column never goes unless "Move to Column"
  changed, and Assigned To's clear unassigns.

On the Demo trackers (ticket 01), as the seed makes them: Demo Webshop
(Webshop on Agile, Data Platform on a Basic process) and Demo Helpdesk (the
Jira-like Demo, whose ids repeat the Webshop's), both on the tracker row
"Demo tracker", their items cached in a throwaway Postgres as a sync caches
them. The dialog's widgets are stand-ins with the NiceGUI surface the
handlers use: a value set by the code is no edit, `user_sets` is one (the
browser's update event).
"""

import asyncio
import logging
import re
import threading
from pathlib import Path
from types import SimpleNamespace

import pandas as pd
import pytest
import yaml

from src import board_data, work_items
from src.globals import TrackerEngine
from src.tracker_manager import TrackerManager
from src.trackers.demo import DONE_HALF, HELPDESK, REFUSED_ID, REFUSED_MESSAGE, WEBSHOP
from src.trackers.process import COMPLETED, IN_PROGRESS
from src.ui import work_item_handlers
from src.ui.work_item_handlers import LoadedItem, WorkItemHandlers
from src.work_items import Detail, UpdateResult

pytestmark = pytest.mark.postgres

_log = logging.getLogger("test_work_item_update")

SHOP, HELP = "Demo Webshop", "Demo Helpdesk"
TRACKER = "Demo tracker"
REPO = Path(__file__).resolve().parents[1]

STATE, ASSIGNED, PRIORITY, DESCRIPTION = (
    "System.State", "System.AssignedTo", "Microsoft.VSTS.Common.Priority",
    "System.Description")

HELPDESK_REFUSAL = ("Updated work item 102 — The workflow allows no move from 'In Review' to "
                    "'To Do' (allowed: Done, In Progress)")


class _QueryEngine:
    """The data layer as the engine calls it (QueryEngine.function_db): each
    call in a worker thread."""

    def __init__(self, db):
        self.db = db

    async def function_db(self, name, *args, **kwargs):
        return await asyncio.to_thread(getattr(self.db, name), *args, **kwargs)


def _row(customer, project):
    return {"customer_name": customer, "integration_type": "demo", "pat_token": None,
            "org_url": None, "tracker_project": project}


@pytest.fixture
def engine(db, monkeypatch):
    """The user's engine: both customers connected to the Demo tracker, their
    items synced into the cache and loaded as load_df loads them."""
    monkeypatch.setenv("WORKTIMER_DEMO", "1")
    for name in (SHOP, HELP):
        db.insert_customer(name, "2026-01-01", 1000)
    engine = TrackerEngine(query_engine=_QueryEngine(db), log_engine=_log)
    engine.manager = TrackerManager(pd.DataFrame([_row(SHOP, WEBSHOP), _row(HELP, HELPDESK)]),
                                    _log)
    engine._tracker_names = {SHOP: TRACKER, HELP: TRACKER}
    engine.preload_started = True  # WorkItemHandlers' column preload: not in these tests
    db.update_devops_data(pd.concat([c.fetch_work_items() for c in engine.manager.clients.values()],
                                    ignore_index=True), mode="replace")
    loop = asyncio.new_event_loop()  # its own loop: the tests' stays untouched
    try:
        loop.run_until_complete(engine.load_df())
    finally:
        loop.close()
    return engine


def _cached(db, customer, wid) -> dict:
    """The item's row in the cache (the database)."""
    df = db.get_visible_devops_items()
    return df[(df["customer_name"] == customer) & (df["id"] == wid)].iloc[0].to_dict()


def _item(engine, customer, wid) -> dict:
    """The item as its tracker holds it."""
    return engine.manager.clients[customer]._items[wid]


def _where(record) -> tuple:
    return (record["state"], record["board_column"], int(record["board_column_done"]))


def _spy(engine, customer, monkeypatch) -> list:
    """The calls the customer's tracker gets, as (method, arguments)."""
    calls = []
    client = engine.manager.clients[customer]
    for name in ("update_work_item_fields", "set_board_column", "get_work_item_description"):
        def record(*args, _name=name, _call=getattr(client, name), **kwargs):
            calls.append((_name, args))
            return _call(*args, **kwargs)
        monkeypatch.setattr(client, name, record)
    return calls


def _sent(calls) -> list:
    """The writes among the calls."""
    return [call for call in calls if call[0] != "get_work_item_description"]


# ── load ────────────────────────────────────────────────────────────────────


async def test_load_gives_the_cached_row_and_the_trackers_live_values(engine):
    frame = engine.df

    detail = await work_items.load(engine, SHOP, 109)

    assert detail == Detail(
        customer=SHOP, id=109, type="User Story", title="Pay by invoice", project=WEBSHOP,
        parent=board_data.Parent(108, "Feature", "Payment options"), state="Active",
        column="Active", done_half=True, assignee=None, priority=2,
        description="Pay by invoice. A made-up work item of the Demo tracker.")
    assert engine.df is frame  # the copy holds the live values already: nothing written


async def test_load_writes_the_live_values_through_but_never_the_changed_date(engine, db):
    # Someone changed 106 in the tracker since the last sync.
    engine.manager.clients[SHOP].update_work_item_fields(
        106, {STATE: "Active", ASSIGNED: "Sam Demo", PRIORITY: 1})
    changed = _cached(db, SHOP, 106)["changed_date"]

    detail = await work_items.load(engine, SHOP, 106)

    assert (detail.state, detail.column, detail.assignee, detail.priority) == (
        "Active", "Active", "Sam Demo", 1)
    cached = _cached(db, SHOP, 106)
    assert _where(cached) == ("Active", "Active", 0)
    assert (cached["assigned_to"], cached["priority"]) == ("Sam Demo", 1)
    # The incremental sync starts from the newest changed date cached.
    assert cached["changed_date"] == changed
    row = board_data.cached_row(engine, SHOP, 106)
    assert (row["state"], row["state_category"], row["assigned_to"]) == (
        "Active", IN_PROGRESS, "Sam Demo")


async def test_load_of_a_helpdesk_item_has_its_status_as_its_column(engine):
    detail = await work_items.load(engine, HELP, 102)

    assert detail == Detail(
        customer=HELP, id=102, type="Story",
        title="HELP-119 Reset a password without calling support", project=None,
        parent=board_data.Parent(101, "Epic", "HELP-118 Customer portal"), state="In Review",
        column="In Review", done_half=False, assignee="Robin Demo", priority=2,
        description="Reset a password without calling support. A made-up issue of the "
                    "Jira-like Demo.")
    # A done status is no Done half: Jira's flag is its status category.
    assert (await work_items.load(engine, HELP, 103)).done_half is False


async def test_load_converts_azures_html_and_gives_its_unique_name(engine, db, monkeypatch):
    """Azure's answer (a fake on the Demo connection): the description is
    HTML, the assignee an identity; the cache keeps the display name, as the
    sync writes it."""
    live = {"board_column": "Active", "board_column_done": False, "state": "Active",
            "assigned_to": "Alex Demo",
            "assigned_to_raw": {"displayName": "Alex Demo", "uniqueName": "alex@demo.invalid"},
            "priority": 1, "changed_date": "2026-12-01T10:00:00Z"}
    monkeypatch.setattr(engine.manager.clients[SHOP], "get_work_item_description",
                        lambda wid: (True, "<p>The <strong>summary</strong> beside the form</p>",
                                     "html", live))

    detail = await work_items.load(engine, SHOP, 103)

    assert detail.description == "The **summary** beside the form"
    assert detail.assignee == "alex@demo.invalid"
    cached = _cached(db, SHOP, 103)
    assert (cached["assigned_to"], cached["priority"]) == ("Alex Demo", 1)


async def test_load_without_a_connection_gives_the_cached_values(engine, db):
    engine.manager.clients.pop(HELP)  # its connection failed

    detail = await work_items.load(engine, HELP, 102)

    assert detail == Detail(
        customer=HELP, id=102, type="Story",
        title="HELP-119 Reset a password without calling support", project=None,
        parent=board_data.Parent(101, "Epic", "HELP-118 Customer portal"), state="In Review",
        column="In Review", done_half=False, assignee="Robin Demo", priority=2,
        description="Reset a password without calling support. A made-up issue of the "
                    "Jira-like Demo.",
        connected=False, message=f"Not connected to {TRACKER}")


async def test_a_failed_read_gives_the_cached_values_and_why(engine, db, monkeypatch):
    before = db.get_visible_devops_items()
    monkeypatch.setattr(engine.manager.clients[SHOP], "get_work_item_description",
                        lambda wid: (False, "Error fetching work item 106: timed out",
                                     "markdown", {}))

    detail = await work_items.load(engine, SHOP, 106)

    assert detail.connected and detail.state == "New"
    assert detail.message == f"{TRACKER} says “Error fetching work item 106: timed out”"
    pd.testing.assert_frame_equal(db.get_visible_devops_items(), before)


async def test_load_of_an_item_the_cache_does_not_hold(engine):
    assert await work_items.load(engine, SHOP, 999) is None
    assert await work_items.load(None, SHOP, 106) is None


# ── update ──────────────────────────────────────────────────────────────────


async def test_a_priority_update_sends_only_the_priority_and_keeps_the_done_half(
        engine, db, monkeypatch):
    assert 109 in DONE_HALF and _where(_cached(db, SHOP, 109)) == ("Active", "Active", 1)
    calls = _spy(engine, SHOP, monkeypatch)

    result = await work_items.update(engine, SHOP, 109, {"priority": 1})

    assert result == UpdateResult(True, "#109 updated: Priority", ("priority",), None,
                                  {"priority": 1})
    assert calls == [("update_work_item_fields", (109, {PRIORITY: 1}, True))]  # no column
    assert (_item(engine, SHOP, 109)["priority"], _item(engine, SHOP, 109)["board_column_done"]
            ) == (1, 1)
    cached = _cached(db, SHOP, 109)
    assert _where(cached) == ("Active", "Active", 1) and cached["priority"] == 1
    card = board_data.card(engine, SHOP, 109)
    assert (card.priority, card.column, card.done_half) == (1, "Active", True)


async def test_a_state_update_sends_only_the_state(engine, db, monkeypatch):
    calls = _spy(engine, SHOP, monkeypatch)

    result = await work_items.update(engine, SHOP, 106, {"state": "Active"})

    assert result == UpdateResult(True, "#106 updated: State", ("state",), None,
                                  {"state": "Active", "board_column": "Active"})
    assert _sent(calls) == [("update_work_item_fields", (106, {STATE: "Active"}, True))]
    assert _cached(db, SHOP, 106)["state"] == "Active"
    row = board_data.cached_row(engine, SHOP, 106)
    assert (row["state"], row["state_category"]) == ("Active", IN_PROGRESS)


async def test_an_emptied_description_is_sent_as_a_clear(engine, monkeypatch):
    calls = _spy(engine, SHOP, monkeypatch)

    result = await work_items.update(engine, SHOP, 106, {"description": ""})

    assert (result.ok, result.sent, result.fields) == (True, ("description",), {})
    assert calls == [("update_work_item_fields", (106, {DESCRIPTION: ""}, True))]
    assert _item(engine, SHOP, 106)["description"] == ""


@pytest.mark.parametrize(("customer", "wid", "before"), [
    (SHOP, 103, "Alex Demo"), (HELP, 102, "Robin Demo")])
async def test_an_empty_assignee_unassigns(engine, db, monkeypatch, customer, wid, before):
    assert _cached(db, customer, wid)["assigned_to"] == before
    calls = _spy(engine, customer, monkeypatch)

    result = await work_items.update(engine, customer, wid, {"assignee": ""})

    assert result == UpdateResult(True, f"#{wid} updated: Assigned To", ("assignee",), None,
                                  {"assigned_to": ""})
    assert calls == [("update_work_item_fields", (wid, {ASSIGNED: ""}, True))]
    assert _item(engine, customer, wid)["assigned_to"] == ""
    assert _cached(db, customer, wid)["assigned_to"] == ""
    assert board_data.card(engine, customer, wid).assignee is None


async def test_a_column_the_tracker_refuses_is_a_failure(engine, db, monkeypatch):
    refusal = f"{TRACKER} says “{REFUSED_MESSAGE}”"
    before, frame = db.get_visible_devops_items(), engine.df

    alone = await work_items.update(engine, SHOP, REFUSED_ID, {"column": "Closed"})

    assert alone == UpdateResult(False, refusal)
    pd.testing.assert_frame_equal(db.get_visible_devops_items(), before)
    assert engine.df is frame

    # The fields first: saved and cached, and the failure says the move was not.
    calls = _spy(engine, SHOP, monkeypatch)
    after_fields = await work_items.update(engine, SHOP, REFUSED_ID,
                                           {"priority": 1, "column": "Closed"})

    assert after_fields == UpdateResult(
        False, f"Saved Priority, but #{REFUSED_ID} was not moved to Closed: {refusal}",
        ("priority",), None, {"priority": 1})
    assert calls == [("update_work_item_fields", (REFUSED_ID, {PRIORITY: 1}, True)),
                     ("set_board_column", (REFUSED_ID, "Closed"))]
    cached = _cached(db, SHOP, REFUSED_ID)
    assert _where(cached) == ("Resolved", "Resolved", 0) and cached["priority"] == 1


async def test_a_refused_field_save_saves_and_caches_nothing(engine, db):
    # Its state change is refused: the whole save is, as Azure's one PATCH.
    before = db.get_visible_devops_items()

    result = await work_items.update(engine, SHOP, REFUSED_ID, {"state": "Closed", "priority": 1})

    assert result == UpdateResult(False, f"{TRACKER} says “{REFUSED_MESSAGE}”")
    assert (_item(engine, SHOP, REFUSED_ID)["state"], _item(engine, SHOP, REFUSED_ID)["priority"]
            ) == ("Resolved", 2)
    pd.testing.assert_frame_equal(db.get_visible_devops_items(), before)


@pytest.mark.parametrize(("answer", "message"), [
    ((False, "Error updating work item 106: timed out"),
     f"{TRACKER} says “Error updating work item 106: timed out”"),
    ((False, "The Demo tracker has no field X"), "The Demo tracker has no field X"),
    ((False, ""), f"{TRACKER} refused the update"),
    (RuntimeError("timed out"), f"Could not reach {TRACKER}: timed out"),
])
async def test_every_refused_save_names_the_tracker(engine, db, monkeypatch, answer, message):
    before = db.get_visible_devops_items()

    def update_work_item_fields(work_item_id, fields, markdown=False):
        if isinstance(answer, Exception):
            raise answer
        return answer
    monkeypatch.setattr(engine.manager.clients[SHOP], "update_work_item_fields",
                        update_work_item_fields)

    assert await work_items.update(engine, SHOP, 106, {"priority": 1}) == UpdateResult(
        False, message)
    pd.testing.assert_frame_equal(db.get_visible_devops_items(), before)


async def test_the_helpdesks_refused_transition_is_a_warning(engine, db, monkeypatch):
    calls = _spy(engine, HELP, monkeypatch)

    result = await work_items.update(engine, HELP, 102, {"state": "To Do", "priority": 1})

    # The fields saved; the copy gets what the tracker kept: the priority,
    # not the state it refused.
    assert result == UpdateResult(True, HELPDESK_REFUSAL, ("state", "priority"),
                                  HELPDESK_REFUSAL, {"priority": 1})
    assert _sent(calls) == [("update_work_item_fields",
                             (102, {STATE: "To Do", PRIORITY: 1}, True))]
    assert (_item(engine, HELP, 102)["state"], _item(engine, HELP, 102)["priority"]) == (
        "In Review", 1)
    cached = _cached(db, HELP, 102)
    assert _where(cached) == ("In Review", "In Review", 0) and cached["priority"] == 1


async def test_a_helpdesk_status_change_is_its_column_too(engine, db):
    result = await work_items.update(engine, HELP, 102, {"state": "Done"})

    assert result == UpdateResult(True, "#102 updated: State", ("state",), None,
                                  {"state": "Done", "board_column": "Done",
                                   "board_column_done": 1})
    assert _where(_cached(db, HELP, 102)) == ("Done", "Done", 1)
    assert board_data.cached_row(engine, HELP, 102)["state_category"] == COMPLETED


async def test_the_same_id_in_two_customers_loads_and_saves_the_right_one(engine, db):
    help_item = await work_items.load(engine, HELP, 106)
    shop_item = await work_items.load(engine, SHOP, 106)
    assert (help_item.title, help_item.parent.title) == (
        "HELP-123 Attach files to a ticket", "HELP-118 Customer portal")
    assert (shop_item.title, shop_item.parent.title) == (
        "Save the delivery address for next time", "One-page checkout")

    assert (await work_items.update(engine, HELP, 106, {"priority": 4})).ok
    assert (await work_items.update(engine, SHOP, 106, {"assignee": "Robin Demo"})).ok

    shop, desk = _cached(db, SHOP, 106), _cached(db, HELP, 106)
    assert (shop["priority"], shop["assigned_to"]) == (3, "Robin Demo")
    assert (desk["priority"], desk["assigned_to"]) == (4, "Sam Demo")
    assert (_item(engine, SHOP, 106)["priority"], _item(engine, HELP, 106)["assigned_to"]) == (
        3, "Sam Demo")
    assert board_data.cached_row(engine, SHOP, 106)["priority"] == 3


async def test_with_no_connection_nothing_is_sent(engine, db):
    before = db.get_visible_devops_items()
    client = engine.manager.clients.pop(HELP)  # its connection failed

    result = await work_items.update(engine, HELP, 102, {"priority": 1})

    assert result == UpdateResult(False, f"Not connected to {TRACKER}", connected=False)
    assert client._items[102]["priority"] == 2

    engine.manager = None  # the trackers still connect
    assert await work_items.update(engine, SHOP, 106, {"priority": 1}) == UpdateResult(
        False, f"Not connected to {TRACKER}", connected=False)
    assert await work_items.update(None, SHOP, 106, {"priority": 1}) == UpdateResult(
        False, "Not connected to the tracker", connected=False)
    pd.testing.assert_frame_equal(db.get_visible_devops_items(), before)


async def test_nothing_to_update_sends_nothing(engine, monkeypatch):
    calls = _spy(engine, SHOP, monkeypatch)

    assert await work_items.update(engine, SHOP, 106, {}) == UpdateResult(
        True, "#106: nothing to update")
    assert await work_items.update(engine, SHOP, 106, {"state": None, "assignee": None}) == (
        UpdateResult(True, "#106: nothing to update"))
    assert calls == []
    result = await work_items.update(engine, SHOP, 999, {"priority": 1})
    assert not result.ok and result.connected and "#999" in result.message


@pytest.mark.parametrize("changes", [
    {"title": "A new title"}, {"state": ""}, {"column": " "}, {"priority": "high"}])
async def test_an_update_refuses_what_it_cannot_send(engine, changes):
    with pytest.raises(ValueError):
        await work_items.update(engine, SHOP, 106, changes)


async def test_the_tracker_is_called_in_a_worker_thread(engine, monkeypatch):
    threads = []
    client = engine.manager.clients[SHOP]
    for name in ("update_work_item_fields", "get_work_item_description"):
        def record(*args, _call=getattr(client, name), **kwargs):
            threads.append(threading.current_thread())
            return _call(*args, **kwargs)
        monkeypatch.setattr(client, name, record)

    await work_items.load(engine, SHOP, 106)
    await work_items.update(engine, SHOP, 106, {"priority": 1})

    assert len(threads) == 2 and threading.main_thread() not in threads


# ── NiceGUI's update dialog ─────────────────────────────────────────────────


class _Element:
    """A NiceGUI element as the handlers use one."""

    def __init__(self, prop):
        self.VALUE_PROP, self.value, self.options = prop, None, []
        self.handlers, self.given = [], []

    def on(self, event, handler):
        self.handlers.append((event, handler))

    def props(self, text):
        self.given.append(text)

    def update(self):
        pass

    def set_value(self, value):
        self.value = value

    def user_sets(self, value):
        """The user's change: the value, then the browser's update event."""
        self.value = value
        for event, handler in self.handlers:
            if event == f"update:{self.VALUE_PROP}":
                handler(SimpleNamespace(args=value))


class _Widget:
    """A form field (dynamic_widgets' DynamicWidget) over an _Element."""

    def __init__(self, name, prop="model-value"):
        self.name, self.widget = name, _Element(prop)

    @property
    def value(self):
        return self.widget.value

    @value.setter
    def value(self, value):
        self.widget.value = value

    def set_value(self, value):
        self.widget.value = value

    def on(self, event, handler):
        self.widget.on(event, handler)

    async def refresh(self):
        pass


def _form(customer, wid, wtype, title) -> dict:
    """The update form's fields, as open_work_item_dialog prefills them."""
    widgets = {name: _Widget(name) for name in (
        "customer_name", "work_item", "state", "assigned_to", "priority", "current_column",
        "board_column")}
    widgets["description_editor"] = _Widget("description_editor", prop="value")
    widgets["customer_name"].value = customer
    widgets["work_item"].value = f"{wtype}: {wid} - {title}"
    return widgets


async def _dialog(engine, customer, wid, wtype, title):
    """(handlers, widgets, what it loaded) of an update dialog, loaded."""
    handlers, loaded = WorkItemHandlers(engine, _log), LoadedItem()
    widgets = _form(customer, wid, wtype, title)
    await handlers.setup_update_tab_handlers(widgets, loaded)()
    return handlers, widgets, loaded


async def test_the_dialog_sends_only_the_field_the_user_changed(engine, db, monkeypatch):
    handlers, widgets, loaded = await _dialog(engine, SHOP, 109, "User Story", "Pay by invoice")
    assert {name: widgets[name].value for name in (
        "state", "assigned_to", "priority", "current_column", "board_column")} == {
        "state": "Active", "assigned_to": None, "priority": "2", "current_column": "Active",
        "board_column": "Active"}
    assert widgets["description_editor"].value == (
        "Pay by invoice. A made-up work item of the Demo tracker.")
    calls = _spy(engine, SHOP, monkeypatch)

    # The form's own change (a refresh, a prefill) is no edit; the priority is.
    widgets["state"].value = "Closed"
    widgets["priority"].widget.user_sets("1")
    result = await handlers.update_work_item(widgets, loaded)

    assert (result.ok, result.sent) == (True, ("priority",))
    # The hidden board column is not sent: 109 stays in Active's Done half.
    assert calls == [("update_work_item_fields", (109, {PRIORITY: 1}, True))]
    assert board_data.card(engine, SHOP, 109).done_half
    assert _where(_cached(db, SHOP, 109)) == ("Active", "Active", 1)


async def test_the_dialog_sends_the_board_column_only_when_move_to_column_changed(
        engine, db, monkeypatch):
    handlers, widgets, loaded = await _dialog(engine, SHOP, 109, "User Story", "Pay by invoice")
    calls = _spy(engine, SHOP, monkeypatch)

    widgets["board_column"].widget.user_sets("Active")  # touched, but where it is
    assert loaded.changes(widgets) == {}
    widgets["board_column"].widget.user_sets("Resolved")
    result = await handlers.update_work_item(widgets, loaded)

    assert (result.ok, result.sent) == (True, ("column",))
    assert calls == [("set_board_column", (109, "Resolved"))]
    assert _where(_cached(db, SHOP, 109)) == ("Resolved", "Resolved", 0)


async def test_the_dialog_sends_an_emptied_description_but_not_an_unchanged_one(
        engine, monkeypatch):
    handlers, widgets, loaded = await _dialog(
        engine, SHOP, 106, "User Story", "Save the delivery address for next time")
    text = widgets["description_editor"].value
    calls = _spy(engine, SHOP, monkeypatch)

    widgets["description_editor"].widget.user_sets(text)  # typed, and back as it was
    unchanged = await handlers.update_work_item(widgets, loaded)
    widgets["description_editor"].widget.user_sets("")
    emptied = await handlers.update_work_item(widgets, loaded)

    assert (unchanged.ok, unchanged.sent) == (True, ())
    assert (emptied.ok, emptied.sent) == (True, ("description",))
    assert calls == [("update_work_item_fields", (106, {DESCRIPTION: ""}, True))]
    assert _item(engine, SHOP, 106)["description"] == ""


async def test_the_dialogs_cleared_assignee_unassigns(engine, db):
    handlers, widgets, loaded = await _dialog(
        engine, SHOP, 103, "User Story", "Show the order summary beside the payment form")
    assigned = widgets["assigned_to"].widget
    # The current assignee is offered, so it shows; the select can be cleared.
    assert (assigned.value, assigned.options, "clearable" in assigned.given) == (
        "Alex Demo", ["Alex Demo"], True)

    assigned.user_sets(None)  # the select's clear
    result = await handlers.update_work_item(widgets, loaded)

    assert (result.ok, result.sent) == (True, ("assignee",))
    assert _item(engine, SHOP, 103)["assigned_to"] == ""
    assert _cached(db, SHOP, 103)["assigned_to"] == ""


async def test_the_dialog_reports_a_refused_column_and_keeps_what_saved(engine, monkeypatch):
    handlers, widgets, loaded = await _dialog(
        engine, SHOP, REFUSED_ID, "User Story", "Check postal codes while typing")

    widgets["priority"].widget.user_sets("1")
    widgets["board_column"].widget.user_sets("Closed")
    first = await handlers.update_work_item(widgets, loaded)
    calls = _spy(engine, SHOP, monkeypatch)
    again = await handlers.update_work_item(widgets, loaded)

    assert (first.ok, first.sent) == (False, ("priority",))
    assert first.message.endswith(f"{TRACKER} says “{REFUSED_MESSAGE}”")
    # The priority saved: trying again sends only the column.
    assert not again.ok and calls == [("set_board_column", (REFUSED_ID, "Closed"))]


async def test_the_dialog_gets_the_helpdesks_warning(engine):
    handlers, widgets, loaded = await _dialog(
        engine, HELP, 102, "Story", "HELP-119 Reset a password without calling support")
    assert (widgets["state"].value, widgets["current_column"].value) == ("In Review", "In Review")

    widgets["state"].widget.user_sets("To Do")
    result = await handlers.update_work_item(widgets, loaded)

    assert (result.ok, result.warning) == (True, HELPDESK_REFUSAL)


async def test_the_dialog_without_a_connection_shows_the_cached_values(engine, monkeypatch):
    notified = []
    monkeypatch.setattr(work_item_handlers, "ui", SimpleNamespace(
        notify=lambda message, **kwargs: notified.append((message, kwargs.get("type")))))
    engine.manager.clients.pop(HELP)

    handlers, widgets, loaded = await _dialog(
        engine, HELP, 102, "Story", "HELP-119 Reset a password without calling support")
    widgets["priority"].widget.user_sets("1")
    result = await handlers.update_work_item(widgets, loaded)

    assert notified == [(f"Not connected to {TRACKER}. These are the values from the last "
                         "sync.", "warning")]
    assert (widgets["state"].value, widgets["assigned_to"].value) == ("In Review", "Robin Demo")
    assert result == UpdateResult(False, f"Not connected to {TRACKER}", connected=False)


async def test_the_dialog_saves_nothing_before_it_loaded(engine):
    handlers = WorkItemHandlers(engine, _log)
    widgets = _form(SHOP, 106, "User Story", "Save the delivery address for next time")

    assert await handlers.update_work_item(widgets, LoadedItem()) == UpdateResult(
        False, "The work item's details have not loaded")


# ── the forms' configuration ────────────────────────────────────────────────


def test_the_update_form_takes_an_empty_description_and_the_add_form_does_not():
    ui_yaml = yaml.safe_load((REPO / "config" / "config_ui.yml").read_text("utf-8"))
    forms = ui_yaml["board_devops_forms"]

    def description(form):
        return next(f for f in forms[form]["fields"] if f.get("name") == "description_editor")

    assert description("update")["optional"] is True
    assert description("add")["optional"] is False  # until build 8


def test_board_settings_name_no_terminal_states():
    """The one Done rule (board_data) replaced them in ticket 04: nothing
    reads them, and they are gone."""
    ui_yaml = yaml.safe_load((REPO / "config" / "config_ui.yml").read_text("utf-8"))
    assert "terminal_states" not in ui_yaml["board_settings"]
    readers = [path.relative_to(REPO) for path in (REPO / "src").rglob("*.py")
               if re.search(r"""["']terminal_states["']""", path.read_text("utf-8"))]
    assert readers == []
