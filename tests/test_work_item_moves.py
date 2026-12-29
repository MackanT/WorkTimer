"""A move reaches the tracker first (src/work_items.py, spec next-ui-build-7
D5): the tracker is called, and WorkTimer's copy (the cached row and the
engine's frame) is written only once it accepted. A refused move changes
nothing and answers the tracker's own message; with no connection the move
is refused.

On the Demo trackers (ticket 01), as the seed makes them: Demo Webshop
(Webshop on Agile, Data Platform on a Basic process) and Demo Helpdesk (the
Jira-like Demo, whose ids repeat the Webshop's), both on the tracker row
"Demo tracker", their items cached in a throwaway Postgres as a sync caches
them.
"""

import asyncio
import logging
import threading

import pandas as pd
import pytest

from src import board_data, work_items, work_tree
from src import tracker_manager as tm
from src.globals import TrackerEngine
from src.tracker_manager import AzureDevOpsClient, TrackerManager
from src.trackers.demo import (DATA_PLATFORM, DONE_HALF, HELPDESK, REFUSED_ID, REFUSED_MESSAGE,
                               WEBSHOP)
from src.trackers.process import COMPLETED, IN_PROGRESS, PROPOSED, RESOLVED
from src.work_items import MoveResult, UpdateResult

pytestmark = pytest.mark.postgres

_log = logging.getLogger("test_work_item_moves")

SHOP, HELP = "Demo Webshop", "Demo Helpdesk"
TRACKER = "Demo tracker"
SHOP_TAB = f"{SHOP} · {WEBSHOP}"  # its tab: the customer has two projects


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


def _tracker(engine, customer, wid) -> pd.Series:
    """The item as its tracker holds it."""
    return engine.manager.clients[customer].fetch_work_items().set_index("id").loc[wid]


def _where(record) -> tuple:
    return (record["state"], record["board_column"], int(record["board_column_done"]))


def _on_board(items, wid):
    """The card `wid` among a board_data answer's columns, or None."""
    return next((card for column in items.columns for card in column.cards if card.id == wid),
                None)


def _tree_row(engine, customer, project, wid):
    """The item's row in its tab's Hierarchy (work_tree), done ones shown."""
    tree = work_tree.tree(engine, customer, project, closed=True)
    return next(row for row in _rows(tree.rows) if row.id == wid)


def _rows(rows):
    """Every row of a tree, its folded tasks too."""
    for row in rows:
        yield row
        if row.tasks is not None:
            yield from _rows(row.tasks.rows)


def _refuse_calls(engine, customer, monkeypatch):
    """The customer's tracker fails the test if it is called."""
    def called(*args, **kwargs):
        raise AssertionError("the tracker was called")
    client = engine.manager.clients[customer]
    monkeypatch.setattr(client, "set_board_column", called)
    monkeypatch.setattr(client, "update_work_item_fields", called)


# ── accepted ────────────────────────────────────────────────────────────────


async def test_a_webshop_move_reaches_the_tracker_then_the_cache(engine, db):
    result = await work_items.move(engine, SHOP, 106, column="Active")

    assert result == MoveResult(True, "#106: New → Active",
                                {"state": "Active", "board_column": "Active",
                                 "board_column_done": 0}, moved=True)
    assert _tracker(engine, SHOP, 106)["board_column"] == "Active"
    # The cache, matched by customer + id, and the engine's frame, which the
    # board reads: the column, and the state the tracker says the column gave
    # it (D17's Q32), with its process's category in the frame.
    assert _where(_cached(db, SHOP, 106)) == ("Active", "Active", 0)
    row = board_data.cached_row(engine, SHOP, 106)
    assert _where(row) == ("Active", "Active", 0) and row["state_category"] == IN_PROGRESS
    # The Helpdesk's own 106 stays.
    assert _where(_cached(db, HELP, 106)) == ("In Progress", "In Progress", 0)


