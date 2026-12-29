"""Settings → Trackers' sync card through the API (spec next-ui-build-5 D7,
ticket 03): GET and POST /api/tracker/sync, and Try again, POST
/api/tracker/connect (spec next-ui-build-7 D17's Q35, ticket 32).

The status's state is none without a customer on a tracker, connecting
while the user's engine starts (the GET starts it in the background, as the
stop dialog's options do), not_connected within the pause after a start
that did not connect (spec next-ui-build-7 D17's Q31: nothing starts then,
and the first call after it connects again), else ready. Try again ends
that pause and starts the trackers at once, answering connecting; in any
other state it restarts nothing. `running`
follows the engine's sync_running: the first sync, a scheduled one and Sync
now alike. A Sync now or Full sync answers 202 at once and runs in the
background; 409 while a sync runs or the trackers are not ready, and a
cross-site start is refused. How it ended is the user's last_result: done,
"did not finish" for one without a status, or the error's text, with the id
the start's answer gave it (result_id), one above the user's last. The engine
keeps its stamps on the server's clock; they are answered in the user's
zone. Each user sees their own engine only.

With the Demo tracker (WORKTIMER_DEMO=1): user 1's Shop is on a Demo board,
Acme has no tracker. The app as main.py puts it together, on a throwaway
database of the dev Postgres, inside one TestClient session so the engine
the API starts keeps connecting and syncing in the background between
requests. The first tests use a TrackerEngine on fakes, no database.
"""

import asyncio
import contextlib
import logging
import os
import threading
import time
from datetime import datetime, timezone

import psycopg
import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, CONFIG, token, verifier
from src import api, auth, clock
from src import globals as wt_globals
from src.api import routes_tracker
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.globals import TrackerEngine
from src.trackers.demo import WEBSHOP, DemoProvider

SYNC_SECONDS = 15
DEMO_ORG = "https://demo.invalid"
NOTHING = {"state": "none", "running": False, "last_sync": None, "last_full_sync": None,
           "last_result": None}


def _quiet(name="test.tracker_sync") -> logging.Logger:
    log = logging.getLogger(name)
    log.handlers, log.propagate = [logging.NullHandler()], False
    return log


# ── TrackerEngine.sync_running, on fakes ────────────────────────────────────


class _Manager:
    """A connected customer whose fetch waits for `gate` (a semaphore: one
    release lets one fetch through), then answers `answer` or raises it."""

    def __init__(self, answer):
        self.clients = {"Shop": object()}
        self.gate = threading.Semaphore(0)
        self.answer = answer

    def get_epics_feature_df(self, max_ids=None, changed_dates=None):
        assert self.gate.acquire(timeout=SYNC_SECONDS)
        if isinstance(self.answer, Exception):
            raise self.answer
        return self.answer


async def _until_async(condition):
    deadline = time.monotonic() + SYNC_SECONDS
    while not condition():
        assert time.monotonic() < deadline, "timed out waiting"
        await asyncio.sleep(0.01)


def test_sync_running_covers_each_sync_and_one_waiting_for_its_turn():
    async def run():
        engine = TrackerEngine(query_engine=None, log_engine=_quiet())
        engine.manager = _Manager((False, "the tracker said no", set()))
        assert engine.sync_running is False

        # Two at once (the hourly sync and Sync now): the second waits for the first.
        first = asyncio.create_task(engine.refresh_tracker_data(incremental=False))
        second = asyncio.create_task(engine.refresh_tracker_data(incremental=False))
        await asyncio.sleep(0.05)
        assert engine.sync_running is True
        engine.manager.gate.release()
        await first
        assert not second.done() and engine.sync_running is True  # its turn now
        engine.manager.gate.release()
        await second
        assert engine.sync_running is False

        # One that raises ends too.
        engine.manager.answer = RuntimeError("the tracker went away")
        failing = asyncio.create_task(engine.refresh_tracker_data(incremental=False))
        await _until_async(lambda: engine.sync_running)
        engine.manager.gate.release()
        with pytest.raises(RuntimeError):
            await failing
        assert engine.sync_running is False

        # The first sync after connecting counts from the moment the engine is adopted.
        engine.syncing = True
        assert engine.sync_running is True

    asyncio.run(run())


