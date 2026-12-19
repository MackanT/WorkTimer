"""The stop dialog's tracker section through the API (spec next-ui-build-1,
ticket 08): GET /api/tracker/options, and POST /api/timers/stop with a work
item and "Store to tracker".

With the Demo tracker (WORKTIMER_DEMO=1, spec B8): user 1's Shop and Solo are
on a Demo tracker, Shop on both its projects (Webshop main, Data Platform),
Solo on Webshop alone; Acme has no tracker. The app as main.py puts it
together, on a throwaway database of the dev Postgres, run inside one
TestClient session so the tracker engine the API starts keeps connecting and
syncing in the background between requests, as it does in the app.

Ticket 14 (spec B18): the options never wait for a connection — they start
it in the background and answer `syncing` meanwhile; a connect that fails
pauses the user's starts for a minute; a stop never starts one.
"""

import asyncio
import contextlib
import logging
import threading
import time

import pandas as pd
import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, CONFIG, token, verifier
from src import api, auth
from src import globals as wt_globals
from src.api import routes_timers
from src.api.requests import RequestIds
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.trackers.demo import DATA_PLATFORM, WEBSHOP, DemoProvider

SYNC_SECONDS = 15
DEMO_ORG = "https://demo.invalid"


class _App(FastAPI):
    """The app as NiceGUI gives it: FastAPI plus on_startup (the heartbeat's)."""

    def on_startup(self, handler):
        self.startup = handler


async def _settle(task: asyncio.Task):
    """A background start ended: waited for briefly, else cancelled."""
    with contextlib.suppress(BaseException):
        await asyncio.wait_for(task, timeout=SYNC_SECONDS)


@pytest.fixture
def client(monkeypatch):
    """The app with the switch and the Demo tracker on; no tracker engine,
    start lock, pause, background start or request id left from another
    test. One TestClient session: the engine's start and first sync run on
    in its event loop."""
    monkeypatch.setenv(api.SWITCH, "1")
    monkeypatch.setenv("WORKTIMER_DEMO", "1")
    monkeypatch.setattr(routes_timers, "REQUESTS", RequestIds())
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
        for task in list(core_app._tracker_background_starts.values()):
            test_client.portal.call(_settle, task)
        for engine in list(core_app._tracker_engines.values()):
            test_client.portal.call(engine.stop_scheduled_updates)


@pytest.fixture
def app_db(pg_schema_db, pg_logins, tmp_path, monkeypatch):
    """A fresh database as the app's DATABASE_URL, single-user; the data
    folder (and its token key) and user 1's settings in tmp_path."""
    from psycopg.conninfo import make_conninfo

    url = make_conninfo(pg_schema_db, user="worktimer_app", password=pg_logins["worktimer_app"])
    monkeypatch.setenv("DATABASE_URL", url)
    monkeypatch.delenv("DATABASE_URL_READONLY", raising=False)
    monkeypatch.setenv("DB_NAME", str(tmp_path / "data" / "worktimer.db"))
    monkeypatch.setenv("WORKTIMER_SETTINGS_DIR", str(tmp_path / "settings"))
    monkeypatch.setattr(core_app, "_config_loaders", {})
    monkeypatch.setattr(auth, "_config", AuthConfig())
    monkeypatch.setattr(auth, "_verifier", None)
    yield pg_schema_db
    for key in [k for k in wt_globals._shared_databases if k[0] == url]:
        wt_globals._shared_databases.pop(key)
    if url in wt_globals._shared_pools:
        wt_globals._shared_pools.pop(url).close()


@pytest.fixture
def solo_on_webshop(monkeypatch):
    """The Demo tracker covers both its projects; Solo's connection covers
    its main one only, as an Azure DevOps customer that links no other."""
    connect = DemoProvider.connect

    def main_only(self):
        connect(self)
        if self.customer_name == "Solo":
            self.projects = self.projects[:1]

    monkeypatch.setattr(DemoProvider, "connect", main_only)