async def test_a_column_move_takes_the_card_out_of_a_done_half(engine, db):
    assert 109 in DONE_HALF and _where(_cached(db, SHOP, 109)) == ("Active", "Active", 1)

    result = await work_items.move(engine, SHOP, 109, column="Resolved")

    # An Azure move still writes 0: the Done half is left.
    assert result.ok and result.fields == {"state": "Resolved", "board_column": "Resolved",
                                           "board_column_done": 0}
    assert int(_tracker(engine, SHOP, 109)["board_column_done"]) == 0
    assert _cached(db, SHOP, 109)["board_column_done"] == 0
    assert board_data.cached_row(engine, SHOP, 109)["board_column_done"] == 0
    # Moved out of Active's Done half, it is not done: on the board, a card in
    # Resolved and not in the Done zone; in the tree, not done.
    items = board_data.tab_items(engine, SHOP_TAB, "User Story")
    card = _on_board(items, 109)
    assert (card.column, card.done_half) == ("Resolved", False)
    assert 109 not in [c.id for c in items.done.recent]
    assert not _tree_row(engine, SHOP, WEBSHOP, 109).done


async def test_a_move_on_the_task_level_changes_the_state(engine, db):
    # Task 105 has no board: its columns are its states.
    result = await work_items.move(engine, SHOP, 105, column="Active")

    assert result == MoveResult(True, "#105: New → Active", {"state": "Active"}, moved=True)
    assert _tracker(engine, SHOP, 105)["state"] == "Active"
    assert _cached(db, SHOP, 105)["state"] == "Active"
    row = board_data.cached_row(engine, SHOP, 105)
    assert (row["state"], row["state_category"]) == ("Active", IN_PROGRESS)


async def test_a_helpdesk_move_is_a_transition_that_moves_the_status(engine, db):
    # The status is the column: both are written, and the Done flag its sync
    # reads from the status's category.
    result = await work_items.move(engine, HELP, 102, column="Done")

    assert result == MoveResult(True, "#102: In Review → Done",
                                {"state": "Done", "board_column": "Done",
                                 "board_column_done": 1}, moved=True)
    assert _where(_tracker(engine, HELP, 102)) == ("Done", "Done", 1)
    assert _where(_cached(db, HELP, 102)) == ("Done", "Done", 1)
    assert board_data.cached_row(engine, HELP, 102)["state_category"] == COMPLETED
    assert _where(_cached(db, SHOP, 102)) == ("Active", "Active", 0)  # the Webshop's 102


# ── the copy matches the tracker (D17's Q32) ────────────────────────────────


async def test_a_drop_on_the_done_zone_lands_in_the_done_zone(engine, db):
    """Webshop 103 dropped on the Done zone, its done column: the column's
    state comes with the move, so the copy holds Closed (Completed) and the
    board shows the card in the Done zone, with no "Closed" column holding an
    item that is not done."""
    before = board_data.tab_items(engine, SHOP_TAB, "User Story")
    assert _on_board(before, 103).column == "Active"
    assert before.done.column == "Closed" and before.done.count == 2  # 110 and 117

    result = await work_items.move(engine, SHOP, 103, column=before.done.column)

    assert result == MoveResult(True, "#103: Active → Closed",
                                {"state": "Closed", "board_column": "Closed",
                                 "board_column_done": 0}, moved=True)
    assert _where(_cached(db, SHOP, 103)) == ("Closed", "Closed", 0)
    row = board_data.cached_row(engine, SHOP, 103)
    assert (row["state"], row["state_category"]) == ("Closed", COMPLETED)
    after = board_data.tab_items(engine, SHOP_TAB, "User Story")
    assert "Closed" not in [c.name for c in after.columns]
    assert _on_board(after, 103) is None
    assert (after.done.column, after.done.count) == ("Closed", 3)
    assert 103 in [c.id for c in after.done.recent]
    assert _tree_row(engine, SHOP, WEBSHOP, 103).done


@pytest.mark.parametrize(("customer", "wid", "key", "wtype"), [
    (SHOP, 103, SHOP_TAB, "User Story"),  # Azure-like: the column's state
    (HELP, 102, HELP, "Story"),           # Jira-like: a status in the Done category
])
async def test_nicegui_boards_dropped_card_leaves_the_board(engine, customer, wid, key, wtype):
    """NiceGUI's Board drops through the same move (src/pages/board.py's
    _move) and draws board_data.tab_items as it does here (_items): the card
    dropped on the Done zone leaves the columns for the Done zone."""
    before = board_data.tab_items(engine, key, wtype, limit=board_data.DONE_COLUMN_LIMIT)
    assert _on_board(before, wid) is not None

    result = await work_items.move(engine, customer, wid, column=before.done.column)

    assert result.ok and result.fields
    after = board_data.tab_items(engine, key, wtype, limit=board_data.DONE_COLUMN_LIMIT)
    assert _on_board(after, wid) is None
    assert after.done.count == before.done.count + 1
    assert wid in [c.id for c in after.done.recent]