def test_without_a_connection_nothing_runs():
    async def run():
        engine = TrackerEngine(query_engine=None, log_engine=_quiet())
        assert await engine.refresh_tracker_data() is None
        assert engine.sync_running is False

    asyncio.run(run())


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


def _on_the_demo_board(layer, customer: str) -> None:
    layer.insert_tracker("Demo board", "demo", org_url=DEMO_ORG, pat_token="no token needed")
    layer.insert_customer(customer, "2025-01-01", 1000, tracker_name="Demo board",
                          tracker_project=WEBSHOP)
    layer.insert_project(customer, "Checkout", git_id=103)


@pytest.fixture
def no_tracker(app_db, tmp_path):
    """User 1 with Acme (Build) alone, on no tracker."""
    layer = _data_layer(1, tmp_path)
    layer.insert_customer("Acme", "2025-01-01", 1000)
    layer.insert_project("Acme", "Build")
    return layer


@pytest.fixture
def db(no_tracker):
    """User 1 with Shop (Checkout: story 103) on the Demo board, and Acme."""
    _on_the_demo_board(no_tracker, "Shop")
    return no_tracker


@pytest.fixture
def hosted(monkeypatch):
    """Sign-in through Cloudflare Access, its keys local."""
    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())


@pytest.fixture
def starts(monkeypatch):
    """The API's starts of users' engines, by user key."""
    counted = []
    start = core_app._start_new_engine

    async def counting(user_key, query_engine):
        counted.append(user_key)
        return await start(user_key, query_engine)

    monkeypatch.setattr(core_app, "_start_new_engine", counting)
    return counted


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
def no_connect(monkeypatch):
    """Starting the user's trackers does not connect: connecting them
    raises, as a start that fails does (NOT_CONNECTED), until `.clear()`."""
    failing = threading.Event()
    failing.set()
    setup = TrackerEngine.setup_manager

    async def failing_setup(self):
        if failing.is_set():
            raise ConnectionError("The tracker does not answer")
        await setup(self)

    monkeypatch.setattr(TrackerEngine, "setup_manager", failing_setup)
    yield failing
    failing.clear()


@pytest.fixture
def rejected_token(monkeypatch):
    """The Demo tracker refuses the token at once, as an expired one is
    refused: TrackerManager catches it, so the start ends NO_CUSTOMERS
    (spec next-ui-build-7 D17's Q35), until `.clear()`."""
    refusing = threading.Event()
    refusing.set()
    connect = DemoProvider.connect

    def refused(self):
        if refusing.is_set():
            raise ConnectionError("401 Unauthorized: the token has expired")
        connect(self)

    monkeypatch.setattr(DemoProvider, "connect", refused)
    yield refusing
    refusing.clear()


@pytest.fixture
def fetches(monkeypatch):
    """The Demo tracker's fetches pass while the event is set (it is at
    first): `.clear()` holds the next ones in their worker thread, `.set()`
    lets them through."""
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


def _status(client, headers=None) -> dict:
    response = client.get("/api/tracker/sync", headers=headers)
    assert response.status_code == 200, response.text
    return response.json()


def _start(client, full=False, headers=None):
    return client.post("/api/tracker/sync", json={"full": full}, headers=headers)


def _try_again(client, headers=None):
    return client.post("/api/tracker/connect", headers=headers)


def _settled(client, headers=None) -> dict:
    """The status once nothing connects or syncs any more: polled every
    50 ms, as the page polls it while it runs."""
    answers = []

    def settled():
        answers.append(_status(client, headers))
        return answers[-1]["state"] != "connecting" and not answers[-1]["running"]

    _until(settled)
    return answers[-1]


def _pause_over(user_key: int = 1) -> None:
    """The user's pause after a start that did not connect, as if its minute
    were up."""
    ended, outcome = core_app._tracker_not_connected[user_key]
    core_app._tracker_not_connected[user_key] = (
        ended - core_app.TRACKER_RETRY_PAUSE - 1, outcome)


