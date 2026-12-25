"""The Board's API (spec next-ui-build-7 D8, ticket 09): GET /api/board (the
state, the tabs and the combined levels) and GET /api/board/items (a tab's
or the combined board's columns, cards and Done zone, searched on the
server).

With the Demo tracker (WORKTIMER_DEMO=1), as the seed sets it up: user 1's
Demo Webshop on both its projects (Webshop on Agile, main; Data Platform on
a Basic process) and Demo Helpdesk on the Jira-like Demo, whose ids 101–112
repeat the Webshop's; Acme has no tracker. The app as main.py puts it
together, on a throwaway database of the dev Postgres, inside one TestClient
session so the engine the API starts keeps connecting and syncing in the
background between requests.
"""

import asyncio
import contextlib
import logging
import threading
import time

import psycopg
import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, CONFIG, token, verifier
from src import api, auth
from src import globals as wt_globals
from src.api import routes_board, routes_tracker
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.trackers.demo import DATA_PLATFORM, HELPDESK, WEBSHOP, DemoJiraProvider, DemoProvider

SYNC_SECONDS = 15
DEMO_ORG = "https://demo.invalid"
SHOP, HELP = "Demo Webshop", "Demo Helpdesk"
WEBSHOP_TAB, PLATFORM_TAB = f"{SHOP} · {WEBSHOP}", f"{SHOP} · {DATA_PLATFORM}"
SHOP_COLOR, HELP_COLOR = "#a3e635", "#a78bfa"
NOT_READY = {"syncing": False, "tabs": [], "combined_levels": []}
NO_ITEMS = {"columns": [], "done": {"column": None, "count": 0, "recent": []}}