def _count_reads(engine, customer, monkeypatch) -> list:
    """The ids the customer's tracker is read for (get_work_item_description,
    the one call `load` and a re-read make), the reads still made."""
    reads = []
    client = engine.manager.clients[customer]

    def read(wid, _call=client.get_work_item_description):
        reads.append(wid)
        return _call(wid)
    monkeypatch.setattr(client, "get_work_item_description", read)
    return reads


@pytest.mark.parametrize(("wid", "category", "source", "fields"), [
    # New → Active: its column moves too.
    (106, IN_PROGRESS, "New", {"state": "Active", "board_column": "Active"}),
    # New → Closed: the tab's Done column.
    (106, COMPLETED, "New", {"state": "Closed", "board_column": "Closed"}),
    # Out of Active's Done half, as Azure's move takes it out.
    (113, COMPLETED, "Active", {"state": "Closed", "board_column": "Closed",
                                "board_column_done": 0}),
])
async def test_a_combined_move_on_azure_writes_the_column_the_tracker_gives(
        engine, db, monkeypatch, wid, category, source, fields):
    """A state set from the combined board moves the card on Azure (the
    Demo's state is its column): the item is read once, as update reads it,
    and the copy gets the board column and the Done half the tracker
    reports, with the state (each where it differs from the copy's)."""
    reads = _count_reads(engine, SHOP, monkeypatch)
    state = fields["state"]
    moved = (state, state, 0)

    result = await work_items.move(engine, SHOP, wid, category=category)

    assert result == MoveResult(True, f"#{wid}: {source} → {state}", fields, moved=True)
    assert reads == [wid]  # one read
    assert _where(_tracker(engine, SHOP, wid)) == moved
    assert _where(_cached(db, SHOP, wid)) == moved
    row = board_data.cached_row(engine, SHOP, wid)
    assert _where(row) == moved and row["state_category"] == category
    # On its own tab: in the tracker's column, or in the Done zone once done.
    items = board_data.tab_items(engine, SHOP_TAB, "User Story")
    card = _on_board(items, wid)
    if category == COMPLETED:
        assert card is None and wid in [c.id for c in items.done.recent]
        assert "Closed" not in [c.name for c in items.columns]
        assert _tree_row(engine, SHOP, WEBSHOP, wid).done
    else:
        assert (card.column, card.done_half) == ("Active", False)


@pytest.mark.parametrize(("wid", "category", "source", "state"), [
    (105, COMPLETED, "New", "Closed"),    # an Agile Task
    (209, IN_PROGRESS, "To Do", "Doing"),  # a Basic Task
])
async def test_a_combined_move_on_the_task_level_is_not_read_again(
        engine, db, monkeypatch, wid, category, source, state):
    """The task level has no board column, so its combined move writes the
    state alone, with no read the tracker would answer for nothing."""
    reads = _count_reads(engine, SHOP, monkeypatch)

    result = await work_items.move(engine, SHOP, wid, category=category)

    assert result == MoveResult(True, f"#{wid}: {source} → {state}", {"state": state},
                                moved=True)
    assert reads == []
    assert _tracker(engine, SHOP, wid)["state"] == _cached(db, SHOP, wid)["state"] == state


async def test_a_combined_move_keeps_the_done_half_the_tracker_reports(
        engine, db, monkeypatch):
    """A tracker that puts the card in its column's Done half after a state
    change (which the Demo never does): the copy holds it there too."""
    client = engine.manager.clients[SHOP]

    def read(wid, _call=client.get_work_item_description):
        ok, raw, fmt, live = _call(wid)
        return ok, raw, fmt, {**live, "board_column_done": 1}
    monkeypatch.setattr(client, "get_work_item_description", read)

    result = await work_items.move(engine, SHOP, 106, category=IN_PROGRESS)

    assert result.fields == {"state": "Active", "board_column": "Active",
                             "board_column_done": 1}
    assert _where(_cached(db, SHOP, 106)) == ("Active", "Active", 1)
    card = _on_board(board_data.tab_items(engine, SHOP_TAB, "User Story"), 106)
    assert (card.column, card.done_half) == ("Active", True)


@pytest.mark.parametrize("failure", [(False, "timed out", "markdown", {}),
                                     RuntimeError("timed out")])