@pytest.fixture
def db(app_db, tmp_path, solo_on_webshop):
    """User 1's shared data layer: Shop (Checkout: story 103; Reports: issue
    202, in Data Platform; Misc: no default item) and Solo (Pages: feature 102)
    on the Demo board, Acme (Build) without a tracker."""
    (tmp_path / "data").mkdir()  # the token key goes there
    layer = wt_globals.QueryEngine(str(tmp_path / "data" / "worktimer.db"),
                                   logging.getLogger("worktimer.tests"), user_key=1).db
    layer.insert_tracker("Demo board", "demo", org_url=DEMO_ORG, pat_token="no token needed")
    for customer in ("Shop", "Solo"):
        layer.insert_customer(customer, "2025-01-01", 1000, tracker_name="Demo board",
                              tracker_project=WEBSHOP)
    layer.insert_project("Shop", "Checkout", git_id=103)
    layer.insert_project("Shop", "Reports", git_id=202)
    layer.insert_project("Shop", "Misc")
    layer.insert_project("Solo", "Pages", git_id=102)
    layer.insert_customer("Acme", "2025-01-01", 1000)
    layer.insert_project("Acme", "Build")
    return layer


def _project(db, customer: str, project: str) -> int:
    df = db.get_data_input_list()
    row = df[(df.customer_name == customer) & (df.project_name == project)]
    return int(row.iloc[0].project_id)


def _start(client, db, customer: str, project: str) -> int:
    """Start the project's timer through the API; its entry key."""
    response = client.post("/api/timers/start",
                           json={"project_id": _project(db, customer, project)})
    assert response.status_code == 201, response.text
    return response.json()["id"]


def _options(client, db, customer: str, project: str, **params) -> dict:
    response = client.get("/api/tracker/options",
                          params={"project_id": _project(db, customer, project), **params})
    assert response.status_code == 200, response.text
    return response.json()


def _synced(client, db, customer: str, project: str, **params) -> dict:
    """The options once the user's tracker has connected and their first
    sync with it has ended: loaded again while they say syncing, as the
    dialog does."""
    deadline = time.monotonic() + SYNC_SECONDS
    while True:
        options = _options(client, db, customer, project, **params)
        if not options["syncing"] or time.monotonic() > deadline:
            return options
        time.sleep(0.05)


def _until(condition, seconds=SYNC_SECONDS):
    deadline = time.monotonic() + seconds
    while not condition():
        assert time.monotonic() < deadline, "timed out waiting"
        time.sleep(0.05)


def _connected():
    """User 1's engine, once the background start has connected it."""
    _until(lambda: core_app.get_tracker_engine(1) is not None)
    return core_app.get_tracker_engine(1)


def _start_ended():
    """The API's background start for user 1 has ended."""
    _until(lambda: core_app._tracker_background_starts[1].done())


@pytest.fixture
def starts(monkeypatch):
    """The API's starts of user 1's engine, counted."""
    counted = []
    start = core_app._start_new_engine

    async def counting(user_key, query_engine):
        counted.append(user_key)
        return await start(user_key, query_engine)

    monkeypatch.setattr(core_app, "_start_new_engine", counting)
    return counted


@pytest.fixture
def slow_connect(monkeypatch):
    """The Demo tracker connects only once `.set()`: until then a start
    hangs in its connect, as on a tracker that does not answer."""
    release = threading.Event()
    connect = DemoProvider.connect

    def waiting(self):
        release.wait(SYNC_SECONDS)
        connect(self)

    monkeypatch.setattr(DemoProvider, "connect", waiting)
    yield release
    release.set()


def _ids(options: dict) -> list:
    return [item["id"] for item in options["items"]]


def _work_item(db, key: int):
    """The entry's work item and whether it ended."""
    row = db.fetch_query("select bk_work_item, ended_at is not null as ended "
                         "from time_entries where key_time_entry = %s", (key,)).iloc[0]
    return (None if pd.isna(row.bk_work_item) else int(row.bk_work_item)), bool(row.ended)


