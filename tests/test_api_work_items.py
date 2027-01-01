"""One work item's API (spec next-ui-build-7 D8, ticket 11): GET and PATCH
/api/work-items/{customer_id}/{item_id} (the update drawer's detail and its
Update), POST …/move, GET and POST …/comments, and GET …/open; and the parts
of src/work_items.py behind them: the update form's options (the contacts
list read from disk) and the comments.

With the Demo tracker (WORKTIMER_DEMO=1), as the seed sets it up: user 1's
Demo Webshop on both its projects (Webshop on Agile, main; Data Platform on
a Basic process) and Demo Helpdesk on the Jira-like Demo, whose ids 101–112
repeat the Webshop's; Acme has no tracker. The app as main.py puts it
together, on a throwaway database of the dev Postgres, inside one TestClient
session so the engine the API starts keeps connecting and syncing in the
background between requests. Each test has its own engine, so its own Demo
items: a test that changes one changes it for itself alone.
"""

import asyncio
import contextlib
import logging
import threading
import time
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import get_args
from zoneinfo import ZoneInfo

import psycopg
import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, CONFIG, token, verifier
from src import api, auth, board_data, work_items
from src import globals as wt_globals
from src.api import routes_tracker, routes_work_items
from src.api.models import MAX_COMMENT_CHARS, MoveCategory
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.trackers.demo import (COMMENT_AUTHOR, DATA_PLATFORM, HELPDESK, REFUSED_MESSAGE, WEBSHOP,
                               DemoJiraProvider, DemoProvider)
from src.trackers.process import COMPLETED, IN_PROGRESS, PROPOSED

SYNC_SECONDS = 15
DEMO_ORG = "https://demo.invalid"
TRACKER = "Demo board"
SHOP, HELP = "Demo Webshop", "Demo Helpdesk"
WEBSHOP_TAB = f"{SHOP} · {WEBSHOP}"

STATE, ASSIGNED, PRIORITY, DESCRIPTION = (
    "System.State", "System.AssignedTo", "Microsoft.VSTS.Common.Priority",
    "System.Description")

STOCKHOLM = ZoneInfo("Europe/Stockholm")

REFUSED = f"{TRACKER} says “{REFUSED_MESSAGE}”"
HELPDESK_REFUSAL = ("The workflow allows no move from 'In Review' to 'To Do' "
                    "(allowed: Done, In Progress)")

CONTACTS = """\
customers:
  "Demo Webshop":
    contacts: ["Kim Contact"]
    assignees: ["Robin Demo", "Sam Demo"]
    default_assignee: "Kim Default"
default:
  contacts: []
  assignees: ["Anyone Demo"]
"""


def _quiet(name="test.api_work_items") -> logging.Logger:
    log = logging.getLogger(name)
    log.handlers, log.propagate = [logging.NullHandler()], False
    return log


# ── The app, its database and the Demo tracker ──────────────────────────────


class _App(FastAPI):
    """The app as NiceGUI gives it: FastAPI plus on_startup (the heartbeat's)."""

    def on_startup(self, handler):
        self.startup = handler


async def _settle(task: asyncio.Task):
    """A background task ended: waited for briefly, else cancelled."""
    with contextlib.suppress(BaseException):
        await asyncio.wait_for(task, timeout=SYNC_SECONDS)


@pytest.fixture
def client(monkeypatch):
    """The app with the switch and the Demo tracker on; no tracker engine,
    start lock, pause, background start or sync left from another test. One
    TestClient session: the engine's start and syncs run on in its loop."""
    monkeypatch.setenv(api.SWITCH, "1")
    monkeypatch.setenv("WORKTIMER_DEMO", "1")
    monkeypatch.setattr(routes_tracker, "SYNCS", routes_tracker.UserSyncs())
    monkeypatch.setattr(core_app, "_tracker_engines", {})
    monkeypatch.setattr(core_app, "_tracker_init_locks", {})
    monkeypatch.setattr(core_app, "_tracker_resets", {})
    monkeypatch.setattr(core_app, "_tracker_not_connected", {})
    monkeypatch.setattr(core_app, "_tracker_background_starts", {})
    monkeypatch.setattr(core_app, "_app_cores", {})
    app = _App()
    main.install_routes(app)
    with TestClient(app) as test_client:
        yield test_client
        tasks = [*core_app._tracker_background_starts.values(),
                 *routes_tracker.SYNCS.tasks.values()]
        for task in tasks:
            test_client.portal.call(_settle, task)
        for engine in list(core_app._tracker_engines.values()):
            test_client.portal.call(engine.stop_scheduled_updates)


@pytest.fixture
def app_db(pg_schema_db, pg_logins, tmp_path, monkeypatch):
    """A fresh database as the app's DATABASE_URL, single-user; the data
    folder (and its token key) and user 1's settings in tmp_path, with their
    contacts list (CONTACTS). Yields the admin conninfo."""
    from psycopg.conninfo import make_conninfo

    url = make_conninfo(pg_schema_db, user="worktimer_app", password=pg_logins["worktimer_app"])
    monkeypatch.setenv("DATABASE_URL", url)
    monkeypatch.delenv("DATABASE_URL_READONLY", raising=False)
    monkeypatch.setenv("DB_NAME", str(tmp_path / "data" / "worktimer.db"))
    monkeypatch.setenv("WORKTIMER_SETTINGS_DIR", str(tmp_path / "settings"))
    monkeypatch.setattr(core_app, "_config_loaders", {})
    monkeypatch.setattr(auth, "_config", AuthConfig())
    monkeypatch.setattr(auth, "_verifier", None)
    (tmp_path / "data").mkdir()  # the token key goes there
    (tmp_path / "settings").mkdir()
    _contacts_file(tmp_path).write_text(CONTACTS, encoding="utf-8")
    yield pg_schema_db
    for key in [k for k in wt_globals._shared_databases if k[0] == url]:
        wt_globals._shared_databases.pop(key)
    if url in wt_globals._shared_pools:
        wt_globals._shared_pools.pop(url).close()