async def test_a_combined_move_whose_column_cannot_be_read_writes_the_state(
        engine, db, monkeypatch, caplog, failure):
    def read(wid):
        if isinstance(failure, Exception):
            raise failure
        return failure
    monkeypatch.setattr(engine.manager.clients[SHOP], "get_work_item_description", read)

    with caplog.at_level(logging.WARNING, logger=_log.name):
        result = await work_items.move(engine, SHOP, 106, category=IN_PROGRESS)

    # Moved, its copy with the state but not the column: the rest follows.
    assert result == MoveResult(True, f"#106: New → Active{work_items.FOLLOWS}",
                                {"state": "Active"}, moved=True, copy_follows=True)
    assert "copy" in result.message and "next sync" in result.message
    assert _where(_tracker(engine, SHOP, 106)) == ("Active", "Active", 0)  # the tracker has it
    assert _where(_cached(db, SHOP, 106)) == ("Active", "New", 0)  # the column at the next sync
    row = board_data.cached_row(engine, SHOP, 106)
    assert (row["state"], row["state_category"]) == ("Active", IN_PROGRESS)
    assert any("#106" in r.getMessage() and "next sync" in r.getMessage()
               for r in caplog.records)


def _azure(monkeypatch, patched) -> tuple:
    """(an Azure DevOps client whose REST calls are fakes, the calls made):
    the GET finds the Kanban fields, the PATCH answers `patched` (status,
    body)."""
    calls = []

    class _Resp:
        def __init__(self, status, body):
            self.status_code, self._body, self.text = status, body, str(body)

        def json(self):
            return self._body

    def get(url, **kwargs):
        calls.append(("GET", url))
        return _Resp(200, {"fields": {"WEF_1_Kanban.Column": "Active",
                                      "WEF_1_Kanban.Column.Done": True}})

    def patch(url=None, data=None, **kwargs):
        calls.append(("PATCH", url))
        return _Resp(*patched)

    monkeypatch.setattr(tm.requests, "get", get)
    monkeypatch.setattr(tm.requests, "patch", patch)
    return AzureDevOpsClient("pat", "https://dev.azure.com/org", _log), calls


def test_azures_column_move_tells_the_state_from_its_patch_answer(monkeypatch):
    client, calls = _azure(monkeypatch, (200, {"fields": {"System.BoardColumn": "Closed",
                                                          "System.State": "Closed"}}))

    assert client.move_to_column(103, "Closed") == (
        True, "Moved work item 103 to 'Closed'", "Closed")
    assert [method for method, _url in calls] == ["GET", "PATCH"]  # as before
    # set_board_column answers as it always did, from the same one GET + PATCH.
    calls.clear()
    assert client.set_board_column(103, "Closed") == (True, "Moved work item 103 to 'Closed'")
    assert [method for method, _url in calls] == ["GET", "PATCH"]
    # TrackerManager passes it on, as set_board_column.
    manager = TrackerManager.__new__(TrackerManager)
    manager.clients, manager.log = {SHOP: client}, _log
    assert manager.move_to_column(SHOP, 103, "Closed")[2] == "Closed"
    assert manager.move_to_column("Nobody", 103, "Closed") == (
        False, "No tracker connection for Nobody", None)


def test_azures_column_move_without_a_state_or_refused(monkeypatch):
    client, _calls = _azure(monkeypatch, (200, {"fields": {"System.BoardColumn": "Closed"}}))
    assert client.move_to_column(103, "Closed") == (
        True, "Moved work item 103 to 'Closed'", None)

    client, _calls = _azure(monkeypatch, (400, {"message": "TF401320: Rule Error"}))
    assert client.move_to_column(103, "Closed") == (False, "Error: TF401320: Rule Error", None)


async def test_a_move_whose_tracker_tells_no_state_keeps_the_state(engine, db, monkeypatch):
    # A tracker that tells no state (the base default): the copy keeps its
    # state till the next sync, the column moved and its Done half left.
    client = engine.manager.clients[SHOP]
    monkeypatch.setattr(client, "move_to_column",
                        lambda wid, column: (*client.set_board_column(wid, column), None))

    result = await work_items.move(engine, SHOP, 109, column="Resolved")

    assert result.fields == {"board_column": "Resolved", "board_column_done": 0}
    assert _where(_cached(db, SHOP, 109)) == ("Active", "Resolved", 0)