def _comments(item: int) -> list:
    """The comments on Shop's Demo item, newest first."""
    manager = core_app.get_tracker_engine(1).manager
    ok, comments = manager.get_comments("Shop", item)
    assert ok
    return [c["text"] for c in comments]


# ── GET /api/tracker/options ────────────────────────────────────────────────


@pytest.mark.postgres
def test_a_two_project_customer_lists_the_default_items_project_first(client, db):
    options = _synced(client, db, "Shop", "Reports")

    assert options["available"] is True and options["syncing"] is False
    assert (options["projects"], options["project"]) == ([WEBSHOP, DATA_PLATFORM],
                                                         DATA_PLATFORM)
    # Issue 202 and its open task first, then Data Platform's open items newest first.
    assert _ids(options) == [202, 204, 210, 209, 208, 207, 205, 201]
    assert [i["recommended"] for i in options["items"]] == [True, True] + [False] * 6
    assert options["items"][0]["label"] == "Issue: 202 - Load the daily orders into the warehouse"
    assert (options["selected_id"], options["default_id"]) == (202, 202)


@pytest.mark.postgres
def test_another_tracker_project_lists_its_own_items(client, db):
    _synced(client, db, "Shop", "Reports")

    options = _options(client, db, "Shop", "Reports", tracker_project=WEBSHOP)

    assert options["project"] == WEBSHOP
    assert _ids(options) == [113, 112, 111, 109, 108, 106, 105, 104, 103, 102, 101]
    assert not any(i["recommended"] for i in options["items"])
    assert (options["selected_id"], options["default_id"]) == (None, 202)


@pytest.mark.postgres
def test_recommended_first_the_default_item_and_its_subtree(client, db):
    options = _synced(client, db, "Shop", "Checkout")

    assert options["project"] == WEBSHOP and options["selected_id"] == 103
    assert _ids(options)[:4] == [103, 105, 104, 113]
    assert [i["recommended"] for i in options["items"][:4]] == [True, True, True, False]


@pytest.mark.postgres
def test_a_project_without_a_default_item_recommends_nothing(client, db):
    options = _synced(client, db, "Shop", "Misc")

    assert options["project"] == WEBSHOP and _ids(options)[0] == 113
    assert (options["selected_id"], options["default_id"]) == (None, None)
    assert not any(i["recommended"] for i in options["items"])


@pytest.mark.postgres
def test_a_one_project_customer_gets_no_project_choice(client, db):
    options = _synced(client, db, "Solo", "Pages")

    assert options["available"] is True
    assert (options["projects"], options["project"]) == ([WEBSHOP], None)
    # Feature 102 and its open stories and tasks first.
    assert _ids(options)[:5] == [102, 106, 103, 105, 104]
    assert sum(i["recommended"] for i in options["items"]) == 5
    assert options["selected_id"] == 102


@pytest.mark.postgres
def test_a_customer_without_a_tracker_has_none_and_starts_no_engine(client, db):
    response = client.get("/api/tracker/options",
                          params={"project_id": _project(db, "Acme", "Build")})

    assert response.status_code == 200
    assert response.json() == {"available": False, "syncing": False, "projects": [],
                               "project": None, "items": [], "selected_id": None,
                               "default_id": None}
    assert core_app.get_tracker_engine(1) is None
    assert core_app._tracker_background_starts == {}  # none starting either


@pytest.mark.postgres
def test_the_list_holds_what_is_cached_while_the_first_sync_runs(client, db, monkeypatch):
    release = threading.Event()
    fetch = DemoProvider.fetch_work_items

    def slow(self, *args, **kwargs):
        release.wait(SYNC_SECONDS)
        return fetch(self, *args, **kwargs)

    monkeypatch.setattr(DemoProvider, "fetch_work_items", slow)
    try:
        _options(client, db, "Shop", "Checkout")  # starts the engine
        engine = _connected()
        first = _options(client, db, "Shop", "Checkout")

        assert engine.syncing  # the first sync waits for its fetch
        assert first["available"] is True and first["syncing"] is True
        assert first["projects"] == [WEBSHOP, DATA_PLATFORM]  # connected: its projects
        assert first["items"] == [] and first["selected_id"] is None  # nothing cached yet
        assert first["default_id"] == 103
    finally:
        release.set()
    assert _ids(_synced(client, db, "Shop", "Checkout"))[0] == 103