def _contacts_file(tmp_path):
    """User 1's contacts list: in the settings folder."""
    return tmp_path / "settings" / work_items.CONTACTS_FILE


def _data_layer(user_key: int, tmp_path):
    """The user's shared data layer, the one the API and their tabs use."""
    return wt_globals.QueryEngine(str(tmp_path / "data" / "worktimer.db"),
                                  _quiet("worktimer.tests"), user_key=user_key).db


@pytest.fixture
def db(app_db, tmp_path):
    """User 1 as the seed makes them: Demo Webshop on both Demo projects,
    Demo Helpdesk on the Jira-like one, both on the Demo board, and Acme on
    no tracker."""
    layer = _data_layer(1, tmp_path)
    layer.insert_tracker(TRACKER, "demo", org_url=DEMO_ORG, pat_token="no token needed")
    layer.insert_customer(SHOP, "2025-01-01", 1100, tracker_name=TRACKER,
                          tracker_project=WEBSHOP, color="#a3e635")
    layer.update_customer(SHOP, SHOP, extra_tracker_projects=[DATA_PLATFORM])
    layer.insert_project(SHOP, "Checkout", git_id=103)
    layer.insert_customer(HELP, "2025-01-01", 1000, tracker_name=TRACKER,
                          tracker_project=HELPDESK, color="#a78bfa")
    layer.insert_project(HELP, "Support portal", git_id=106)
    layer.insert_customer("Acme", "2025-01-01", 1000, color="#38bdf8")
    layer.insert_project("Acme", "Build")
    return layer


@pytest.fixture
def helpdesk_down(db, monkeypatch):
    """The Helpdesk's tracker does not connect; its items are cached from an
    earlier sync."""
    earlier = DemoJiraProvider(_quiet(), project_name=HELPDESK)
    earlier.customer_name = HELP
    db.update_devops_data(df=earlier.fetch_work_items(), mode="merge")

    def down(self):
        raise ConnectionError("The Helpdesk does not answer")

    monkeypatch.setattr(DemoJiraProvider, "connect", down)
    return db


@pytest.fixture
def hosted(monkeypatch):
    """Sign-in through Cloudflare Access, its keys local."""
    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())


@pytest.fixture
def rejected_token(monkeypatch):
    """The Demo tracker refuses the token at once, as an expired one is
    refused: TrackerManager catches it, so the start ends NO_CUSTOMERS and
    the user's trackers are not_connected within the pause after it."""
    def refused(self):
        raise ConnectionError("401 Unauthorized: the token has expired")

    for provider in (DemoProvider, DemoJiraProvider):  # the Jira-like one connects its own way
        monkeypatch.setattr(provider, "connect", refused)


@pytest.fixture
def slow_connect(monkeypatch):
    """The Demo tracker connects only once `.set()`."""
    release = threading.Event()
    connect = DemoProvider.connect

    def waiting(self):
        release.wait(SYNC_SECONDS)
        connect(self)

    monkeypatch.setattr(DemoProvider, "connect", waiting)
    yield release
    release.set()


def _until(condition, seconds=SYNC_SECONDS):
    deadline = time.monotonic() + seconds
    while not condition():
        assert time.monotonic() < deadline, "timed out waiting"
        time.sleep(0.05)


def _ready(client, headers=None):
    """The user's tracker engine, once their trackers are connected and
    nothing syncs any more (the sync status polled as the page polls it)."""
    def settled():
        status = client.get("/api/tracker/sync", headers=headers).json()
        return status["state"] != "connecting" and not status["running"]

    _until(settled)
    assert client.get("/api/tracker/sync", headers=headers).json()["state"] == "ready"
    return core_app.get_tracker_engine(1)


def _ids(layer) -> dict:
    return {c.customer_name: c.customer_id for c in layer.get_customer_list()}


def _url(customer_id, wid, tail="") -> str:
    return f"/api/work-items/{customer_id}/{wid}{tail}"


def _detail(client, customer_id, wid, headers=None) -> dict:
    response = client.get(_url(customer_id, wid), headers=headers)
    assert response.status_code == 200, response.text
    return response.json()


def _patch(client, customer_id, wid, body, headers=None):
    return client.patch(_url(customer_id, wid), json=body, headers=headers)


def _move(client, customer_id, wid, body, headers=None):
    return client.post(_url(customer_id, wid, "/move"), json=body, headers=headers)


def _item(engine, customer, wid) -> dict:
    """The item as its tracker holds it."""
    return engine.manager.clients[customer]._items[wid]


def _cached(layer, customer, wid) -> dict:
    """The item's row in the cache (the database)."""
    df = layer.get_visible_devops_items()
    return df[(df["customer_name"] == customer) & (df["id"] == wid)].iloc[0].to_dict()


def _blank(value) -> bool:
    """Nothing: None, NaN or ""."""
    return value is None or value != value or value == ""


def _where(record) -> tuple:
    return (record["state"], record["board_column"], int(record["board_column_done"]))


def _spy(engine, customer, monkeypatch) -> list:
    """The writes the customer's tracker gets, as (method, arguments)."""
    calls = []
    provider = engine.manager.clients[customer]
    for name in ("update_work_item_fields", "set_board_column", "add_comment_to_work_item"):
        def record(*args, _name=name, _call=getattr(provider, name), **kwargs):
            calls.append((_name, args))
            return _call(*args, **kwargs)
        monkeypatch.setattr(provider, name, record)
    return calls