async def test_a_state_change_on_azure_writes_its_column_too(engine, db, monkeypatch):
    """A new state moves the card on Azure (the Demo's state is its column):
    after the update the item is read once (as load reads it), and its board
    column and Done half go into the copy."""
    reads = []
    client = engine.manager.clients[SHOP]

    def read(wid, _call=client.get_work_item_description):
        reads.append(wid)
        return _call(wid)
    monkeypatch.setattr(client, "get_work_item_description", read)

    result = await work_items.update(engine, SHOP, 109, {"state": "Resolved"})

    assert result == UpdateResult(True, "#109 updated: State", ("state",), None,
                                  {"state": "Resolved", "board_column": "Resolved",
                                   "board_column_done": 0})
    assert reads == [109]  # one read
    assert _where(_cached(db, SHOP, 109)) == ("Resolved", "Resolved", 0)
    row = board_data.cached_row(engine, SHOP, 109)
    # Agile files Resolved under In Progress.
    assert _where(row) == ("Resolved", "Resolved", 0) and row["state_category"] == IN_PROGRESS

    # No state change: no read, nothing of the column.
    reads.clear()
    assert (await work_items.update(engine, SHOP, 109, {"priority": 1})).fields == {
        "priority": 1}
    assert reads == []


async def test_a_state_change_whose_column_cannot_be_read_keeps_the_state(
        engine, db, monkeypatch, caplog):
    monkeypatch.setattr(engine.manager.clients[SHOP], "get_work_item_description",
                        lambda wid: (False, "timed out", "markdown", {}))

    with caplog.at_level(logging.WARNING, logger=_log.name):
        result = await work_items.update(engine, SHOP, 106, {"state": "Active"})

    assert result.ok and result.fields == {"state": "Active"}
    assert _where(_cached(db, SHOP, 106)) == ("Active", "New", 0)  # the column at the next sync
    assert any("#106" in r.getMessage() and "next sync" in r.getMessage()
               for r in caplog.records)


# ── refused ─────────────────────────────────────────────────────────────────


async def test_the_refused_item_changes_nothing_and_answers_the_trackers_message(
        engine, db, caplog):
    before, frame = db.get_visible_devops_items(), engine.df
    refusal = f"{TRACKER} says “{REFUSED_MESSAGE}”"

    with caplog.at_level(logging.WARNING, logger=_log.name):
        tab = await work_items.move(engine, SHOP, REFUSED_ID, column="Active")
    combined = await work_items.move(engine, SHOP, REFUSED_ID, category=PROPOSED)

    assert tab == combined == MoveResult(False, refusal)
    pd.testing.assert_frame_equal(db.get_visible_devops_items(), before)
    assert engine.df is frame
    assert _where(_tracker(engine, SHOP, REFUSED_ID)) == ("Resolved", "Resolved", 0)
    # The user's log names the tracker and its message too.
    assert any(refusal in r.getMessage() and f"#{REFUSED_ID}" in r.getMessage()
               for r in caplog.records)


async def test_the_helpdesk_refusal_lists_the_statuses_its_workflow_allows(engine, db):
    before = db.get_visible_devops_items()

    result = await work_items.move(engine, HELP, 102, column="To Do")

    assert result == MoveResult(
        False, f"{TRACKER} says “The workflow allows no move from 'In Review' to 'To Do' "
               "(allowed: Done, In Progress)”")
    pd.testing.assert_frame_equal(db.get_visible_devops_items(), before)
    assert _tracker(engine, HELP, 102)["state"] == "In Review"


async def test_a_customer_with_no_connection_is_refused(engine, db):
    before = db.get_visible_devops_items()
    client = engine.manager.clients.pop(HELP)  # its connection failed

    result = await work_items.move(engine, HELP, 102, column="Done")

    assert result == MoveResult(False, f"Not connected to {TRACKER}", connected=False)
    assert client.fetch_work_items().set_index("id").loc[102, "state"] == "In Review"
    pd.testing.assert_frame_equal(db.get_visible_devops_items(), before)

    engine.manager = None  # the trackers still connect
    assert await work_items.move(engine, SHOP, 106, category=IN_PROGRESS) == MoveResult(
        False, f"Not connected to {TRACKER}", connected=False)
    assert await work_items.move(None, SHOP, 106, column="Active") == MoveResult(
        False, "Not connected to the tracker", connected=False)
    pd.testing.assert_frame_equal(db.get_visible_devops_items(), before)