@pytest.mark.postgres
def test_the_engine_the_api_starts_is_the_one_appcore_adopts(client, db):
    _synced(client, db, "Shop", "Checkout")
    engine = core_app.get_tracker_engine(1)
    assert engine is not None and engine.has_customer_connection("Shop")

    _options(client, db, "Solo", "Pages")  # no second engine
    assert core_app.get_tracker_engine(1) is engine

    core = core_app.AppCore.__new__(core_app.AppCore)  # a tab of user 1's, no NiceGUI client
    core.user_key, core.tracker_engine, core._tracker_initialized = 1, None, False
    assert core._adopt_tracker_engine()
    assert core.tracker_engine is engine and core._tracker_initialized


# ── Never waiting for a connection (spec B18) ───────────────────────────────

PAUSED = {"available": False, "syncing": False, "projects": [], "project": None, "items": [],
          "selected_id": None, "default_id": 103}


def _pause_over():
    """User 1's pause, as if its minute were up."""
    ended, outcome = core_app._tracker_not_connected[1]
    core_app._tracker_not_connected[1] = (ended - core_app.TRACKER_RETRY_PAUSE - 1, outcome)


@pytest.mark.postgres
def test_the_options_answer_at_once_while_the_tracker_connects(client, db, starts,
                                                               slow_connect):
    began = time.monotonic()
    first = _options(client, db, "Shop", "Checkout")

    assert time.monotonic() - began < SYNC_SECONDS / 3  # it did not wait for the connect
    assert first == {"available": True, "syncing": True, "projects": [], "project": None,
                     "items": [], "selected_id": None, "default_id": 103}
    assert core_app.get_tracker_engine(1) is None  # still connecting
    again = _options(client, db, "Shop", "Checkout")  # the dialog's reload, 5 s on
    assert again == first and starts == [1]  # one start per user

    slow_connect.set()
    options = _synced(client, db, "Shop", "Checkout")

    assert options["available"] is True and options["syncing"] is False
    assert _ids(options)[0] == 103 and options["selected_id"] == 103
    assert starts == [1]


@pytest.mark.postgres
def test_a_connect_that_times_out_pauses_the_options_for_a_minute(client, db, starts,
                                                                  monkeypatch, slow_connect):
    monkeypatch.setattr(core_app, "TRACKER_CONNECT_TIMEOUT", 0.2)
    assert _options(client, db, "Shop", "Checkout")["syncing"] is True
    _start_ended()

    assert _options(client, db, "Shop", "Checkout") == PAUSED
    assert _options(client, db, "Solo", "Pages")["available"] is False  # every customer's
    assert starts == [1] and core_app.tracker_paused(1)

    # The minute is up: the dialog's next open connects again.
    slow_connect.set()
    monkeypatch.setattr(core_app, "TRACKER_CONNECT_TIMEOUT", 30.0)
    _pause_over()

    assert _options(client, db, "Shop", "Checkout")["syncing"] is True
    assert _ids(_synced(client, db, "Shop", "Checkout"))[0] == 103
    assert starts == [1, 1]


@pytest.mark.postgres
def test_a_tracker_that_refuses_every_connection_is_not_asked_on_every_reload(
        client, db, starts, monkeypatch):
    """No customer connects (a token the tracker refuses): the start finds
    no customer, and the reloads that follow answer unavailable for a
    minute instead of starting it again."""

    def refused(self):
        raise ConnectionError("401 Unauthorized")

    monkeypatch.setattr(DemoProvider, "connect", refused)
    assert _options(client, db, "Shop", "Checkout")["syncing"] is True
    _start_ended()

    assert _options(client, db, "Shop", "Checkout") == PAUSED
    assert _options(client, db, "Shop", "Checkout") == PAUSED and starts == [1]