def _ready(client) -> tuple[dict, TrackerEngine]:
    """User 1's status and engine, once it is connected and its first sync
    has ended."""
    status = _settled(client)
    assert status["state"] == "ready"
    return status, core_app.get_tracker_engine(1)


# ── The state ───────────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_without_a_customer_on_a_tracker_the_state_is_none_and_nothing_starts(
        client, no_tracker, starts):
    assert _status(client) == NOTHING
    response = _start(client)

    assert (response.status_code, response.json()) == (
        409, {"detail": "Your trackers are still connecting"})
    assert core_app.get_tracker_engine(1) is None
    assert core_app._tracker_background_starts == {} and starts == []
    assert routes_tracker.SYNCS.tasks == {}

    # None even within the pause after a start that did not connect: the
    # user has no tracker to connect.
    for outcome in (core_app.NOT_CONNECTED, core_app.NO_CUSTOMERS):
        core_app._tracker_not_connected[1] = (time.monotonic(), outcome)
        assert core_app.tracker_paused(1, core_app.API_PAUSE) > 0
        assert _status(client) == NOTHING
    assert starts == []


@pytest.mark.postgres
def test_connecting_starts_the_engine_in_the_background_and_answers_at_once(
        client, db, starts, slow_connect):
    began = time.monotonic()
    first = _status(client)

    assert time.monotonic() - began < SYNC_SECONDS / 3  # it did not wait for the connect
    assert first == {**NOTHING, "state": "connecting"}
    assert core_app.get_tracker_engine(1) is None and 1 in core_app._tracker_background_starts
    assert _status(client) == first and starts == [1]  # the page's next poll: one start
    response = _start(client)
    assert (response.status_code, response.json()) == (
        409, {"detail": "Your trackers are still connecting"})
    assert starts == [1]

    slow_connect.set()
    status, engine = _ready(client)

    assert engine is not None and engine.has_customer_connection("Shop")
    assert status["running"] is False and status["last_result"] is None
    # Nothing was cached: the first sync ran in full.
    assert status["last_sync"] is None and status["last_full_sync"] is not None
    assert starts == [1]


@pytest.mark.postgres
def test_the_pause_after_a_connect_that_timed_out_is_not_connected_and_starts_nothing(
        client, db, starts, monkeypatch, slow_connect):
    monkeypatch.setattr(core_app, "TRACKER_CONNECT_TIMEOUT", 0.2)
    assert _status(client)["state"] == "connecting"
    _until(lambda: core_app._tracker_background_starts[1].done())

    assert core_app.tracker_paused(1)
    assert _status(client) == {**NOTHING, "state": "not_connected"}
    response = _start(client)
    assert (response.status_code, response.json()) == (
        409, {"detail": "Could not connect to your trackers. "
                        "Check their tokens under Settings › Trackers."})
    assert response.json()["detail"] == routes_tracker.COULD_NOT_CONNECT
    assert starts == [1]  # none within the pause


@pytest.mark.postgres
def test_after_a_start_that_failed_not_connected_until_the_pause_is_over_then_connecting(
        client, db, starts, no_connect):
    assert _status(client)["state"] == "connecting"  # the start, in the background
    _until(lambda: core_app._tracker_background_starts[1].done())

    assert 0 < core_app.tracker_paused(1) <= core_app.TRACKER_RETRY_PAUSE
    assert core_app.get_tracker_engine(1) is None
    for _ in range(3):  # the page's polls within the pause: each answers at once
        assert _status(client) == {**NOTHING, "state": "not_connected"}
    assert starts == [1]  # nothing started within the pause

    # The minute is up: the next call starts a connect again, which connects.
    no_connect.clear()
    _pause_over()
    assert _status(client) == {**NOTHING, "state": "connecting"}
    assert starts == [1, 1]
    status, engine = _ready(client)
    assert engine is not None and engine.has_customer_connection("Shop")
    assert starts == [1, 1]