def _record_calls(engine, monkeypatch) -> list:
    """Every call a move could make to a tracker, recorded (the manager's
    methods, which reach each customer's client): a call that raised would
    come back as a refusal, so the calls are counted instead."""
    calls = []
    for method in ("move_to_column", "set_board_column", "update_work_item_fields"):
        real = getattr(engine.manager, method)

        def record(*args, _method=method, _real=real, **kwargs):
            calls.append((_method, args))
            return _real(*args, **kwargs)
        monkeypatch.setattr(engine.manager, method, record)
    return calls


@pytest.mark.parametrize(("customer", "wid"), [
    (SHOP, 106),  # a Webshop User Story: its board column
    (SHOP, 105),  # a Webshop Task: the task level, whose columns are its states
    (HELP, 102),  # the Helpdesk: a workflow transition
])
@pytest.mark.parametrize("column", [board_data.UNASSIGNED_COLUMN, " — unassigned — "])
async def test_nothing_moves_to_the_unassigned_column(engine, db, monkeypatch, customer, wid,
                                                      column):
    """The Board's column of the cards without one is no column of the
    tracker's: a move there is refused before the tracker is called, and
    nothing is written on either side."""
    calls = _record_calls(engine, monkeypatch)
    before, frame = db.get_visible_devops_items(), engine.df
    tracked = _tracker(engine, customer, wid).to_dict()

    result = await work_items.move(engine, customer, wid, column=column)

    assert result == MoveResult(False, work_items.NOT_A_COLUMN)
    assert board_data.UNASSIGNED_COLUMN in result.message
    assert calls == []
    assert _tracker(engine, customer, wid).to_dict() == tracked
    pd.testing.assert_frame_equal(db.get_visible_devops_items(), before)
    assert engine.df is frame


async def test_an_update_to_the_unassigned_column_is_refused_as_a_move_is(
        engine, db, monkeypatch):
    calls = _record_calls(engine, monkeypatch)
    before = db.get_visible_devops_items()

    result = await work_items.update(engine, SHOP, 106,
                                     {"column": board_data.UNASSIGNED_COLUMN})

    assert result == UpdateResult(False, work_items.NOT_A_COLUMN)
    assert calls == []
    pd.testing.assert_frame_equal(db.get_visible_devops_items(), before)


async def test_a_card_moves_out_of_the_unassigned_column(engine, db, monkeypatch):
    """A card that sits in no column (in the Unassigned column) still moves
    to a real one."""
    db.update_devops_item_fields(work_item_id=106, fields={"board_column": ""},
                                 customer_name=SHOP)
    await engine.load_df()
    items = board_data.tab_items(engine, SHOP_TAB, "User Story")
    assert 106 in [c.id for c in next(column for column in items.columns
                                      if column.name == board_data.UNASSIGNED_COLUMN).cards]

    result = await work_items.move(engine, SHOP, 106, column="Active")

    assert result.ok and result.message == f"#106: {board_data.UNASSIGNED_COLUMN} → Active"
    assert _where(_cached(db, SHOP, 106)) == ("Active", "Active", 0)


def test_the_tracker_is_named_by_its_row_else_its_kind(engine):
    assert work_items.tracker_label(engine, SHOP) == TRACKER
    engine._tracker_names = {}  # a customer whose tracker row is not known
    assert work_items.tracker_label(engine, SHOP) == "Demo"
    del engine.manager.clients[SHOP]
    assert work_items.tracker_label(engine, SHOP) == work_items.UNKNOWN_TRACKER
    assert work_items.tracker_label(None, SHOP) == work_items.UNKNOWN_TRACKER


@pytest.mark.parametrize(("answer", "message"), [
    # The client's "Error: " label goes: the rest is the tracker's own text.
    ((False, "Error: TF401320: Rule Error for field Acceptance Criteria."),
     f"{TRACKER} says “TF401320: Rule Error for field Acceptance Criteria.”"),
    # A text that names the tracker, by its row or its kind, stays as it is.
    ((False, f"#106 isn't on a team board yet: open the board in {TRACKER} once"),
     f"#106 isn't on a team board yet: open the board in {TRACKER} once"),
    ((False, "The Demo tracker has no field X"), "The Demo tracker has no field X"),
    ((False, ""), f"{TRACKER} refused the move"),
    (RuntimeError("timed out"), f"Could not reach {TRACKER}: timed out"),
])
async def test_every_refusal_names_the_tracker(engine, db, monkeypatch, answer, message):
    before = db.get_visible_devops_items()

    def set_board_column(work_item_id, column_name):
        if isinstance(answer, Exception):
            raise answer
        return answer
    monkeypatch.setattr(engine.manager.clients[SHOP], "set_board_column", set_board_column)

    assert await work_items.move(engine, SHOP, 106, column="Active") == MoveResult(False, message)
    pd.testing.assert_frame_equal(db.get_visible_devops_items(), before)