@pytest.mark.postgres
def test_a_reinit_lets_the_options_connect_again_at_once(client, db, starts, monkeypatch,
                                                         slow_connect):
    """A customer added (force_tracker_reinit) ends the pause."""
    monkeypatch.setattr(core_app, "TRACKER_CONNECT_TIMEOUT", 0.2)
    _options(client, db, "Shop", "Checkout")
    _start_ended()
    assert _options(client, db, "Shop", "Checkout") == PAUSED
    slow_connect.set()
    monkeypatch.setattr(core_app, "TRACKER_CONNECT_TIMEOUT", 30.0)

    tab = core_app.AppCore.__new__(core_app.AppCore)  # a tab of user 1's, no NiceGUI client
    tab.user_key, tab.tracker_engine, tab.logger = 1, None, logging.getLogger("t")

    async def no_start():  # the tab's own start aside: the API's is tested
        pass

    tab.initialize_trackers = no_start
    client.portal.call(tab.force_tracker_reinit)

    assert _options(client, db, "Shop", "Checkout")["syncing"] is True
    assert _ids(_synced(client, db, "Shop", "Checkout"))[0] == 103
    assert starts == [1, 1]


@pytest.mark.postgres
def test_an_unknown_project_is_a_json_404(client, db):
    response = client.get("/api/tracker/options", params={"project_id": 999_999})

    assert (response.status_code, response.json()) == (404, {"detail": "No such project"})


@pytest.mark.postgres
def test_another_users_project_is_unknown(client, db, monkeypatch):
    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())

    response = client.get("/api/tracker/options", headers={ACCESS_HEADER: token(sub=ADA)},
                          params={"project_id": _project(db, "Shop", "Checkout")})

    assert (response.status_code, response.json()) == (404, {"detail": "No such project"})
    assert core_app.get_tracker_engine(1) is None
    assert core_app._tracker_background_starts == {}


def test_the_options_need_a_sign_in(client, monkeypatch):
    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())

    response = client.get("/api/tracker/options", params={"project_id": 1})

    assert (response.status_code, response.json()) == (401, {"detail": "Not signed in"})


# ── POST /api/timers/stop with a work item ──────────────────────────────────


@pytest.mark.postgres
def test_a_stop_that_stores_the_comment_on_the_work_item(client, db):
    key = _start(client, db, "Shop", "Checkout")
    _synced(client, db, "Shop", "Checkout")
    body = {"project_id": _project(db, "Shop", "Checkout"), "comment": "Built the summary",
            "work_item_id": 103, "store_to_tracker": True, "request_id": "stop-1"}

    response = client.post("/api/timers/stop", json=body)

    assert response.status_code == 200
    assert response.json()["tracker"] == {"stored": True,
                                          "message": "Comment added successfully."}
    assert _work_item(db, key) == (103, True)
    assert _comments(103) == ["Built the summary"]

    again = client.post("/api/timers/stop", json=body)  # the same request id: once only
    assert again.json() == response.json()
    assert _comments(103) == ["Built the summary"]


@pytest.mark.postgres
def test_a_stop_for_a_work_item_without_storing_posts_nothing(client, db):
    key = _start(client, db, "Shop", "Checkout")
    _synced(client, db, "Shop", "Checkout")

    response = client.post("/api/timers/stop", json={
        "project_id": _project(db, "Shop", "Checkout"), "comment": "Not for the tracker",
        "work_item_id": 104, "store_to_tracker": False})

    assert response.status_code == 200 and "tracker" not in response.json()
    assert _work_item(db, key) == (104, True)
    assert _comments(104) == []


@pytest.mark.postgres
def test_storing_without_a_work_item_stores_nothing(client, db):
    key = _start(client, db, "Shop", "Checkout")

    response = client.post("/api/timers/stop", json={
        "project_id": _project(db, "Shop", "Checkout"), "comment": "x",
        "store_to_tracker": True})

    assert response.status_code == 200 and "tracker" not in response.json()
    assert _work_item(db, key) == (None, True)