@pytest.mark.postgres
def test_a_rejected_token_is_not_connected_too_and_tried_again_after_the_pause(
        client, db, starts, rejected_token):
    assert _status(client)["state"] == "connecting"
    _until(lambda: core_app._tracker_background_starts[1].done())

    # Every tracker refused: the start ended NO_CUSTOMERS, not NOT_CONNECTED.
    assert core_app._tracker_not_connected[1][1] == core_app.NO_CUSTOMERS
    assert core_app.get_tracker_engine(1) is None
    assert _status(client) == {**NOTHING, "state": "not_connected"}
    response = _start(client)
    assert (response.status_code, response.json()) == (
        409, {"detail": routes_tracker.COULD_NOT_CONNECT})
    assert starts == [1]  # nothing started within the pause

    # After the pause the next call tries again: connecting for a moment,
    # then, refused again, not_connected again.
    _pause_over()
    assert _status(client) == {**NOTHING, "state": "connecting"}
    _until(lambda: core_app._tracker_background_starts[1].done())
    assert _status(client) == {**NOTHING, "state": "not_connected"}
    assert starts == [1, 1]

    # A new token: once the pause is over the next try connects.
    rejected_token.clear()
    _pause_over()
    status, engine = _ready(client)
    assert engine is not None and engine.has_customer_connection("Shop")
    assert starts == [1, 1, 1]


# ── Try again (POST /api/tracker/connect) ───────────────────────────────────


def _not_connected(client) -> None:
    """User 1's first start, made by the status, has ended without a
    connection: they are within the pause after it."""
    assert _status(client)["state"] == "connecting"
    _until(lambda: core_app._tracker_background_starts[1].done())
    assert _status(client) == {**NOTHING, "state": "not_connected"}


@pytest.mark.postgres
@pytest.mark.parametrize("refusal, outcome", [("no_connect", core_app.NOT_CONNECTED),
                                              ("rejected_token", core_app.NO_CUSTOMERS)])
def test_try_again_within_the_pause_starts_the_trackers_at_once(
        client, db, starts, slow_connect, request, refusal, outcome):
    # Set up after slow_connect, so the connect that works waits for it.
    failing = request.getfixturevalue(refusal)
    _not_connected(client)
    assert core_app._tracker_not_connected[1][1] == outcome
    assert starts == [1]

    failing.clear()  # the token replaced, or the tracker answering again
    response = _try_again(client)

    # Well within the minute: the pause is over, and a start runs.
    assert (response.status_code, response.json()) == (200, {**NOTHING, "state": "connecting"})
    assert core_app.tracker_paused(1, core_app.API_PAUSE) == 0
    _until(lambda: starts == [1, 1])
    assert _status(client) == {**NOTHING, "state": "connecting"}
    slow_connect.set()
    status, engine = _ready(client)
    assert engine is not None and engine.has_customer_connection("Shop")
    assert starts == [1, 1]


@pytest.mark.postgres
def test_try_again_while_still_refused_is_not_connected_again(client, db, starts,
                                                              rejected_token):
    _not_connected(client)

    assert _try_again(client).status_code == 200
    _until(lambda: starts == [1, 1])  # tried at once
    _until(lambda: core_app._tracker_background_starts[1].done())

    # Refused again: the message again, and a new pause.
    assert _status(client) == {**NOTHING, "state": "not_connected"}
    assert core_app.tracker_paused(1, core_app.API_PAUSE) > 0
    assert starts == [1, 1]


@pytest.mark.postgres
def test_try_again_when_ready_restarts_nothing(client, db, starts):
    before, engine = _ready(client)

    response = _try_again(client)

    assert (response.status_code, response.json()) == (200, before)
    assert core_app.get_tracker_engine(1) is engine and engine.manager is not None
    assert core_app._tracker_resets.get(1, 0) == 0  # never reset
    assert starts == [1]


@pytest.mark.postgres
def test_try_again_while_connecting_replaces_nothing(client, db, starts, slow_connect):
    assert _status(client)["state"] == "connecting"
    connecting = core_app._tracker_background_starts[1]

    response = _try_again(client)

    assert (response.status_code, response.json()) == (200, {**NOTHING, "state": "connecting"})
    assert core_app._tracker_background_starts[1] is connecting and not connecting.done()
    assert core_app._tracker_resets.get(1, 0) == 0
    slow_connect.set()
    _ready(client)
    assert starts == [1]