def _quiet(name="test.api_board") -> logging.Logger:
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
    folder (and its token key) and user 1's settings in tmp_path. Yields the
    admin conninfo."""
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
    yield pg_schema_db
    for key in [k for k in wt_globals._shared_databases if k[0] == url]:
        wt_globals._shared_databases.pop(key)
    if url in wt_globals._shared_pools:
        wt_globals._shared_pools.pop(url).close()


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
    layer.insert_tracker("Demo board", "demo", org_url=DEMO_ORG, pat_token="no token needed")
    layer.insert_customer(SHOP, "2025-01-01", 1100, tracker_name="Demo board",
                          tracker_project=WEBSHOP, color=SHOP_COLOR)
    layer.update_customer(SHOP, SHOP, extra_tracker_projects=[DATA_PLATFORM])
    layer.insert_project(SHOP, "Checkout", git_id=103)
    layer.insert_customer(HELP, "2025-01-01", 1000, tracker_name="Demo board",
                          tracker_project=HELPDESK, color=HELP_COLOR)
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


@pytest.fixture
def fetches(monkeypatch):
    """The Demo tracker's fetches pass while the event is set (it is at
    first): `.clear()` holds the next ones, `.set()` lets them through."""
    gate = threading.Event()
    gate.set()
    fetch = DemoProvider.fetch_work_items

    def gated(self, *args, **kwargs):
        gate.wait(SYNC_SECONDS)
        return fetch(self, *args, **kwargs)

    monkeypatch.setattr(DemoProvider, "fetch_work_items", gated)
    yield gate
    gate.set()


def _until(condition, seconds=SYNC_SECONDS):
    deadline = time.monotonic() + seconds
    while not condition():
        assert time.monotonic() < deadline, "timed out waiting"
        time.sleep(0.05)


def _board(client, headers=None) -> dict:
    response = client.get("/api/board", headers=headers)
    assert response.status_code == 200, response.text
    return response.json()


def _items(client, headers=None, **params) -> dict:
    response = client.get("/api/board/items", params=params, headers=headers)
    assert response.status_code == 200, response.text
    return response.json()


def _ready(client, headers=None) -> dict:
    """The Board once the user's trackers are connected and nothing syncs
    any more (the sync status polled as the page polls it)."""
    def settled():
        status = client.get("/api/tracker/sync", headers=headers).json()
        return status["state"] != "connecting" and not status["running"]

    _until(settled)
    board = _board(client, headers)
    assert board["state"] == "ready"
    return board


def _cards(items: dict) -> dict:
    """{column: [its cards' ids]}."""
    return {c["name"]: [card["id"] for card in c["cards"]] for c in items["columns"]}


def _card(items: dict, wid: int) -> dict:
    return next(card for column in items["columns"] for card in column["cards"]
                if card["id"] == wid)


def _customer_ids(layer) -> dict:
    return {c.customer_name: c.customer_id for c in layer.get_customer_list()}


def _user_key(app_db, sub: str) -> int:
    with psycopg.connect(app_db) as admin:
        [(key,)] = admin.execute("select key_user from users where bk_user = %s",
                                 (sub,)).fetchall()
    return key


# ── GET /api/board ──────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_the_tabs_with_their_kinds_types_and_last_sync(client, db):
    board = _ready(client)
    ids = _customer_ids(db)

    assert board["syncing"] is False
    assert [t["key"] for t in board["tabs"]] == [HELP, WEBSHOP_TAB, PLATFORM_TAB]  # no Acme
    assert board["combined_levels"] == ["Epics", "Features", "Working items", "Tasks"]
    helpdesk, webshop, platform = board["tabs"]
    # The Jira-like Demo: one project, so its tab is the customer; no task level.
    assert helpdesk == {
        "key": HELP, "label": HELP, "customer_id": ids[HELP], "customer": HELP,
        "project": None, "color": HELP_COLOR, "tracker": "Demo board", "kind": "demo",
        "connected": True,
        "last_sync": "2026-11-27T12:50:00+01:00",  # its newest change, in Stockholm
        "types": ["Sub-task", "Story", "Epic"], "preferred_type": "Story", "moves_state": []}
    assert webshop == {
        "key": WEBSHOP_TAB, "label": WEBSHOP_TAB, "customer_id": ids[SHOP], "customer": SHOP,
        "project": WEBSHOP, "color": SHOP_COLOR, "tracker": "Demo board", "kind": "demo",
        "connected": True, "last_sync": "2026-11-28T11:40:00+01:00",
        "types": ["Task", "User Story", "Feature", "Epic"], "preferred_type": "User Story",
        "moves_state": ["Task"]}
    assert (platform["project"], platform["types"], platform["preferred_type"],
            platform["moves_state"]) == (DATA_PLATFORM, ["Task", "Issue", "Epic"], "Issue",
                                         ["Task"])
    assert platform["last_sync"] == webshop["last_sync"]  # the customer's watermark

    # The user's zone, read on every request.
    db.set_user_timezone("America/New_York")
    assert _board(client)["tabs"][1]["last_sync"] == "2026-11-28T05:40:00-05:00"


@pytest.mark.postgres
def test_connecting_and_the_first_sync_with_nothing_cached(client, db, slow_connect, fetches):
    fetches.clear()  # the first sync waits for its fetch

    assert _board(client) == {"state": "connecting", **NOT_READY}
    assert _items(client, tab=WEBSHOP_TAB, type="User Story") == {"state": "connecting",
                                                                  **NO_ITEMS}
    assert 1 in core_app._tracker_background_starts  # started, never waited for

    slow_connect.set()
    _until(lambda: core_app.get_tracker_engine(1) is not None)
    syncing = _board(client)
    assert (syncing["state"], syncing["syncing"]) == ("ready", True)

    fetches.set()
    assert _ready(client)["syncing"] is False


@pytest.mark.postgres
def test_without_a_customer_on_a_tracker_there_is_no_board(client, app_db, tmp_path):
    layer = _data_layer(1, tmp_path)
    layer.insert_customer("Acme", "2025-01-01", 1000)

    assert _board(client) == {"state": "none", **NOT_READY}
    assert _items(client, combined="true", level="Working items") == {"state": "none",
                                                                      **NO_ITEMS}
    assert core_app._tracker_background_starts == {}


@pytest.mark.postgres
def test_a_tracker_that_is_not_connected_keeps_its_cached_cards(client, helpdesk_down):
    board = _ready(client)

    tabs = {t["key"]: t for t in board["tabs"]}
    helpdesk = tabs[HELP]
    assert (helpdesk["connected"], helpdesk["tracker"], helpdesk["kind"]) == (
        False, "Demo board", "demo")
    assert helpdesk["last_sync"] == "2026-11-27T12:50:00+01:00"  # the items' last sync
    # Its own cached types, never the Webshop's tracker's; still no task level.
    assert (helpdesk["types"], helpdesk["preferred_type"], helpdesk["moves_state"]) == (
        ["Sub-task", "Story", "Epic"], "Story", [])
    assert tabs[WEBSHOP_TAB]["connected"] is True

    stories = _items(client, tab=HELP, type="Story")
    assert _cards(stories) == {"In Review": [102], "To Do": [105, 109], "In Progress": [106]}
    assert (stories["done"]["column"], stories["done"]["count"]) == ("Done", 2)
    assert _card(stories, 102)["title"] == "HELP-119 Reset a password without calling support"


# ── GET /api/board/items: a tab ─────────────────────────────────────────────


@pytest.mark.postgres
def test_a_tabs_columns_with_active_split_and_its_done_half(client, db):
    _ready(client)
    ids = _customer_ids(db)

    stories = _items(client, tab=WEBSHOP_TAB, type="User Story")

    assert stories["state"] == "ready"
    assert [(c["name"], c["split"]) for c in stories["columns"]] == [
        ("New", False), ("Active", True), ("Resolved", False)]
    assert _cards(stories) == {"New": [106], "Active": [103, 109, 113], "Resolved": [107]}
    active = stories["columns"][1]["cards"]
    assert [c["done_half"] for c in active] == [False, True, True]  # 109 and 113
    assert _card(stories, 103) == {
        "customer_id": ids[SHOP], "customer": SHOP, "project": WEBSHOP, "board": WEBSHOP_TAB,
        "id": 103, "type": "User Story",
        "title": "Show the order summary beside the payment form", "state": "Active",
        "column": "Active", "done_half": False, "priority": 2, "assignee": "Alex Demo",
        "parent": {"id": 102, "type": "Feature", "title": "One-page checkout"},
        "children": [
            {"id": 104, "type": "Task", "title": "Build the summary component",
             "state": "Active"},
            {"id": 105, "type": "Task", "title": "Write tests for the summary", "state": "New"}],
        "child_level": {"name": "Tasks", "type": "Task"}}
    assert _card(stories, 106)["assignee"] is None  # nobody: null, not ""


@pytest.mark.postgres
def test_the_task_level_and_the_helpdesks_statuses(client, db):
    _ready(client)

    tasks = _items(client, tab=WEBSHOP_TAB, type="Task")  # the states are the columns
    assert _cards(tasks) == {"New": [105], "Active": [104]}
    assert _card(tasks, 104)["column"] is None and _card(tasks, 104)["child_level"] is None

    stories = _items(client, tab=HELP, type="Story")
    assert [c["name"] for c in stories["columns"]] == ["To Do", "In Progress", "In Review"]
    assert _cards(stories) == {"To Do": [105, 109], "In Progress": [106], "In Review": [102]}
    review = _card(stories, 102)
    assert (review["project"], review["board"], review["column"]) == (None, HELP, "In Review")
    assert review["parent"] == {"id": 101, "type": "Epic", "title": "HELP-118 Customer portal"}
    assert review["children"] == [{"id": 104, "type": "Sub-task",
                                   "title": "HELP-121 Expire the link after an hour",
                                   "state": "In Progress"}]  # 103 is done
    assert review["child_level"] == {"name": "Sub-tasks", "type": "Sub-task"}

    subtasks = _items(client, tab=HELP, type="Sub-task")
    assert _card(subtasks, 107)["priority"] is None  # none: no dot


@pytest.mark.postgres
def test_the_done_zone(client, db):
    _ready(client)

    stories = _items(client, tab=WEBSHOP_TAB, type="User Story")["done"]
    assert (stories["column"], stories["count"]) == ("Closed", 2)
    assert [c["id"] for c in stories["recent"]] == [110, 117]  # newest first
    assert stories["recent"][0]["title"] == "Remember the last payment method"
    helpdesk = _items(client, tab=HELP, type="Story")["done"]
    assert (helpdesk["column"], helpdesk["count"]) == ("Done", 2)
    assert [(c["id"], c["customer"]) for c in helpdesk["recent"]] == [(110, HELP), (112, HELP)]

    # Never searched.
    assert _items(client, tab=WEBSHOP_TAB, type="User Story", q="nothing like it")["done"] == \
        stories


@pytest.mark.postgres
def test_the_search_by_id_and_through_the_parent_chain(client, db):
    _ready(client)

    def found(q, tab=WEBSHOP_TAB, wtype="User Story"):
        return _cards(_items(client, tab=tab, type=wtype, q=q))

    assert found("#113") == {"New": [], "Active": [113], "Resolved": []}
    assert found("#108") == {"New": [], "Active": [109], "Resolved": []}  # its parent; 110 done
    # The grandparent's title: Epic 101's stories, through Features 102 and 108.
    assert found("checkout REDESIGN") == {"New": [106], "Active": [103, 109], "Resolved": [107]}
    # The Helpdesk's own 101 and 102, never the Webshop's of the same ids.
    assert found("#102", HELP, "Sub-task") == {"To Do": [], "In Progress": [104],
                                               "In Review": []}
    assert found("one-page checkout", HELP, "Sub-task") == {"To Do": [], "In Progress": [],
                                                            "In Review": []}


@pytest.mark.postgres
def test_incl_done_counts_only_with_a_search(client, db):
    _ready(client)

    def found(**params):
        return _cards(_items(client, tab=WEBSHOP_TAB, type="User Story", **params))

    # 103 by its title; 109 and 110 by their parent 108, "Payment options".
    assert found(q="payment", done="true") == {"New": [], "Active": [103, 109],
                                               "Resolved": [], "Closed": [110]}
    assert found(q="payment") == {"New": [], "Active": [103, 109], "Resolved": []}
    assert "Closed" not in found(done="true")


@pytest.mark.postgres
def test_an_unknown_tab_type_or_level_is_404(client, db):
    _ready(client)

    for params, detail in (
            ({"tab": "Nobody", "type": "User Story"}, routes_board.NO_SUCH_TAB),
            ({"type": "User Story"}, routes_board.NO_SUCH_TAB),
            ({"tab": HELP, "type": "User Story"}, routes_board.NO_SUCH_TYPE),  # Webshop's type
            ({"tab": HELP}, routes_board.NO_SUCH_TYPE),
            ({"combined": "true", "level": "Bugs"}, routes_board.NO_SUCH_LEVEL),
            ({"combined": "true"}, routes_board.NO_SUCH_LEVEL)):
        response = client.get("/api/board/items", params=params)
        assert (response.status_code, response.json()) == (404, {"detail": detail}), params


# ── GET /api/board/items: the combined board ────────────────────────────────


@pytest.mark.postgres
def test_the_combined_board_has_101_under_both_customers(client, db):
    _ready(client)
    ids = _customer_ids(db)

    epics = _items(client, combined="true", level="Epics", q="#101")

    assert [c["name"] for c in epics["columns"]] == ["To do", "In progress"]
    cards = epics["columns"][1]["cards"]
    assert [(c["customer"], c["id"]) for c in cards] == [(SHOP, 101), (HELP, 101)]
    assert [(c["customer_id"], c["board"], c["title"]) for c in cards] == [
        (ids[SHOP], WEBSHOP_TAB, "Checkout redesign"),
        (ids[HELP], HELP, "HELP-118 Customer portal")]
    assert epics["done"]["column"] == "Done"

    # The working items of both, each with its own customer's parent.
    working = _items(client, combined="true", level="Working items", q="#106")
    found = [card for column in working["columns"] for card in column["cards"]]
    assert [(c["customer"], c["id"], c["parent"]["id"]) for c in found] == [
        (SHOP, 106, 102), (HELP, 106, 101)]
    with_done = _items(client, combined="true", level="Working items", q="#110", done="true")
    assert _cards(with_done)["Done"] == [110, 110]


# ── Each user's own, sign-in and the switch ─────────────────────────────────


@pytest.mark.postgres
def test_another_users_customers_are_never_listed(client, db, app_db, tmp_path, monkeypatch):
    mine = _ready(client)

    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())
    ada = {ACCESS_HEADER: token(sub=ADA)}
    assert _board(client, ada) == {"state": "none", **NOT_READY}  # no tracker of hers
    assert _items(client, ada, tab=WEBSHOP_TAB, type="User Story") == {"state": "none",
                                                                      **NO_ITEMS}

    # Her own customer on her own Demo board: her own tabs and cards only.
    layer = _data_layer(_user_key(app_db, ADA), tmp_path)
    layer.insert_tracker("Demo board", "demo", org_url=DEMO_ORG, pat_token="no token needed")
    layer.insert_customer("Ada's shop", "2025-01-01", 1000, tracker_name="Demo board",
                          tracker_project=WEBSHOP)
    hers = _ready(client, ada)
    assert [t["key"] for t in hers["tabs"]] == [f"Ada's shop · {WEBSHOP}",
                                                f"Ada's shop · {DATA_PLATFORM}"]
    assert not {t["customer_id"] for t in hers["tabs"]} & {t["customer_id"] for t in mine["tabs"]}
    response = client.get("/api/board/items", params={"tab": WEBSHOP_TAB, "type": "User Story"},
                          headers=ada)
    assert (response.status_code, response.json()) == (404, {"detail": routes_board.NO_SUCH_TAB})
    epics = _items(client, ada, combined="true", level="Epics", q="#101")
    assert [(c["customer"], c["id"]) for col in epics["columns"] for c in col["cards"]] == [
        ("Ada's shop", 101)]

    monkeypatch.setattr(auth, "_config", AuthConfig())  # user 1 again: theirs as before
    assert _board(client)["tabs"] == mine["tabs"]


def test_the_board_routes_need_a_sign_in(client, hosted):
    for response in (client.get("/api/board"),
                     client.get("/api/board/items", params={"tab": HELP, "type": "Story"})):
        assert (response.status_code, response.json()) == (401, {"detail": "Not signed in"})
    assert core_app._tracker_background_starts == {}


def test_with_the_switch_off_there_are_no_board_routes(monkeypatch):
    monkeypatch.delenv(api.SWITCH, raising=False)
    app = _App()
    main.install_routes(app)
    off = TestClient(app)

    assert off.get("/api/board").status_code == 404
    assert off.get("/api/board/items", params={"tab": HELP, "type": "Story"}).status_code == 404