# ── the combined board ──────────────────────────────────────────────────────


@pytest.mark.parametrize(("customer", "wid", "category", "state"), [
    (SHOP, 106, IN_PROGRESS, "Active"),      # Webshop's User Story, on Agile
    (SHOP, 205, IN_PROGRESS, "Doing"),       # Data Platform's Issue, on Basic
    (SHOP, 105, COMPLETED, "Closed"),        # an Agile Task
    (SHOP, 209, COMPLETED, "Done"),          # a Basic Task
    (HELP, 105, IN_PROGRESS, "In Progress"),  # the Helpdesk: by its statuses' names
])
async def test_a_combined_drop_gives_the_first_state_of_its_own_project(
        engine, db, customer, wid, category, state):
    source = _cached(db, customer, wid)["state"]

    result = await work_items.move(engine, customer, wid, category=category)

    assert (result.ok, result.message) == (True, f"#{wid}: {source} → {state}")
    assert result.fields["state"] == state
    assert _tracker(engine, customer, wid)["state"] == state
    assert _cached(db, customer, wid)["state"] == state
    row = board_data.cached_row(engine, customer, wid)
    assert (row["state"], row["state_category"]) == (state, category)


async def test_a_combined_drop_on_the_helpdesk_is_a_transition(engine, db, monkeypatch):
    # In Review allows only In Progress or Done: To do is refused as a move
    # is, never saved as a field. The status is the column, so the item is
    # not read again: its Done flag follows done_statuses (D17's Q28).
    reads = _count_reads(engine, HELP, monkeypatch)
    result = await work_items.move(engine, HELP, 102, category=PROPOSED)

    assert result == MoveResult(
        False, f"{TRACKER} says “The workflow allows no move from 'In Review' to 'To Do' "
               "(allowed: Done, In Progress)”")
    assert _where(_cached(db, HELP, 102)) == ("In Review", "In Review", 0)

    done = await work_items.move(engine, HELP, 102, category=COMPLETED)
    assert done == MoveResult(True, "#102: In Review → Done",
                              {"state": "Done", "board_column": "Done", "board_column_done": 1},
                              moved=True)
    assert _where(_cached(db, HELP, 102)) == ("Done", "Done", 1)
    assert reads == []


async def test_a_combined_drop_without_such_a_state_is_refused(engine, db, monkeypatch):
    _refuse_calls(engine, HELP, monkeypatch)

    result = await work_items.move(engine, HELP, 105, category=RESOLVED)

    assert result == MoveResult(False, f"{TRACKER} has no {RESOLVED} state for a Story")


# ── customer + id ───────────────────────────────────────────────────────────


async def test_the_same_id_in_two_customers_moves_only_the_right_one(engine, db):
    shop_before = _where(_cached(db, SHOP, 106))

    helpdesk = await work_items.move(engine, HELP, 106, column="In Review")

    assert helpdesk.ok
    assert _where(_cached(db, HELP, 106)) == ("In Review", "In Review", 0)
    assert _where(_cached(db, SHOP, 106)) == shop_before == ("New", "New", 0)
    assert _where(board_data.cached_row(engine, SHOP, 106)) == shop_before
    assert _tracker(engine, SHOP, 106)["state"] == "New"

    shop = await work_items.move(engine, SHOP, 106, column="Active")

    assert shop.ok
    assert _where(_cached(db, HELP, 106)) == ("In Review", "In Review", 0)
    assert _where(board_data.cached_row(engine, HELP, 106)) == ("In Review", "In Review", 0)
    assert _tracker(engine, HELP, 106)["state"] == "In Review"


# ── the rest ────────────────────────────────────────────────────────────────