@pytest.mark.postgres
def test_try_again_without_a_customer_on_a_tracker_starts_nothing(client, no_tracker, starts):
    core_app._tracker_not_connected[1] = (time.monotonic(), core_app.NO_CUSTOMERS)

    response = _try_again(client)

    assert (response.status_code, response.json()) == (200, NOTHING)
    assert core_app._tracker_background_starts == {} and starts == []
    assert core_app.tracker_paused(1, core_app.API_PAUSE) > 0  # nothing to try


@pytest.mark.postgres
def test_a_cross_site_try_again_is_refused(client, db, starts, no_connect):
    _not_connected(client)
    no_connect.clear()

    responses = (_try_again(client, headers={"Sec-Fetch-Site": "cross-site"}),
                 _try_again(client, headers={"Origin": "https://evil.example"}))

    assert [r.status_code for r in responses] == [403, 403]
    assert all(r.json() == {"error": "cross-site request refused"} for r in responses)
    assert core_app.tracker_paused(1, core_app.API_PAUSE) > 0 and starts == [1]
    assert _status(client)["state"] == "not_connected"


@pytest.mark.postgres
def test_another_users_try_again_leaves_the_pause_alone(client, db, starts, no_connect,
                                                        monkeypatch):
    _not_connected(client)
    no_connect.clear()

    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())
    response = _try_again(client, {ACCESS_HEADER: token(sub=ADA)})

    assert (response.status_code, response.json()) == (200, NOTHING)  # no tracker of hers
    assert core_app.tracker_paused(1, core_app.API_PAUSE) > 0 and starts == [1]
    monkeypatch.setattr(auth, "_config", AuthConfig())  # user 1 again
    assert _status(client)["state"] == "not_connected"


# ── running, and the 409s ───────────────────────────────────────────────────


@pytest.mark.postgres
def test_running_during_the_first_sync(client, db, fetches):
    fetches.clear()
    _status(client)  # starts the engine
    _until(lambda: core_app.get_tracker_engine(1) is not None)

    status = _status(client)
    assert (status["state"], status["running"]) == ("ready", True)
    response = _start(client)
    assert (response.status_code, response.json()) == (409, {"detail": "A sync is already running"})

    fetches.set()
    status = _settled(client)
    assert status["running"] is False and status["last_full_sync"] is not None
    assert status["last_result"] is None  # not the user's Sync now


@pytest.mark.postgres
def test_running_during_a_scheduled_sync(client, db, fetches):
    _, engine = _ready(client)
    fetches.clear()
    # What the hourly task runs.
    hourly = client.portal.start_task_soon(engine.refresh_tracker_data, True)
    _until(lambda: engine.sync_running)

    assert _status(client)["running"] is True
    response = _start(client, full=True)
    assert (response.status_code, response.json()) == (409, {"detail": "A sync is already running"})

    fetches.set()
    hourly.result(timeout=SYNC_SECONDS)
    status = _status(client)
    assert status["running"] is False and status["last_sync"] is not None
    assert status["last_result"] is None


@pytest.mark.postgres
def test_sync_now_answers_202_at_once_and_runs_in_the_background(client, db, fetches):
    before, engine = _ready(client)
    fetches.clear()

    began = time.monotonic()
    response = _start(client)

    assert time.monotonic() - began < SYNC_SECONDS / 3  # it did not wait for the sync
    assert response.status_code == 202, response.text
    assert response.json() == {**before, "running": True, "result_id": 1}
    assert _status(client)["running"] is True  # the event loop answers meanwhile
    again = _start(client)
    assert (again.status_code, again.json()) == (409, {"detail": "A sync is already running"})

    fetches.set()
    status = _settled(client)

    assert status["last_sync"] is not None  # incremental: the cache had items
    assert status["last_full_sync"] == before["last_full_sync"]
    result = status["last_result"]
    assert {k: result[k] for k in ("id", "full", "ok", "message")} == {
        "id": 1, "full": False, "ok": True, "message": "Sync done"}
    assert datetime.fromisoformat(result["finished_at"]) >= datetime.fromisoformat(
        status["last_sync"])