def _user_key(app_db, sub: str) -> int:
    with psycopg.connect(app_db) as admin:
        [(key,)] = admin.execute("select key_user from users where bk_user = %s",
                                 (sub,)).fetchall()
    return key


# ── GET …: the detail ───────────────────────────────────────────────────────


@pytest.mark.postgres
def test_the_detail_of_a_webshop_story(client, db):
    _ready(client)
    ids = _ids(db)

    assert _detail(client, ids[SHOP], 103) == {
        "customer_id": ids[SHOP], "customer": SHOP, "project": WEBSHOP, "id": 103,
        "type": "User Story", "title": "Show the order summary beside the payment form",
        "parent": {"id": 102, "type": "Feature", "title": "One-page checkout"},
        "state": "Active", "column": "Active", "done_half": False, "assignee": "Alex Demo",
        "priority": 2,
        "description": "Show the order summary beside the payment form. A made-up work item "
                       "of the Demo tracker.",
        "tracker": TRACKER, "kind": "demo", "connected": True, "branches": True,
        "message": None,
        "state_options": ["New", "Active", "Resolved", "Closed", "Removed"],
        # The board's columns, then its Done column.
        "column_options": ["New", "Active", "Resolved", "Closed"],
        # Its own assignees and default from the contacts list, then the current one.
        "assignee_options": ["Robin Demo", "Sam Demo", "Kim Default", "Alex Demo"]}

    done_half = _detail(client, ids[SHOP], 109)
    assert (done_half["column"], done_half["done_half"], done_half["assignee"]) == (
        "Active", True, None)
    assert done_half["assignee_options"] == ["Robin Demo", "Sam Demo", "Kim Default"]


@pytest.mark.postgres
def test_the_detail_of_a_task_and_of_a_basic_issue(client, db):
    _ready(client)
    ids = _ids(db)

    task = _detail(client, ids[SHOP], 104)
    assert (task["type"], task["state"], task["column"], task["parent"]) == (
        "Task", "Active", None, {"id": 103, "type": "User Story",
                                 "title": "Show the order summary beside the payment form"})
    assert task["state_options"] == ["New", "Active", "Closed", "Removed"]
    assert task["column_options"] == []  # the task level: its states are its columns

    issue = _detail(client, ids[SHOP], 202)  # Data Platform, on a Basic process
    assert (issue["project"], issue["type"], issue["column"]) == (DATA_PLATFORM, "Issue", "Doing")
    assert issue["state_options"] == ["To Do", "Doing", "Done"]
    assert issue["column_options"] == ["To Do", "Doing", "Done"]


@pytest.mark.postgres
def test_the_detail_of_a_helpdesk_item(client, db):
    _ready(client)
    ids = _ids(db)

    assert _detail(client, ids[HELP], 102) == {
        "customer_id": ids[HELP], "customer": HELP, "project": None, "id": 102,
        "type": "Story", "title": "HELP-119 Reset a password without calling support",
        "parent": {"id": 101, "type": "Epic", "title": "HELP-118 Customer portal"},
        "state": "In Review", "column": "In Review", "done_half": False,
        "assignee": "Robin Demo", "priority": 2,
        "description": "Reset a password without calling support. A made-up issue of the "
                       "Jira-like Demo.",
        "tracker": TRACKER, "kind": "demo", "connected": True, "branches": False,
        "message": None,
        "state_options": ["To Do", "In Progress", "In Review", "Done"],
        "column_options": [],  # its status is its column
        # Not in the contacts list: the default's, then the current one.
        "assignee_options": ["Anyone Demo", "Robin Demo"]}


@pytest.mark.postgres
def test_101_under_each_customer_is_its_own(client, db):
    _ready(client)
    ids = _ids(db)

    shop, helpdesk = _detail(client, ids[SHOP], 101), _detail(client, ids[HELP], 101)
    assert (shop["customer"], shop["type"], shop["title"]) == (SHOP, "Epic", "Checkout redesign")
    assert (helpdesk["customer"], helpdesk["type"], helpdesk["title"]) == (
        HELP, "Epic", "HELP-118 Customer portal")

    # A comment on one is not on the other.
    posted = client.post(_url(ids[HELP], 101, "/comments"), json={"text": "Helpdesk only"})
    assert posted.status_code == 201, posted.text
    assert client.get(_url(ids[SHOP], 101, "/comments")).json() == []
    assert [c["text"] for c in client.get(_url(ids[HELP], 101, "/comments")).json()] == [
        "Helpdesk only"]

    # A move of one moves only that one.
    assert _move(client, ids[HELP], 101, {"column": "Done"}).status_code == 200
    assert _detail(client, ids[SHOP], 101)["state"] == "Active"
    assert _detail(client, ids[HELP], 101)["state"] == "Done"


@pytest.mark.postgres
def test_the_assignees_are_read_from_disk_each_time(client, db, tmp_path):
    _ready(client)
    ids = _ids(db)
    assert _detail(client, ids[SHOP], 106)["assignee_options"] == [
        "Robin Demo", "Sam Demo", "Kim Default"]

    _contacts_file(tmp_path).write_text(
        'customers:\n  "Demo Webshop":\n    assignees: ["Pat New"]\n', encoding="utf-8")
    assert _detail(client, ids[SHOP], 106)["assignee_options"] == ["Pat New"]

    _contacts_file(tmp_path).write_text("not: [valid", encoding="utf-8")
    assert _detail(client, ids[SHOP], 103)["assignee_options"] == ["Alex Demo"]
    _contacts_file(tmp_path).unlink()
    assert _detail(client, ids[SHOP], 103)["assignee_options"] == ["Alex Demo"]