async def test_blocking_calls_run_in_a_worker_thread(engine, monkeypatch):
    threads = []
    client = engine.manager.clients[SHOP]
    for name in ("set_board_column", "update_work_item_fields", "get_work_item_description"):
        def record(*args, _call=getattr(client, name), **kwargs):
            threads.append(threading.current_thread())
            return _call(*args, **kwargs)
        monkeypatch.setattr(client, name, record)
    first_state = engine.first_state

    def state(*args):
        threads.append(threading.current_thread())
        return first_state(*args)
    monkeypatch.setattr(engine, "first_state", state)

    assert (await work_items.move(engine, SHOP, 106, column="Active")).ok
    assert (await work_items.move(engine, SHOP, 205, category=IN_PROGRESS)).ok

    # The column move; the combined move's state lookup, state and re-read.
    assert len(threads) == 4
    assert threading.main_thread() not in threads


async def test_a_move_to_where_the_item_is_changes_nothing(engine, db, monkeypatch):
    _refuse_calls(engine, SHOP, monkeypatch)
    frame = engine.df

    assert await work_items.move(engine, SHOP, 106, column="New") == MoveResult(
        True, "#106 is in New already")
    assert await work_items.move(engine, SHOP, 106, category=PROPOSED) == MoveResult(
        True, "#106 is in New already")
    assert engine.df is frame


async def test_an_item_not_in_the_cache_is_not_sent(engine, monkeypatch):
    _refuse_calls(engine, SHOP, monkeypatch)

    result = await work_items.move(engine, SHOP, 999, column="Active")

    assert not result.ok and result.connected and "#999" in result.message
    with pytest.raises(ValueError):
        await work_items.move(engine, SHOP, 106)
    with pytest.raises(ValueError):
        await work_items.move(engine, SHOP, 106, column="Active", category=IN_PROGRESS)


async def test_a_cache_that_cannot_be_written_follows_at_the_next_sync(engine, monkeypatch):
    async def down(*args, **kwargs):
        raise RuntimeError("the database went away")
    monkeypatch.setattr(engine.query_engine, "function_db", down)
    frame = engine.df

    result = await work_items.move(engine, SHOP, 106, column="Active")

    assert result.ok and result.fields == {} and "next sync" in result.message
    # The tracker moved it, so it is a move, its copy following at the next sync.
    assert result.moved and result.copy_follows
    assert _tracker(engine, SHOP, 106)["board_column"] == "Active"  # the tracker has it
    assert engine.df is frame


async def test_moved_says_whether_the_tracker_moved_it(engine, monkeypatch):
    """MoveResult.moved is True exactly when the tracker accepted a move that
    changed something, whether or not WorkTimer's copy was then written:
    NiceGUI's notice and the API's note go by it, never by the message's
    words (ticket 35)."""
    accepted = await work_items.move(engine, SHOP, 106, column="Active")
    assert (accepted.ok, accepted.moved, accepted.copy_follows) == (True, True, False)

    # Where it is already: ok, as nothing is wrong, but no move.
    already = await work_items.move(engine, SHOP, 106, column="Active")
    assert (already.ok, already.moved, already.copy_follows) == (True, False, False)

    refused = await work_items.move(engine, SHOP, REFUSED_ID, column="Active")
    assert (refused.ok, refused.moved) == (False, False)

    unassigned = await work_items.move(engine, SHOP, 103, column=board_data.UNASSIGNED_COLUMN)
    assert unassigned == MoveResult(False, work_items.NOT_A_COLUMN)
    assert not unassigned.moved

    # The tracker accepted, the copy was not written: still a move.
    real = engine.query_engine.function_db

    async def copy_not_written(method, *args, **kwargs):
        if method == "update_devops_item_fields":
            raise RuntimeError("the database went away")
        return await real(method, *args, **kwargs)
    monkeypatch.setattr(engine.query_engine, "function_db", copy_not_written)
    unwritten = await work_items.move(engine, SHOP, 103, column="Resolved")
    assert (unwritten.ok, unwritten.moved, unwritten.copy_follows, unwritten.fields) == (
        True, True, True, {})
    assert _tracker(engine, SHOP, 103)["board_column"] == "Resolved"

    engine.manager.clients.pop(HELP)  # its connection failed
    offline = await work_items.move(engine, HELP, 102, column="Done")
    assert (offline.ok, offline.moved, offline.connected) == (False, False, False)


def test_the_demo_cases_this_file_relies_on():
    """Ticket 01's Demo: if these change, the cases above no longer test
    what they say."""
    assert REFUSED_ID == 107 and DONE_HALF == {109, 113}
    assert (WEBSHOP, DATA_PLATFORM, HELPDESK) == ("Webshop", "Data Platform", "Helpdesk")