@pytest.mark.postgres
def test_a_full_sync_fetches_everything_again(client, db):
    _, engine = _ready(client)
    stamp = engine.last_full_sync

    assert _start(client, full=True).status_code == 202
    status = _settled(client)

    assert engine.last_full_sync is not stamp and status["last_sync"] is None
    assert {k: status["last_result"][k] for k in ("full", "ok", "message")} == {
        "full": True, "ok": True, "message": "Full sync done"}


# ── last_result ─────────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_two_syncs_in_a_row_get_rising_ids_also_within_one_second(client, db, monkeypatch):
    _ready(client)
    # Both end in the same second (ticket 17): finished_at cannot tell them apart.
    monkeypatch.setattr(clock, "now_utc", lambda: INSTANT)

    first = _start(client)
    assert first.status_code == 202 and first.json()["result_id"] == 1
    synced = _settled(client)["last_result"]
    second = _start(client, full=True)
    assert second.status_code == 202 and second.json()["result_id"] == 2
    # The answer holds the result before it, which is not this sync's.
    assert second.json()["last_result"] == synced
    full = _settled(client)["last_result"]

    assert (synced["id"], synced["full"], synced["message"]) == (1, False, "Sync done")
    assert (full["id"], full["full"], full["message"]) == (2, True, "Full sync done")
    assert full["finished_at"] == synced["finished_at"]
    # A failed sync gets the next one too.
    monkeypatch.setattr(core_app.get_tracker_engine(1), "manager", None)
    assert _start(client).json()["result_id"] == 3
    assert {k: _settled(client)["last_result"][k] for k in ("id", "ok")} == {"id": 3, "ok": False}


@pytest.mark.postgres
@pytest.mark.parametrize("how", ["no connection", "the fetch has no status"])
def test_a_sync_that_ends_without_a_status_did_not_finish(client, db, monkeypatch, how):
    before, engine = _ready(client)
    if how == "no connection":
        monkeypatch.setattr(engine, "manager", None)
    else:
        monkeypatch.setattr(engine.manager, "get_epics_feature_df",
                            lambda **kwargs: (False, "the tracker said no", set()))

    assert _start(client).status_code == 202
    status = _settled(client)

    assert {k: status["last_result"][k] for k in ("full", "ok", "message")} == {
        "full": False, "ok": False, "message": "The sync did not finish: see the Log"}
    assert (status["last_sync"], status["last_full_sync"]) == (before["last_sync"],
                                                                before["last_full_sync"])


@pytest.mark.postgres
def test_a_sync_that_raises_keeps_its_text(client, db):
    _, engine = _ready(client)

    def fails(**kwargs):
        raise RuntimeError("The tracker went away")

    engine.manager.get_epics_feature_df = fails
    assert _start(client, full=True).status_code == 202
    status = _settled(client)

    assert {k: status["last_result"][k] for k in ("full", "ok", "message")} == {
        "full": True, "ok": False, "message": "The tracker went away"}
    assert status["running"] is False
    # The next one runs, and its result replaces it.
    del engine.manager.get_epics_feature_df
    assert _start(client).status_code == 202
    assert _settled(client)["last_result"]["ok"] is True


# ── The times, in the user's zone ───────────────────────────────────────────

INSTANT = datetime(2026, 12, 23, 14, 42, tzinfo=timezone.utc)


@pytest.fixture
def server_in_tokyo():
    """The server's clock in Tokyo (UTC+9) for the test."""
    old = os.environ.get("TZ")
    os.environ["TZ"] = "Asia/Tokyo"
    time.tzset()
    yield
    if old is None:
        os.environ.pop("TZ", None)
    else:
        os.environ["TZ"] = old
    time.tzset()