@pytest.mark.postgres
def test_a_tracker_that_is_not_connected_gives_its_cached_item_read_only(client, helpdesk_down,
                                                                         monkeypatch):
    engine = _ready(client)
    ids = _ids(helpdesk_down)
    calls = _spy(engine, SHOP, monkeypatch)  # the Shop's tracker: never asked

    detail = _detail(client, ids[HELP], 102)
    assert (detail["connected"], detail["message"], detail["tracker"]) == (
        False, f"Not connected to {TRACKER}", TRACKER)
    assert (detail["state"], detail["column"], detail["title"]) == (
        "In Review", "In Review", "HELP-119 Reset a password without calling support")
    assert detail["state_options"] == ["In Review"]  # read-only: its own alone
    assert detail["column_options"] == []  # still a tracker whose status is its column

    not_connected = {"detail": f"Not connected to {TRACKER}"}
    for response in (_patch(client, ids[HELP], 102, {"priority": 1}),
                     _move(client, ids[HELP], 102, {"column": "Done"}),
                     client.get(_url(ids[HELP], 102, "/comments")),
                     client.post(_url(ids[HELP], 102, "/comments"), json={"text": "Hello"})):
        assert (response.status_code, response.json()) == (409, not_connected)
    response = client.get(_url(ids[HELP], 102, "/open"), follow_redirects=False)
    assert (response.status_code, response.json()) == (
        404, {"detail": f"Could not build the {TRACKER} address for #102"})
    assert _where(_cached(helpdesk_down, HELP, 102)) == ("In Review", "In Review", 0)
    assert calls == []


# ── PATCH …: Update ─────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_a_priority_only_update_keeps_a_done_half_item_there(client, db, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    calls = _spy(engine, SHOP, monkeypatch)

    response = _patch(client, ids[SHOP], 109, {"priority": 1})

    assert response.status_code == 200, response.text
    body = response.json()
    assert (body["sent"], body["warning"], body["message"]) == (
        ["priority"], None, "#109 updated: Priority")
    item = body["item"]
    assert (item["priority"], item["column"], item["done_half"]) == (1, "Active", True)
    assert calls == [("update_work_item_fields", (109, {PRIORITY: 1}, True))]  # no column
    assert _where(_item(engine, SHOP, 109)) == ("Active", "Active", 1)
    assert _where(_cached(db, SHOP, 109)) == ("Active", "Active", 1)
    assert int(_cached(db, SHOP, 109)["priority"]) == 1
    stories = client.get("/api/board/items",
                         params={"tab": WEBSHOP_TAB, "type": "User Story"}).json()
    card = next(c for col in stories["columns"] for c in col["cards"] if c["id"] == 109)
    assert (card["column"], card["done_half"], card["priority"]) == ("Active", True, 1)


