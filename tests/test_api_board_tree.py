"""The Hierarchy's API (spec next-ui-build-7 D8 and D4, ticket 10): GET
/api/board/tree, one tab's tree as indented rows from src/work_tree.py, its
Focus choices and default focus, and the board columns in view.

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
NO_TREE = {"rows": [], "focus_options": [], "default_focus": None, "columns": []}


def _quiet(name="test.api_board_tree") -> logging.Logger:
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
                          tracker_project=WEBSHOP, color="#a3e635")
    layer.update_customer(SHOP, SHOP, extra_tracker_projects=[DATA_PLATFORM])
    layer.insert_project(SHOP, "Checkout", git_id=103)
    layer.insert_customer(HELP, "2025-01-01", 1000, tracker_name="Demo board",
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


def _status(client, headers=None) -> dict:
    return client.get("/api/tracker/sync", headers=headers).json()


def _ready(client, headers=None) -> None:
    """The user's trackers are connected and nothing syncs any more (the
    sync status polled as the page polls it)."""
    def settled():
        status = _status(client, headers)
        return status["state"] != "connecting" and not status["running"]

    _until(settled)
    assert _status(client, headers)["state"] == "ready"


def _get(client, headers=None, **params):
    return client.get("/api/board/tree", params=params, headers=headers)


def _tree(client, headers=None, **params) -> dict:
    response = _get(client, headers, **params)
    assert response.status_code == 200, response.text
    tree = response.json()
    assert tree["state"] == "ready"
    return tree


def _rows(tree: dict) -> list:
    """(id, depth) of each row, in tree order."""
    return [(r["id"], r["depth"]) for r in tree["rows"]]


def _row(tree: dict, wid: int) -> dict:
    return next(r for r in tree["rows"] if r["id"] == wid)


def _progress(tree: dict) -> dict:
    """{id: (done, total)} of the rows with progress."""
    return {r["id"]: (r["progress"]["done"], r["progress"]["total"])
            for r in tree["rows"] if r["progress"] is not None}


def _user_key(app_db, sub: str) -> int:
    with psycopg.connect(app_db) as admin:
        [(key,)] = admin.execute("select key_user from users where bk_user = %s",
                                 (sub,)).fetchall()
    return key


# ── The trees of the Demo trackers ──────────────────────────────────────────


@pytest.mark.postgres
def test_the_webshops_tree_with_progress_on_its_epic_and_feature(client, db):
    _ready(client)

    tree = _tree(client, tab=WEBSHOP_TAB)

    # Epic → Feature → User Story; Closed 110, 115–118 and Removed 114 left
    # out, Resolved 107 shown; the tasks 104 and 105 folded under 103.
    assert _rows(tree) == [(101, 0), (102, 1), (103, 2), (106, 2), (107, 2), (108, 1),
                           (109, 2), (111, 0), (112, 1), (113, 2)]
    # By level: the Epics and Features over their stories, Removed 114 left
    # out, Closed 110 counted though not shown, Resolved 107 not done.
    assert _progress(tree) == {101: (1, 5), 102: (0, 3), 108: (1, 2), 111: (0, 1),
                               112: (0, 1)}
    assert _row(tree, 103) == {
        "id": 103, "type": "User Story",
        "title": "Show the order summary beside the payment form", "depth": 2,
        "parent_id": 102, "column": "Active", "done": False, "done_half": False,
        "assignee": "Alex Demo", "progress": None,
        "tasks": {"count": 2, "rows": [
            {"id": 104, "type": "Task", "title": "Build the summary component", "depth": 3,
             "parent_id": 103, "column": None, "done": False, "done_half": False,
             "assignee": "Alex Demo", "progress": None, "tasks": None},
            {"id": 105, "type": "Task", "title": "Write tests for the summary", "depth": 3,
             "parent_id": 103, "column": None, "done": False, "done_half": False,
             "assignee": None, "progress": None, "tasks": None}]}}
    # Active's Done half: 109 and 113, not done.
    assert [r["id"] for r in tree["rows"] if r["done_half"]] == [109, 113]
    assert not _row(tree, 109)["done"]
    assert _row(tree, 106)["tasks"] == {"count": 0, "rows": []}
    assert _row(tree, 101)["tasks"] is None and _row(tree, 101)["parent_id"] is None
    assert [o["label"] for o in tree["focus_options"]] == [
        "Epic #101: Checkout redesign", "Epic #111: Product search",
        "Feature #102: One-page checkout", "Feature #108: Payment options",
        "Feature #112: Search suggestions"]
    assert tree["default_focus"] is None  # 10 rows
    assert tree["columns"] == ["Active", "New", "Resolved"]


@pytest.mark.postgres
def test_the_data_platforms_basic_epic_over_issues(client, db):
    _ready(client)

    tree = _tree(client, tab=PLATFORM_TAB)

    # Basic: Epic → Issue, the Epic the level above the working one.
    assert _rows(tree) == [(201, 0), (202, 1), (205, 1), (207, 0), (208, 1), (210, 1)]
    assert _progress(tree) == {201: (1, 3), 207: (0, 2)}  # 206 Done
    issue = _row(tree, 202)
    assert issue["progress"] is None
    assert [t["id"] for t in issue["tasks"]["rows"]] == [204]  # 203 is Done
    assert [o["id"] for o in tree["focus_options"]] == [201, 207]
    assert tree["columns"] == ["Doing", "To Do"]

    closed = _row(_tree(client, tab=PLATFORM_TAB, closed="true"), 202)["tasks"]
    assert closed["count"] == 2
    assert [(t["id"], t["done"]) for t in closed["rows"]] == [(203, True), (204, False)]


@pytest.mark.postgres
def test_the_helpdesks_jira_like_levels_fold_no_tasks(client, db):
    _ready(client)

    tree = _tree(client, tab=HELP)

    # Epic → Story → Sub-task, each a plain level: the Sub-tasks are rows,
    # no task folds. Done 103, 110, 111 and 112 left out.
    assert _rows(tree) == [(101, 0), (102, 1), (104, 2), (105, 1), (106, 1), (107, 2),
                           (108, 0), (109, 1)]
    assert all(r["tasks"] is None for r in tree["rows"])
    assert (_row(tree, 104)["type"], _row(tree, 104)["column"]) == ("Sub-task", "In Progress")
    # Its own items, never the Webshop's of the same ids.
    assert _row(tree, 101)["title"] == "HELP-118 Customer portal"
    assert _progress(tree) == {101: (0, 3), 108: (1, 2)}  # Story 110 is Done
    assert [(o["id"], o["label"]) for o in tree["focus_options"]] == [
        (101, "Epic #101: HELP-118 Customer portal"),
        (108, "Epic #108: HELP-125 Faster first answers")]
    assert tree["columns"] == ["In Progress", "In Review", "To Do"]

    # Its board_column_done is the done flag, not a Done half.
    done = _row(_tree(client, tab=HELP, closed="true"), 110)
    assert (done["column"], done["done"], done["done_half"]) == ("Done", True, False)


@pytest.mark.postgres
def test_a_tracker_that_is_not_connected_keeps_its_cached_tree(client, helpdesk_down):
    _ready(client)

    tree = _tree(client, tab=HELP)
    assert _rows(tree) == [(101, 0), (102, 1), (104, 2), (105, 1), (106, 1), (107, 2),
                           (108, 0), (109, 1)]
    assert all(r["tasks"] is None for r in tree["rows"])  # still no task level
    assert _progress(tree) == {101: (0, 3), 108: (1, 2)}


# ── Focus and Closed ────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_focus_shows_one_items_subtree(client, db):
    _ready(client)
    whole = _tree(client, tab=WEBSHOP_TAB)

    feature = _tree(client, tab=WEBSHOP_TAB, focus=102)
    assert _rows(feature) == [(102, 0), (103, 1), (106, 1), (107, 1)]
    assert [t["depth"] for t in _row(feature, 103)["tasks"]["rows"]] == [2, 2]
    # The choices stay the whole tree's; the columns follow the rows in view.
    assert feature["focus_options"] == whole["focus_options"]
    assert feature["columns"] == ["Active", "New", "Resolved"]
    assert _tree(client, tab=WEBSHOP_TAB, focus=111)["columns"] == ["Active", "New"]

    # 0 is the whole tree, as no focus is when there is no default.
    assert _tree(client, tab=WEBSHOP_TAB, focus=0) == whole
    # The Helpdesk's own 101, not the Webshop's.
    assert _rows(_tree(client, tab=HELP, focus=101)) == [(101, 0), (102, 1), (104, 2),
                                                         (105, 1), (106, 1), (107, 2)]


@pytest.mark.postgres
def test_an_unknown_focus_or_a_closed_one_without_closed_is_404(client, db):
    _ready(client)

    # 9999 is no item; 115 a closed Epic while Closed is off; 201 the other
    # tab's (Data Platform).
    for focus in (9999, 115, 201, -1):
        response = _get(client, tab=WEBSHOP_TAB, focus=focus)
        assert (response.status_code, response.json()) == (
            404, {"detail": routes_board.NO_SUCH_FOCUS}), focus
    # Any shown item can be focused on, not only the Focus choices.
    assert _rows(_tree(client, tab=WEBSHOP_TAB, focus=103)) == [(103, 0)]

    closed = _tree(client, tab=WEBSHOP_TAB, focus=115, closed="true")
    assert _rows(closed) == [(115, 0), (116, 1), (117, 2)]
    assert _progress(closed) == {115: (1, 1), 116: (1, 1)}


@pytest.mark.postgres
def test_closed_adds_the_closed_and_removed_items(client, db):
    _ready(client)

    tree = _tree(client, tab=WEBSHOP_TAB, closed="true")

    assert _rows(tree) == [(101, 0), (102, 1), (103, 2), (106, 2), (107, 2), (108, 1),
                           (109, 2), (110, 2), (111, 0), (112, 1), (113, 2), (114, 2),
                           (115, 0), (116, 1), (117, 2)]
    assert _row(tree, 110)["done"] and _row(tree, 115)["done"]
    assert not _row(tree, 114)["done"]  # Removed: shown, not done
    assert [t["id"] for t in _row(tree, 117)["tasks"]["rows"]] == [118]
    assert [o["id"] for o in tree["focus_options"]] == [101, 111, 115, 102, 108, 112, 116]
    # Done rows lend the colours no column.
    assert tree["columns"] == ["Active", "New", "Resolved"]


@pytest.mark.postgres
def test_a_tree_over_60_rows_opens_on_its_default_focus(client, db):
    _ready(client)
    shop = core_app.get_tracker_engine(1).manager.clients[SHOP]
    for i in range(51):  # 10 rows + 51 under Feature 112
        ok, message = shop.create_item("User Story", f"Made-up {i}", parent=112,
                                       project=WEBSHOP)
        assert ok, message
    started = client.post("/api/tracker/sync", json={"full": False})
    assert started.status_code == 202, started.text
    _ready(client)
    assert _status(client)["last_result"]["ok"] is True

    opened = _tree(client, tab=WEBSHOP_TAB)
    assert opened["default_focus"] == 101  # the first root-level item by id
    assert _rows(opened) == [(101, 0), (102, 1), (103, 2), (106, 2), (107, 2), (108, 1),
                             (109, 2)]
    whole = _tree(client, tab=WEBSHOP_TAB, focus=0)
    assert len(whole["rows"]) == 61 and whole["default_focus"] == 101
    assert _progress(whole)[112] == (0, 52)
    other = _tree(client, tab=WEBSHOP_TAB, focus=111)
    assert other["rows"][0]["id"] == 111 and len(other["rows"]) == 54
    # The Data Platform's tree is its own: short, so it opens whole.
    assert _tree(client, tab=PLATFORM_TAB)["default_focus"] is None


# ── The states, the tab, each user's own, sign-in and the switch ────────────


@pytest.mark.postgres
def test_connecting_and_without_a_tracker_there_is_no_tree(client, db, slow_connect):
    assert _get(client, tab=WEBSHOP_TAB).json() == {"state": "connecting", **NO_TREE}
    assert 1 in core_app._tracker_background_starts  # started, never waited for

    slow_connect.set()
    _ready(client)
    assert _rows(_tree(client, tab=WEBSHOP_TAB))[0] == (101, 0)


@pytest.mark.postgres
def test_without_a_customer_on_a_tracker_the_state_is_none(client, app_db, tmp_path):
    _data_layer(1, tmp_path).insert_customer("Acme", "2025-01-01", 1000)

    response = _get(client, tab="Acme")
    assert (response.status_code, response.json()) == (200, {"state": "none", **NO_TREE})
    assert core_app._tracker_background_starts == {}


@pytest.mark.postgres
def test_an_unknown_tab_is_404(client, db):
    _ready(client)

    for tab in ("Nobody", "Acme", SHOP, WEBSHOP):  # Acme has no tracker; the Shop two tabs
        response = _get(client, tab=tab)
        assert (response.status_code, response.json()) == (
            404, {"detail": routes_board.NO_SUCH_TAB}), tab
    assert _get(client).status_code == 422  # the tab is required


@pytest.mark.postgres
def test_another_users_tabs_are_never_shown(client, db, app_db, tmp_path, monkeypatch):
    _ready(client)
    mine = _tree(client, tab=WEBSHOP_TAB)

    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())
    ada = {ACCESS_HEADER: token(sub=ADA)}
    assert _get(client, ada, tab=WEBSHOP_TAB).json() == {"state": "none", **NO_TREE}

    # Her own customer on her own Demo board: her own tree only.
    layer = _data_layer(_user_key(app_db, ADA), tmp_path)
    layer.insert_tracker("Demo board", "demo", org_url=DEMO_ORG, pat_token="no token needed")
    layer.insert_customer("Ada's shop", "2025-01-01", 1000, tracker_name="Demo board",
                          tracker_project=WEBSHOP)
    _ready(client, ada)
    for tab in (WEBSHOP_TAB, HELP):
        response = _get(client, ada, tab=tab)
        assert (response.status_code, response.json()) == (
            404, {"detail": routes_board.NO_SUCH_TAB}), tab
    hers = _tree(client, ada, tab=f"Ada's shop · {WEBSHOP}")
    assert _rows(hers) == _rows(mine)  # the Demo's items, her own copy

    monkeypatch.setattr(auth, "_config", AuthConfig())  # user 1 again: theirs as before
    assert _tree(client, tab=WEBSHOP_TAB) == mine


def test_the_tree_needs_a_sign_in(client, hosted):
    response = _get(client, tab=HELP)
    assert (response.status_code, response.json()) == (401, {"detail": "Not signed in"})
    assert core_app._tracker_background_starts == {}


def test_with_the_switch_off_there_is_no_tree(monkeypatch):
    monkeypatch.delenv(api.SWITCH, raising=False)
    app = _App()
    main.install_routes(app)

    assert TestClient(app).get("/api/board/tree", params={"tab": HELP}).status_code == 404