@pytest.mark.postgres
def test_the_times_are_answered_in_the_users_zone(client, db, server_in_tokyo, monkeypatch):
    db.set_user_timezone("America/New_York")  # UTC-5 in December
    _, engine = _ready(client)
    monkeypatch.setattr(clock, "now_in", lambda tz: INSTANT.astimezone(tz).replace(tzinfo=None))
    assert _start(client).status_code == 202
    _settled(client)
    # The engine's stamps, on the server's clock.
    engine.last_incremental_sync = datetime(2026, 12, 23, 15, 42)
    engine.last_full_sync = datetime(2026, 12, 21, 9, 12)

    status = _status(client)

    assert status["last_sync"] == "2026-12-23T01:42:00-05:00"
    assert status["last_full_sync"] == "2026-12-20T19:12:00-05:00"  # the day before, there
    assert status["last_result"]["finished_at"] == "2026-12-23T09:42:00-05:00"
    # A new zone is followed on the next request.
    db.set_user_timezone("Europe/Stockholm")
    assert _status(client)["last_sync"] == "2026-12-23T07:42:00+01:00"


# ── Each user's own, sign-in and the cross-site guard ───────────────────────


def _user_key(app_db, sub: str) -> int:
    with psycopg.connect(app_db) as admin:
        [(key,)] = admin.execute("select key_user from users where bk_user = %s",
                                 (sub,)).fetchall()
    return key


@pytest.mark.postgres
def test_another_users_engine_is_never_answered(client, db, app_db, tmp_path, monkeypatch,
                                                fetches):
    _, engine = _ready(client)
    assert _start(client).status_code == 202
    mine = _settled(client)
    assert mine["last_result"] is not None and mine["last_sync"] is not None
    fetches.clear()
    assert _start(client).status_code == 202  # user 1's, running

    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())
    ada = {ACCESS_HEADER: token(sub=ADA)}
    assert _status(client, ada) == NOTHING  # no customer on a tracker of hers
    refused = _start(client, headers=ada)
    assert (refused.status_code, refused.json()) == (
        409, {"detail": "Your trackers are still connecting"})

    # Her own customer on a tracker: her own engine starts, never user 1's answers.
    ada_key = _user_key(app_db, ADA)
    _on_the_demo_board(_data_layer(ada_key, tmp_path), "Ada's shop")
    assert _status(client, ada) == {**NOTHING, "state": "connecting"}
    assert ada_key in core_app._tracker_background_starts
    assert core_app.get_tracker_engine(ada_key) is not engine
    assert ada_key not in routes_tracker.SYNCS.results

    fetches.set()
    assert _settled(client, ada)["state"] == "ready"
    started = _start(client, headers=ada)
    assert started.status_code == 202, started.text
    # Her ids are her own: her first sync is 1, whatever user 1 ran.
    assert started.json()["result_id"] == 1 and started.json()["last_result"] is None
    assert _settled(client, ada)["last_result"]["id"] == 1
    monkeypatch.setattr(auth, "_config", AuthConfig())  # user 1 again
    assert {k: _settled(client)["last_result"][k] for k in ("id", "ok")} == {"id": 2, "ok": True}


@pytest.mark.postgres
def test_cross_site_sync_starts_are_refused(client, db, starts):
    responses = (_start(client, headers={"Sec-Fetch-Site": "cross-site"}),
                 _start(client, headers={"Origin": "https://evil.example"}))

    assert [r.status_code for r in responses] == [403, 403]
    assert all(r.json() == {"error": "cross-site request refused"} for r in responses)
    assert routes_tracker.SYNCS.tasks == {} and starts == []


def test_the_sync_routes_need_a_sign_in(client, hosted):
    for response in (client.get("/api/tracker/sync"), _start(client), _try_again(client)):
        assert (response.status_code, response.json()) == (401, {"detail": "Not signed in"})
    assert routes_tracker.SYNCS.tasks == {} and core_app._tracker_background_starts == {}


@pytest.mark.postgres
@pytest.mark.parametrize("body", [{}, {"full": "everything"}])
def test_a_start_must_say_whether_it_is_full(client, db, body):
    _ready(client)
    response = client.post("/api/tracker/sync", json=body)

    assert response.status_code == 422
    assert routes_tracker.SYNCS.tasks == {}


def test_with_the_switch_off_there_are_no_sync_routes(monkeypatch):
    monkeypatch.delenv(api.SWITCH, raising=False)
    app = _App()
    main.install_routes(app)
    off = TestClient(app)

    assert off.get("/api/tracker/sync").status_code == 404
    assert _start(off).status_code == 404
    assert _try_again(off).status_code == 404