@pytest.mark.postgres
def test_a_state_only_update_sends_only_the_state(client, db, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    calls = _spy(engine, SHOP, monkeypatch)

    response = _patch(client, ids[SHOP], 106, {"state": "Active"})

    assert response.status_code == 200, response.text
    body = response.json()
    assert (body["sent"], body["warning"]) == (["state"], None)
    assert calls == [("update_work_item_fields", (106, {STATE: "Active"}, True))]
    assert (body["item"]["state"], body["item"]["column"]) == ("Active", "Active")
    assert _cached(db, SHOP, 106)["state"] == "Active"


@pytest.mark.postgres
def test_unassigning_and_an_empty_description(client, db, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    calls = _spy(engine, SHOP, monkeypatch)

    unassigned = _patch(client, ids[SHOP], 103, {"assignee": ""})
    assert unassigned.status_code == 200, unassigned.text
    assert unassigned.json()["sent"] == ["assignee"]
    assert unassigned.json()["item"]["assignee"] is None
    assert unassigned.json()["item"]["assignee_options"] == ["Robin Demo", "Sam Demo",
                                                             "Kim Default"]
    emptied = _patch(client, ids[SHOP], 103, {"description": "", "assignee": None})
    assert emptied.status_code == 200, emptied.text
    assert emptied.json()["sent"] == ["description"]  # null leaves the assignee
    assert emptied.json()["item"]["description"] == ""

    assert calls == [("update_work_item_fields", (103, {ASSIGNED: ""}, True)),
                     ("update_work_item_fields", (103, {DESCRIPTION: ""}, True))]
    assert (_item(engine, SHOP, 103)["assigned_to"], _item(engine, SHOP, 103)["description"]) \
        == ("", "")
    assert _blank(_cached(db, SHOP, 103)["assigned_to"])


@pytest.mark.postgres
def test_a_column_update_and_nothing_to_update(client, db, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    calls = _spy(engine, SHOP, monkeypatch)

    nothing = _patch(client, ids[SHOP], 113, {})
    assert nothing.status_code == 200, nothing.text
    assert (nothing.json()["sent"], nothing.json()["message"]) == ([], "#113: nothing to update")

    moved = _patch(client, ids[SHOP], 113, {"column": "Resolved", "priority": 3})
    assert moved.status_code == 200, moved.text
    assert moved.json()["sent"] == ["priority", "column"]
    assert (moved.json()["item"]["column"], moved.json()["item"]["done_half"]) == (
        "Resolved", False)
    assert calls == [("update_work_item_fields", (113, {PRIORITY: 3}, True)),
                     ("set_board_column", (113, "Resolved"))]


@pytest.mark.postgres
def test_a_refused_update_saves_nothing(client, db):
    engine = _ready(client)
    ids = _ids(db)

    response = _patch(client, ids[SHOP], 107, {"state": "Active", "priority": 1})

    assert (response.status_code, response.json()) == (409, {"detail": REFUSED})
    assert (_item(engine, SHOP, 107)["state"], _item(engine, SHOP, 107)["priority"]) == (
        "Resolved", 2)
    assert int(_cached(db, SHOP, 107)["priority"]) == 2
    # Without a state change its other fields save.
    assert _patch(client, ids[SHOP], 107, {"priority": 1}).json()["item"]["priority"] == 1


@pytest.mark.postgres
def test_a_refused_transition_inside_an_update_keeps_the_fields_with_a_warning(client, db):
    engine = _ready(client)
    ids = _ids(db)

    response = _patch(client, ids[HELP], 102, {"state": "To Do", "priority": 4})

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["warning"] == f"Updated work item 102 — {HELPDESK_REFUSAL}"
    assert body["message"] == body["warning"]
    assert body["sent"] == ["state", "priority"]
    assert (body["item"]["state"], body["item"]["priority"]) == ("In Review", 4)
    assert (_item(engine, HELP, 102)["state"], _item(engine, HELP, 102)["priority"]) == (
        "In Review", 4)
    assert _where(_cached(db, HELP, 102)) == ("In Review", "In Review", 0)


@pytest.mark.postgres
def test_an_update_refuses_bad_values(client, db):
    engine = _ready(client)
    ids = _ids(db)

    for body in ({"title": "Renamed"}, {"priority": 9}, {"priority": "high"}, {"state": ""},
                 {"column": ""}, {"state": "   "}, {"assignee": "x" * 256}):
        response = _patch(client, ids[SHOP], 103, body)
        assert response.status_code == 422, body
    assert _item(engine, SHOP, 103)["state"] == "Active"


# ── POST …/move ─────────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_a_move_answers_the_moved_card(client, db):
    engine = _ready(client)
    ids = _ids(db)

    response = _move(client, ids[SHOP], 109, {"column": "Resolved"})  # out of the Done half

    assert response.status_code == 200, response.text
    card = response.json()
    assert (card["customer_id"], card["customer"], card["board"], card["id"]) == (
        ids[SHOP], SHOP, WEBSHOP_TAB, 109)
    assert (card["column"], card["done_half"], card["title"]) == (
        "Resolved", False, "Pay by invoice")
    assert card["parent"] == {"id": 108, "type": "Feature", "title": "Payment options"}
    assert _where(_item(engine, SHOP, 109)) == ("Resolved", "Resolved", 0)
    assert (_cached(db, SHOP, 109)["board_column"],
            int(_cached(db, SHOP, 109)["board_column_done"])) == ("Resolved", 0)

    task = _move(client, ids[SHOP], 105, {"column": "Active"})  # the task level: its state
    assert (task.status_code, task.json()["state"], task.json()["column"]) == (
        200, "Active", None)
    # The copy took the whole move: no note.
    assert response.json()["note"] is None and task.json()["note"] is None


@pytest.mark.postgres
def test_a_move_the_copy_did_not_take_whole_answers_its_message_as_a_note(
        client, db, monkeypatch):
    """The tracker moved the card but WorkTimer's copy did not take all of
    the move: the card is answered as the copy has it, with the move's
    message as its note (the page's warning toast), which says the rest
    follows at the next sync (ticket 35)."""
    engine = _ready(client)
    ids = _ids(db)
    provider = engine.manager.clients[SHOP]

    # On the combined board, the column could not be read again: the copy
    # has the new state, its old column.
    read = provider.get_work_item_description
    monkeypatch.setattr(provider, "get_work_item_description",
                        lambda wid: (False, "timed out", "markdown", {}))
    combined = _move(client, ids[SHOP], 106, {"category": IN_PROGRESS})
    assert combined.status_code == 200, combined.text
    card = combined.json()
    assert card["note"] == f"#106: New → Active{work_items.FOLLOWS}"
    assert (card["id"], card["state"], card["column"]) == (106, "Active", "New")
    assert _where(_item(engine, SHOP, 106)) == ("Active", "Active", 0)  # the tracker's
    monkeypatch.setattr(provider, "get_work_item_description", read)

    # The copy could not be written at all: the card as it was.
    real = engine.query_engine.function_db

    async def copy_not_written(method, *args, **kwargs):
        if method == "update_devops_item_fields":
            raise RuntimeError("the database went away")
        return await real(method, *args, **kwargs)
    monkeypatch.setattr(engine.query_engine, "function_db", copy_not_written)
    unwritten = _move(client, ids[SHOP], 103, {"column": "Resolved"})
    assert unwritten.status_code == 200, unwritten.text
    card = unwritten.json()
    assert card["note"] == "#103: Active → Resolved (WorkTimer's copy follows at the next sync)"
    assert (card["id"], card["state"], card["column"]) == (103, "Active", "Active")
    assert _where(_item(engine, SHOP, 103)) == ("Resolved", "Resolved", 0)  # the tracker's
    assert _where(_cached(db, SHOP, 103)) == ("Active", "Active", 0)


@pytest.mark.postgres
def test_the_moved_cards_changed_time_is_in_the_users_zone(client, db):
    """The moved card says when it changed as GET /api/board/items does: the
    copy's changed time in the user's zone, read on every request, so
    Recently completed shows it rightly until the board loads again."""
    _ready(client)
    ids = _ids(db)

    def in_zone(zone) -> str:
        stamp = _cached(db, SHOP, 106)["changed_date"]  # UTC, without an offset
        return datetime.fromisoformat(stamp).replace(tzinfo=timezone.utc).astimezone(
            zone).isoformat()

    to_active = _move(client, ids[SHOP], 106, {"column": "Active"})
    assert to_active.status_code == 200, to_active.text
    changed = datetime.fromisoformat(to_active.json()["changed"])
    assert to_active.json()["changed"] == in_zone(STOCKHOLM)
    assert changed.utcoffset() == changed.astimezone(STOCKHOLM).utcoffset()

    db.set_user_timezone("America/New_York")
    back = _move(client, ids[SHOP], 106, {"column": "New"})  # put back
    assert back.status_code == 200, back.text
    assert back.json()["changed"] == in_zone(ZoneInfo("America/New_York"))
    assert back.json()["changed"] != to_active.json()["changed"]


@pytest.mark.postgres
def test_a_combined_move_takes_the_categorys_first_state(client, db):
    engine = _ready(client)
    ids = _ids(db)

    helpdesk = _move(client, ids[HELP], 105, {"category": IN_PROGRESS})
    assert (helpdesk.status_code, helpdesk.json()["state"], helpdesk.json()["board"]) == (
        200, "In Progress", HELP)
    shop = _move(client, ids[SHOP], 106, {"category": IN_PROGRESS})
    assert (shop.status_code, shop.json()["state"]) == (200, "Active")
    assert _item(engine, SHOP, 106)["state"] == "Active"


@pytest.mark.postgres
def test_the_refused_items_move_is_409_with_the_cache_unchanged(client, db):
    engine = _ready(client)
    ids = _ids(db)
    before = _cached(db, SHOP, 107)

    response = _move(client, ids[SHOP], 107, {"column": "Active"})

    assert (response.status_code, response.json()) == (409, {"detail": REFUSED})
    assert _where(_item(engine, SHOP, 107)) == ("Resolved", "Resolved", 0)
    after = _cached(db, SHOP, 107)
    assert (_where(after), after["changed_date"]) == (_where(before), before["changed_date"])
    assert _where(board_data.cached_row(engine, SHOP, 107)) == ("Resolved", "Resolved", 0)


@pytest.mark.postgres
def test_the_helpdesks_refused_move_names_the_allowed_statuses(client, db):
    engine = _ready(client)
    ids = _ids(db)

    response = _move(client, ids[HELP], 102, {"column": "To Do"})

    assert (response.status_code, response.json()) == (
        409, {"detail": f"{TRACKER} says “{HELPDESK_REFUSAL}”"})
    assert _where(_item(engine, HELP, 102)) == ("In Review", "In Review", 0)
    assert _where(_cached(db, HELP, 102)) == ("In Review", "In Review", 0)


@pytest.mark.postgres
def test_a_move_takes_a_column_or_a_category(client, db):
    engine = _ready(client)
    ids = _ids(db)

    for body in ({}, {"column": "Active", "category": PROPOSED}, {"category": "Doing"},
                 {"column": ""}, {"column": "Active", "state": "New"}):
        assert _move(client, ids[SHOP], 106, body).status_code == 422, body
    assert _item(engine, SHOP, 106)["state"] == "New"


def test_the_move_categories_are_the_process_categories():
    assert get_args(MoveCategory) == (PROPOSED, IN_PROGRESS, COMPLETED)


# ── GET and POST …/comments ─────────────────────────────────────────────────


@pytest.mark.postgres
def test_a_comment_posted_and_listed(client, db, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    calls = _spy(engine, SHOP, monkeypatch)
    assert client.get(_url(ids[SHOP], 103, "/comments")).json() == []

    response = client.post(_url(ids[SHOP], 103, "/comments"),
                           json={"text": "  Looks good\nShip it  "})

    assert response.status_code == 201, response.text
    posted = response.json()
    assert (posted["author"], posted["text"]) == (COMMENT_AUTHOR, "Looks good\nShip it")
    created = datetime.fromisoformat(posted["created"])
    assert created.utcoffset() == created.astimezone(STOCKHOLM).utcoffset()  # the user's zone
    assert calls == [("add_comment_to_work_item", (103, "Looks good\nShip it"))]

    second = client.post(_url(ids[SHOP], 103, "/comments"), json={"text": "Shipped"}).json()
    thread = client.get(_url(ids[SHOP], 103, "/comments")).json()
    assert [c["text"] for c in thread] == ["Shipped", "Looks good\nShip it"]  # newest first
    assert thread[0] == second

    db.set_user_timezone("America/New_York")
    moment = datetime.fromisoformat(client.get(_url(ids[SHOP], 103, "/comments")).json()[0][
        "created"])
    assert moment.utcoffset() == moment.astimezone(ZoneInfo("America/New_York")).utcoffset()


@pytest.mark.postgres
def test_html_comments_become_markdown_newest_first(client, db):
    engine = _ready(client)
    ids = _ids(db)
    _item(engine, SHOP, 103)["comments"] += [
        {"author": "Robin Demo", "date": "2026-11-02T08:00:00.000+0100",  # Jira's offset
         "text": "<p>Hi <b>there</b></p><script>alert(1)</script>"},
        {"author": "", "date": "2026-11-03T10:30:00Z", "text": "Plain *markdown*"},
        {"author": "Sam Demo", "date": "", "text": "Undated"},
    ]

    thread = client.get(_url(ids[SHOP], 103, "/comments")).json()

    assert thread == [
        {"author": None, "created": "2026-11-03T11:30:00+01:00", "text": "Plain *markdown*"},
        {"author": "Robin Demo", "created": "2026-11-02T08:00:00+01:00",
         "text": "Hi **there**"},
        {"author": "Sam Demo", "created": None, "text": "Undated"}]


@pytest.mark.postgres
def test_a_comment_must_be_text_of_at_most_10000_characters(client, db, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    calls = _spy(engine, SHOP, monkeypatch)

    for body in ({"text": ""}, {"text": "   \n"}, {"text": "x" * (MAX_COMMENT_CHARS + 1)}, {}):
        assert client.post(_url(ids[SHOP], 103, "/comments"), json=body).status_code == 422
    assert calls == []
    longest = client.post(_url(ids[SHOP], 103, "/comments"),
                          json={"text": "x" * MAX_COMMENT_CHARS})
    assert longest.status_code == 201, longest.text


@pytest.mark.postgres
def test_a_refused_comment_and_a_thread_that_cant_be_read(client, db, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    provider = engine.manager.clients[SHOP]

    monkeypatch.setattr(provider, "add_comment_to_work_item",
                        lambda wid, text: (False, "Comments are closed"))
    response = client.post(_url(ids[SHOP], 103, "/comments"), json={"text": "Hello"})
    assert (response.status_code, response.json()) == (
        409, {"detail": f"{TRACKER} says “Comments are closed”"})

    monkeypatch.setattr(provider, "get_work_item_comments",
                        lambda wid: (False, "Error fetching comments: boom"))
    response = client.get(_url(ids[SHOP], 103, "/comments"))
    assert (response.status_code, response.json()) == (
        409, {"detail": f"{TRACKER} says “Error fetching comments: boom”"})

    # Posted, but not readable back: the comment as sent, by nobody named, now.
    monkeypatch.setattr(provider, "add_comment_to_work_item", lambda wid, text: (True, "Added"))
    response = client.post(_url(ids[SHOP], 103, "/comments"), json={"text": "Hello"})
    assert response.status_code == 201, response.text
    assert (response.json()["author"], response.json()["text"]) == (None, "Hello")
    assert response.json()["created"] is not None


# ── GET …/open ──────────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_open_redirects_to_the_items_page(client, db):
    _ready(client)
    ids = _ids(db)

    for customer, wid, page in ((SHOP, 103, f"{DEMO_ORG}/Webshop/_workitems/edit/103"),
                                (SHOP, 202, f"{DEMO_ORG}/Data%20Platform/_workitems/edit/202"),
                                (HELP, 101, f"{DEMO_ORG}/Helpdesk/_workitems/edit/101")):
        response = client.get(_url(ids[customer], wid, "/open"), follow_redirects=False)
        assert (response.status_code, response.headers["location"]) == (303, page)


@pytest.mark.postgres
def test_open_without_an_address_is_404(client, db, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    provider = engine.manager.clients[SHOP]

    for answer in (None, "javascript:alert(1)", "/relative"):
        monkeypatch.setattr(provider, "get_work_item_url", lambda wid, _a=answer: _a)
        response = client.get(_url(ids[SHOP], 103, "/open"), follow_redirects=False)
        assert (response.status_code, response.json()) == (
            404, {"detail": f"Could not build the {TRACKER} address for #103"}), answer


# ── Every route: 404, connecting, each user's own, sign-in and the switch ───


def _every_route(client, customer_id, wid, headers=None) -> list:
    """Each route's answer for the item."""
    return [
        client.get(_url(customer_id, wid), headers=headers),
        _patch(client, customer_id, wid, {"priority": 1}, headers),
        _move(client, customer_id, wid, {"column": "Active"}, headers),
        client.get(_url(customer_id, wid, "/comments"), headers=headers),
        client.post(_url(customer_id, wid, "/comments"), json={"text": "Hi"}, headers=headers),
        client.get(_url(customer_id, wid, "/open"), headers=headers, follow_redirects=False),
    ]


@pytest.mark.postgres
def test_an_unknown_customer_or_item_is_404(client, db):
    _ready(client)
    ids = _ids(db)

    for customer_id, wid, detail in (
            (max(ids.values()) + 100, 103, routes_work_items.NO_SUCH_CUSTOMER),
            (ids["Acme"], 101, routes_work_items.NO_SUCH_ITEM),  # no tracker
            (ids[SHOP], 999, routes_work_items.NO_SUCH_ITEM),
            (ids[HELP], 113, routes_work_items.NO_SUCH_ITEM)):  # the Webshop's, not its own
        for response in _every_route(client, customer_id, wid):
            assert (response.status_code, response.json()) == (404, {"detail": detail}), (
                customer_id, wid, response.request.method, response.request.url)
    assert client.get(_url(0, 103)).status_code == 422


@pytest.mark.postgres
def test_a_disabled_customer_is_404(client, db):
    _ready(client)
    ids = _ids(db)

    db.disable_customer(HELP)  # its items still cached, its connection still open

    for response in _every_route(client, ids[HELP], 102):
        assert (response.status_code, response.json()) == (
            404, {"detail": routes_work_items.NO_SUCH_CUSTOMER}), response.request.url


@pytest.mark.postgres
def test_while_the_trackers_connect_every_route_is_409(client, db, slow_connect):
    ids = _ids(db)

    for response in _every_route(client, ids[SHOP], 103):
        assert (response.status_code, response.json()) == (
            409, {"detail": f"Connecting to {TRACKER}…"}), response.request.url
    for response in _every_route(client, ids["Acme"], 103):  # no tracker to connect
        assert response.status_code == 404
    assert 1 in core_app._tracker_background_starts  # started, never waited for

    slow_connect.set()
    _ready(client)
    assert _detail(client, ids[SHOP], 103)["connected"] is True


@pytest.mark.postgres
def test_while_the_trackers_could_not_connect_every_route_is_409_not_connected(
        client, db, rejected_token):
    """Within the pause after a start that did not connect (spec D17's
    Q36): D8's message for a missing connection, never "No such work item"
    (no engine, so no cache, to tell)."""
    ids = _ids(db)
    assert client.get("/api/tracker/sync").json()["state"] == "connecting"
    started = core_app._tracker_background_starts[1]
    _until(started.done)
    assert client.get("/api/tracker/sync").json()["state"] == "not_connected"

    for response in _every_route(client, ids[SHOP], 103):
        assert (response.status_code, response.json()) == (
            409, {"detail": f"Not connected to {TRACKER}"}), response.request.url
    for response in _every_route(client, ids["Acme"], 103):  # no tracker to connect
        assert (response.status_code, response.json()) == (
            404, {"detail": routes_work_items.NO_SUCH_ITEM}), response.request.url
    assert core_app._tracker_background_starts[1] is started  # nothing started meanwhile


@pytest.mark.postgres
def test_another_users_customer_is_404(client, db, app_db, tmp_path, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    calls = _spy(engine, SHOP, monkeypatch)

    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())
    ada = {ACCESS_HEADER: token(sub=ADA)}
    for response in _every_route(client, ids[SHOP], 103, ada):
        assert (response.status_code, response.json()) == (
            404, {"detail": routes_work_items.NO_SUCH_CUSTOMER}), response.request.url

    # Her own customer on her own Demo board: her own copy, never user 1's.
    layer = _data_layer(_user_key(app_db, ADA), tmp_path)
    layer.insert_tracker(TRACKER, "demo", org_url=DEMO_ORG, pat_token="no token needed")
    layer.insert_customer("Ada's shop", "2025-01-01", 1000, tracker_name=TRACKER,
                          tracker_project=WEBSHOP)
    _ready(client, ada)
    hers = _ids(layer)["Ada's shop"]
    for response in _every_route(client, ids[SHOP], 103, ada):
        assert response.status_code == 404
    assert _patch(client, hers, 103, {"priority": 4}, ada).status_code == 200
    assert client.post(_url(hers, 103, "/comments"), json={"text": "Ada's"},
                       headers=ada).status_code == 201

    monkeypatch.setattr(auth, "_config", AuthConfig())  # user 1 again: theirs as before
    assert calls == []
    assert _detail(client, ids[SHOP], 103)["priority"] == 2
    assert client.get(_url(ids[SHOP], 103, "/comments")).json() == []


@pytest.mark.postgres
def test_a_cross_site_write_is_refused(client, db):
    engine = _ready(client)
    ids = _ids(db)

    for site in ({"Sec-Fetch-Site": "cross-site"}, {"Origin": "https://evil.example"}):
        responses = (_patch(client, ids[SHOP], 103, {"priority": 4}, site),
                     _move(client, ids[SHOP], 103, {"column": "New"}, site),
                     client.post(_url(ids[SHOP], 103, "/comments"), json={"text": "Hi"},
                                 headers=site))
        for response in responses:
            assert (response.status_code, response.json()) == (
                403, {"error": "cross-site request refused"})
    item = _item(engine, SHOP, 103)
    assert (item["priority"], item["state"], item["comments"]) == (2, "Active", [])


def test_the_work_item_routes_need_a_sign_in(client, hosted):
    for response in _every_route(client, 1, 103):
        assert (response.status_code, response.json()) == (401, {"detail": "Not signed in"})
    assert core_app._tracker_background_starts == {}


def test_with_the_switch_off_there_are_no_work_item_routes(monkeypatch):
    monkeypatch.delenv(api.SWITCH, raising=False)
    app = _App()
    main.install_routes(app)
    off = TestClient(app)

    for response in _every_route(off, 1, 103):
        assert response.status_code == 404


# ── The plain module: the contacts list ─────────────────────────────────────


def _loader(tmp_path, text=None):
    """A ConfigLoader's user_path, over a folder holding the contacts list."""
    if text is not None:
        (tmp_path / work_items.CONTACTS_FILE).write_text(text, encoding="utf-8")
    return SimpleNamespace(user_path=lambda name: tmp_path / name)


def test_the_assignee_options_follow_niceguis_forms(tmp_path):
    loader = _loader(tmp_path, CONTACTS)

    assert work_items.assignee_options(loader, SHOP) == ("Robin Demo", "Sam Demo", "Kim Default")
    assert work_items.assignee_options(loader, SHOP, "Sam Demo") == (
        "Robin Demo", "Sam Demo", "Kim Default")  # once
    assert work_items.assignee_options(loader, HELP, "Alex Demo") == ("Anyone Demo", "Alex Demo")

    # A customer listed without assignees has none (no default's), as the form reads it.
    listed = _loader(tmp_path, 'customers:\n  "Demo Webshop":\n    contacts: [x]\n'
                               'default:\n  assignees: [Anyone]\n')
    assert work_items.assignee_options(listed, SHOP, None) == ()
    assert work_items.assignee_options(listed, HELP, None) == ("Anyone",)


def test_a_missing_or_broken_contacts_list_offers_the_current_assignee(tmp_path):
    assert work_items.assignee_options(_loader(tmp_path), SHOP, "Alex Demo") == ("Alex Demo",)
    for text in ("[a list]", "customers: 3", "customers:\n  X:\n    assignees: 7\n", "a: [b"):
        assert work_items.assignee_options(_loader(tmp_path, text), "X", "Alex Demo") == (
            "Alex Demo",), text