@pytest.mark.postgres
def test_a_tracker_that_refuses_keeps_the_entry(client, db):
    key = _start(client, db, "Shop", "Checkout")
    _synced(client, db, "Shop", "Checkout")

    response = client.post("/api/timers/stop", json={
        "project_id": _project(db, "Shop", "Checkout"), "comment": "Lost",
        "work_item_id": 999, "store_to_tracker": True})

    assert response.status_code == 200
    assert response.json()["tracker"] == {"stored": False,
                                          "message": "Work item with ID 999 does not exist."}
    assert _work_item(db, key) == (999, True)


@pytest.mark.postgres
def test_a_tracker_that_fails_keeps_the_entry(client, db, monkeypatch):
    key = _start(client, db, "Shop", "Checkout")
    _synced(client, db, "Shop", "Checkout")

    def down(*args, **kwargs):
        raise ConnectionError("tracker unreachable")

    monkeypatch.setattr(core_app.get_tracker_engine(1).manager, "save_comment", down)

    response = client.post("/api/timers/stop", json={
        "project_id": _project(db, "Shop", "Checkout"), "comment": "Done",
        "work_item_id": 103, "store_to_tracker": True})

    assert response.status_code == 200
    assert response.json()["tracker"] == {
        "stored": False, "message": "Could not store to the tracker: tracker unreachable"}
    assert _work_item(db, key) == (103, True)


@pytest.mark.postgres
def test_storing_for_a_customer_without_a_tracker_says_so_and_keeps_the_entry(client, db):
    key = _start(client, db, "Acme", "Build")
    _synced(client, db, "Shop", "Checkout")  # the user's tracker is connected

    response = client.post("/api/timers/stop", json={
        "project_id": _project(db, "Acme", "Build"), "comment": "Done",
        "work_item_id": 42, "store_to_tracker": True})

    assert response.status_code == 200
    assert response.json()["tracker"] == {"stored": False,
                                          "message": "No tracker connection for Acme"}
    assert _work_item(db, key) == (42, True)


@pytest.mark.postgres
def test_storing_before_the_tracker_connected_starts_nothing_and_keeps_the_entry(
        client, db, starts):
    """Spec B18: a stop never waits for a connection, nor starts one."""
    key = _start(client, db, "Shop", "Checkout")

    response = client.post("/api/timers/stop", json={
        "project_id": _project(db, "Shop", "Checkout"), "comment": "Done",
        "work_item_id": 103, "store_to_tracker": True})

    assert response.status_code == 200
    assert response.json()["tracker"] == {"stored": False,
                                          "message": "Tracker not connected yet"}
    assert _work_item(db, key) == (103, True)
    assert core_app.get_tracker_engine(1) is None
    assert core_app._tracker_background_starts == {} and starts == []


@pytest.mark.postgres
def test_storing_while_the_tracker_connects_does_not_wait_for_it(client, db, slow_connect):
    key = _start(client, db, "Shop", "Checkout")
    assert _options(client, db, "Shop", "Checkout")["syncing"]  # the dialog opened: connecting

    response = client.post("/api/timers/stop", json={
        "project_id": _project(db, "Shop", "Checkout"), "comment": "Done",
        "work_item_id": 103, "store_to_tracker": True})

    assert response.status_code == 200
    assert response.json()["tracker"] == {"stored": False,
                                          "message": "Tracker not connected yet"}
    assert _work_item(db, key) == (103, True)
    assert core_app.get_tracker_engine(1) is None  # it still connects
    assert not core_app._tracker_background_starts[1].done()


@pytest.mark.postgres
def test_a_work_item_must_be_a_positive_id(client, db):
    key = _start(client, db, "Shop", "Checkout")

    response = client.post("/api/timers/stop", json={
        "project_id": _project(db, "Shop", "Checkout"), "work_item_id": 0})

    assert response.status_code == 422
    assert _work_item(db, key) == (None, False)
