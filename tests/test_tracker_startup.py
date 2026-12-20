"""A user's tracker engine at start-up, and its fetches in full.

Connecting has a timeout, the first sync none: a first sync slower than the
timeout used to be cancelled with it, so the engine was never adopted and the
sync was retried, and cancelled again, on every navigation. And a customer
counts as fetched in full only once its merge is saved, and only when its own
fetch succeeded: a failed fetch used to be remembered as done, so the items
the watermark skips never came.

NiceGUI's tracker start as it is (spec next-ui-build-1 B22): a tab's 60 s
cooldown, its internet check, its no-customers flag, force_tracker_reinit
(an engine still connecting is dropped, and the new start runs at once), an
engine the API started adopted. And the pause B18 adds, shared by the API and
the user's tabs: a start that times out or fails holds the user's next
starts back for 60 s, whoever started it, until force_tracker_reinit.

Fakes only: no network, no database.
"""

import asyncio
import logging
import threading
import time

import pandas as pd
import pytest

from src import globals as wt_globals
from src.core import app as core_app
from src.globals import TrackerEngine
from src.tracker_manager import TrackerManager

COLUMNS = ["customer_name", "id", "project", "type", "title", "state"]
USER = 7


class _Records(logging.Handler):
    def __init__(self):
        super().__init__()
        self.messages = []

    def emit(self, record):
        self.messages.append(record.getMessage())


def _logger(name="test.tracker_startup"):
    log = logging.getLogger(name)
    log.handlers, log.propagate = [logging.NullHandler()], False
    return log


class _Tracker:
    """A connected customer: no process to read, no board-column API."""

    def process(self, project=None):
        return None

    def type_hierarchy(self):
        return ("Epic", "Feature", "User Story")


class _Manager:
    """What the engine uses of TrackerManager; `fetch` answers the sync as a
    whole — (status, items), no customer failing on its own (the real
    manager with a failing provider: the tests at the end)."""

    def __init__(self, projects: dict, fetch):
        self.clients = {customer: _Tracker() for customer in projects}
        self._projects, self._fetch = projects, fetch

    def projects(self, customer):
        return list(self._projects.get(customer, []))

    def _get_client(self, customer):
        return self.clients.get(customer)

    def get_epics_feature_df(self, max_ids=None, changed_dates=None):
        status, items = self._fetch(max_ids, changed_dates)
        return status, items, set()


class _Store:
    """The data layer's cache of tracker items, in memory."""

    def __init__(self, items=()):
        self.items = pd.DataFrame(list(items), columns=COLUMNS)
        self.fail_next_save = False

    async def function_db(self, name, **kwargs):
        if name == "get_visible_devops_items":
            return self.items.copy()
        if name == "get_devops_watermarks":
            marks = self.items.groupby("customer_name", as_index=False)["id"].max()
            return pd.DataFrame({"customer_name": marks["customer_name"],
                                 "max_id": marks["id"], "max_changed_date": None})
        if name == "update_devops_data":
            if self.fail_next_save:
                self.fail_next_save = False
                raise RuntimeError("the database went away")
            new = kwargs["df"]
            self.items = new if kwargs["mode"] == "replace" else pd.concat([self.items, new])
            return None
        raise AssertionError(f"unexpected data-layer call: {name}")


def _engine(store, projects, fetch, log=None):
    """A real TrackerEngine, connected to fakes; its scheduled syncs never
    come due during a test."""
    engine = TrackerEngine(query_engine=store, log_engine=log or _logger())
    engine.manager = _Manager(projects, fetch)
    engine.next_hourly_wait = engine.next_nightly_wait = lambda now=None: 3600.0
    return engine


def _connecting(engine, delay=0.0):
    """Make `engine` connect (to its fakes) only when setup_manager() runs,
    after `engine.connect_delay` seconds; `engine.attempts` counts its
    connects."""
    manager, engine.manager = engine.manager, None
    engine.connect_delay, engine.attempts = delay, 0

    async def setup_manager():
        engine.attempts += 1
        await asyncio.sleep(engine.connect_delay)
        engine.manager = manager

    engine.setup_manager = setup_manager
    return engine


class _Bus:
    def __init__(self):
        self.emitted = []

    def emit(self, name, **kwargs):
        self.emitted.append(name)


def _core(engine, user_key=USER):
    core = core_app.AppCore.__new__(core_app.AppCore)  # no NiceGUI client needed
    core.user_key, core.tracker_engine, core.logger = user_key, engine, _logger()
    core.event_bus, core._client_alive = _Bus(), True
    core._tracker_initialized = core._tracker_no_customers = False
    core._tracker_last_attempt = 0
    return core


@pytest.fixture(autouse=True)
def fresh_app(monkeypatch):
    monkeypatch.setattr(core_app, "_tracker_engines", {})
    monkeypatch.setattr(core_app, "_tracker_init_locks", {})
    monkeypatch.setattr(core_app, "_tracker_resets", {})
    monkeypatch.setattr(core_app, "_tracker_not_connected", {})
    monkeypatch.setattr(core_app, "_tracker_background_starts", {})
    monkeypatch.setattr(core_app, "_app_cores", {})
    monkeypatch.setattr(core_app, "TRACKER_CONNECT_TIMEOUT", 0.05)


def _items(*rows):
    return pd.DataFrame(list(rows), columns=COLUMNS)


async def test_a_first_sync_slower_than_the_connect_timeout_still_completes():
    def slow(max_ids, changed_dates):
        time.sleep(0.3)  # six times the connect timeout
        return True, _items(("Acme", 1, "Platform", "User Story", "Login", "New"))

    engine = _connecting(_engine(_Store(), {"Acme": ["Platform"]}, slow))
    core = _core(engine)
    reloaded_tab, other_user = _core(engine), _core(None, user_key=8)
    core_app._app_cores.update({"a": core, "b": reloaded_tab, "c": other_user})
    try:
        await core._initialize_trackers_background()

        assert core_app.get_tracker_engine(USER) is engine and core._tracker_initialized
        assert engine.syncing and engine.df is None  # the Board says "Syncing…"
        assert core.event_bus.emitted == ["devops_refreshed"]  # connected

        await engine._first_sync_task
        await asyncio.sleep(0)

        assert not engine.syncing and engine._scheduled_started
        assert engine.df["title"].tolist() == ["Login"]
        assert core.event_bus.emitted == reloaded_tab.event_bus.emitted == ["devops_refreshed"] * 2
        assert other_user.event_bus.emitted == []
    finally:
        engine.stop_scheduled_updates()


async def test_what_is_cached_shows_while_the_first_sync_runs():
    release = threading.Event()

    def waiting(max_ids, changed_dates):
        release.wait(5)
        return True, _items()

    store = _Store([("Acme", 1, "Platform", "User Story", "Login", "New")])
    engine = _connecting(_engine(store, {"Acme": ["Platform"]}, waiting))
    try:
        await _core(engine)._initialize_trackers_background()

        assert engine.syncing and engine.df["title"].tolist() == ["Login"]
    finally:
        release.set()
        await engine._first_sync_task
        engine.stop_scheduled_updates()


async def test_connecting_slower_than_the_timeout_is_retried_on_the_next_navigation():
    engine = _connecting(_engine(_Store(), {"Acme": ["Platform"]}, None), delay=1.0)
    core = _core(engine)

    await core._initialize_trackers_background()

    assert not core._tracker_initialized and not core._tracker_no_customers
    assert core_app.get_tracker_engine(USER) is None
    assert not engine.syncing and engine._first_sync_task is None


async def test_a_failing_first_sync_is_logged_and_the_engine_stays():
    def broken(max_ids, changed_dates):
        raise ConnectionError("tracker unreachable")

    records = _Records()
    log = _logger("test.tracker_startup.failing")
    log.addHandler(records)
    engine = _connecting(_engine(_Store(), {"Acme": ["Platform"]}, broken, log))
    core = _core(engine)
    try:
        await core._initialize_trackers_background()
        await engine._first_sync_task
        await asyncio.sleep(0)

        assert not engine.syncing
        assert any("tracker unreachable" in m for m in records.messages)
        assert core_app.get_tracker_engine(USER) is engine and engine._scheduled_started
        assert core.event_bus.emitted == ["devops_refreshed"] * 2
    finally:
        engine.stop_scheduled_updates()


async def test_a_reinit_stops_a_first_sync_still_running():
    started, release = threading.Event(), threading.Event()

    def waiting(max_ids, changed_dates):
        started.set()
        release.wait(5)
        return True, _items(("Acme", 1, "Platform", "User Story", "Login", "New"))

    engine = _connecting(_engine(_Store(), {"Acme": ["Platform"]}, waiting))
    core = _core(engine)

    async def no_init():
        pass

    core.initialize_trackers = no_init
    try:
        await core._initialize_trackers_background()
        await asyncio.to_thread(started.wait, 5)

        core.force_tracker_reinit()
        with pytest.raises(asyncio.CancelledError):
            await engine._first_sync_task
        await asyncio.sleep(0)

        assert not engine.syncing and engine.df is None
        assert core.event_bus.emitted == ["devops_refreshed"]  # connected only
    finally:
        release.set()


@pytest.mark.parametrize("failure", ["refused", "raised", "not saved", "cancelled"])
async def test_a_failed_full_fetch_is_retried_on_the_next_sync_a_saved_one_is_not(failure):
    """Acme's Mobile project has nothing cached, so Acme is fetched in full
    (no watermark) — until a full fetch of it has been saved."""
    asked = []
    started, release = threading.Event(), threading.Event()

    def fetch(max_ids, changed_dates):
        asked.append(dict(max_ids or {}))
        if len(asked) > 1:
            return True, _items()  # Mobile really has no items
        if failure == "refused":
            return False, "HTTP 503"
        if failure == "raised":
            raise ConnectionError("connection reset")
        if failure == "cancelled":
            started.set()
            release.wait(5)
        return True, _items(("Acme", 5, "Platform", "User Story", "New story", "New"))

    store = _Store([("Acme", 1, "Platform", "User Story", "Login", "New"),
                    ("Beta", 2, "Ops", "User Story", "Deploy", "New")])
    store.fail_next_save = failure == "not saved"
    engine = _engine(store, {"Acme": ["Platform", "Mobile"], "Beta": ["Ops"]}, fetch)

    sync = engine.refresh_tracker_data(incremental=True)
    if failure == "cancelled":
        task = asyncio.create_task(sync)
        await asyncio.to_thread(started.wait, 5)
        task.cancel()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
    elif failure in ("raised", "not saved"):
        with pytest.raises((ConnectionError, RuntimeError)):
            await sync
    else:
        await sync

    assert engine._fully_fetched == set()
    await engine.refresh_tracker_data(incremental=True)  # in full again — and saved
    assert engine._fully_fetched == {("Acme", "Platform"), ("Acme", "Mobile")}
    await engine.refresh_tracker_data(incremental=True)  # from its watermark again

    assert asked == [{"Beta": 2}, {"Beta": 2}, {"Acme": 1, "Beta": 2}]


# ── NiceGUI's start (B22) and the pause shared with the API (B18) ──────────


def _quick(max_ids, changed_dates):
    return True, _items()


def _connects(delay=0.0):
    """An engine that connects to Acme after `delay` seconds; its first sync
    finds nothing new."""
    return _connecting(_engine(_Store(), {"Acme": ["Platform"]}, _quick), delay=delay)


@pytest.fixture
def new_engines(monkeypatch):
    """The engines the starts make, in turn: a tab's own start and the API's
    (core.app's TrackerEngine(...) comes from src.globals at call time)."""
    queue = []
    monkeypatch.setattr(wt_globals, "TrackerEngine",
                        lambda query_engine, log_engine: queue.pop(0))
    return queue


def _tab(user_key=USER, online=True):
    """A tab of the user's with its local engines ready and no tracker engine
    yet; tab.internet_checks counts its internet checks, tab.online answers
    them."""
    tab = _core(None, user_key)
    tab._initialized, tab.query_engine = True, _Store()
    tab._setup_logger = lambda name: _logger()
    tab.online, tab.internet_checks = online, 0

    async def check_internet():
        tab.internet_checks += 1
        return tab.online

    tab._check_internet = check_internet
    return tab


async def _until(condition, seconds=5.0):
    deadline = time.monotonic() + seconds
    while not condition():
        assert time.monotonic() < deadline, "timed out waiting"
        await asyncio.sleep(0.01)


def _pause_over(user_key=USER):
    """The user's pause, as if it had ended: its 60 s are up."""
    ended, outcome = core_app._tracker_not_connected[user_key]
    core_app._tracker_not_connected[user_key] = (
        ended - core_app.TRACKER_RETRY_PAUSE - 1, outcome)


async def _stop(*engines):
    """Stop the engines' syncs once their start-up tasks have run."""
    await asyncio.sleep(0.05)
    for engine in engines:
        engine.stop_scheduled_updates()


async def test_a_tab_offline_starts_nothing_and_tries_again_after_its_minute(new_engines):
    """The internet check, then the tab's own 60 s cooldown. Being offline is
    the tab's alone: the user's pause does not start."""
    engine = _connects()
    new_engines.append(engine)
    tab = _tab(online=False)

    await tab.initialize_trackers()

    assert tab.internet_checks == 1 and new_engines == [engine]  # no engine made
    assert not tab._tracker_initialized and core_app.get_tracker_engine(USER) is None
    assert not core_app.tracker_paused(USER, core_app.API_PAUSE)

    tab.online = True
    await tab.initialize_trackers()  # within its minute: not even the check
    assert tab.internet_checks == 1 and engine.attempts == 0

    tab._tracker_last_attempt -= 61
    try:
        await tab.initialize_trackers()

        assert tab.internet_checks == 2 and engine.attempts == 1
        assert tab._tracker_initialized and core_app.get_tracker_engine(USER) is engine
    finally:
        await _stop(engine)


async def test_a_tabs_own_minute_holds_it_back_apart_from_the_users_pause(new_engines):
    engine = _connects(delay=1.0)  # slower than the connect timeout
    new_engines.append(engine)
    tab = _tab()

    await tab.initialize_trackers()
    assert engine.attempts == 1 and not tab._tracker_initialized
    engine.connect_delay = 0.0
    core_app._tracker_not_connected.clear()  # the user's pause aside

    await tab.initialize_trackers()
    assert engine.attempts == 1  # the tab's own minute

    tab._tracker_last_attempt -= 61
    try:
        await tab.initialize_trackers()

        assert engine.attempts == 2 and tab._tracker_initialized
        assert core_app.get_tracker_engine(USER) is engine
    finally:
        await _stop(engine)


async def test_a_tab_that_found_no_customers_tries_again_only_after_a_reinit(new_engines):
    nobody, acme = _connecting(_engine(_Store(), {}, _quick)), _connects()
    new_engines.extend([nobody, acme])
    tab = _tab()

    await tab.initialize_trackers()
    assert nobody.attempts == 1 and tab._tracker_no_customers and not tab._tracker_initialized

    tab._tracker_last_attempt -= 61  # past its minute: the flag holds it back
    await tab.initialize_trackers()
    assert nobody.attempts == 1 and tab.internet_checks == 1
    # The user's other tabs are not held back by it, as before (B22); the
    # API is, for a minute: it would find no customer either (B18).
    assert not core_app.tracker_paused(USER)
    assert not core_app.start_tracker_engine_in_background(USER, None)

    tab.force_tracker_reinit()  # a customer was added
    try:
        # the reinit's start has ended: the tab marks itself once its start returns
        await _until(lambda: tab._tracker_initialized)

        assert core_app.get_tracker_engine(USER) is acme and acme.attempts == 1
        assert tab._tracker_initialized and not tab._tracker_no_customers
    finally:
        await _stop(acme)


@pytest.mark.parametrize("old_ends", ["connected", "timed out"])
@pytest.mark.parametrize("starter", ["api", "tab"])
async def test_a_reinit_drops_an_engine_still_connecting_and_starts_again_at_once(
        new_engines, monkeypatch, starter, old_ends):
    """Ticket 08's change on live: a customer added while the user's engine
    connects. The old engine is never adopted, and whether its connect ends
    or times out, the new start runs right after it: the reinit lifted the
    tab's minute, and a connect that ends after a reinit starts no pause."""
    monkeypatch.setattr(core_app, "TRACKER_CONNECT_TIMEOUT",
                        5.0 if old_ends == "connected" else 0.3)
    old, new = _connects(delay=0.2 if old_ends == "connected" else 1.0), _connects()
    new_engines.extend([old, new])
    tab = _tab()
    first = None
    if starter == "api":
        assert core_app.start_tracker_engine_in_background(USER, None)
    else:
        first = asyncio.create_task(tab.initialize_trackers())
    await _until(lambda: old.attempts == 1)  # connecting

    tab.force_tracker_reinit()
    try:
        # the reinit's start has ended: the tab marks itself once its start returns
        await _until(lambda: tab._tracker_initialized)

        assert core_app.get_tracker_engine(USER) is new and tab.tracker_engine is new
        assert new.attempts == 1 and tab._tracker_initialized
        assert not old.syncing and old._first_sync_task is None  # dropped, never synced
        assert not core_app.tracker_paused(USER, core_app.API_PAUSE)
    finally:
        if first is not None:
            await first
        await _stop(old, new)


async def test_a_tab_adopts_the_engine_the_api_is_starting(new_engines, monkeypatch):
    """A tab that loads while the API connects the user's engine waits for
    that start and uses its engine: no start of its own."""
    monkeypatch.setattr(core_app, "TRACKER_CONNECT_TIMEOUT", 5.0)
    engine = _connects(delay=0.1)
    new_engines.append(engine)
    tab = _tab()
    assert core_app.start_tracker_engine_in_background(USER, None)
    await _until(lambda: engine.attempts == 1)

    try:
        await tab.initialize_trackers()

        assert tab._tracker_initialized and tab.tracker_engine is engine
        assert tab.internet_checks == 0 and new_engines == []
        assert core_app.start_tracker_engine_in_background(USER, None)  # ready: nothing new
        assert new_engines == [] and engine.attempts == 1
    finally:
        await _stop(engine)


async def test_an_api_connect_that_times_out_holds_the_users_tabs_back_for_a_minute(new_engines):
    api_engine, tab_engine = _connects(delay=1.0), _connects()
    new_engines.extend([api_engine, tab_engine])

    assert core_app.start_tracker_engine_in_background(USER, None)
    await core_app._tracker_background_starts[USER]

    assert api_engine.attempts == 1 and core_app.get_tracker_engine(USER) is None
    assert 59 < core_app.tracker_paused(USER) <= 60
    assert not core_app.start_tracker_engine_in_background(USER, None)  # the API waits too
    assert not core_app.tracker_paused(USER + 1)  # the user's own pause

    tab = _tab()
    await tab.initialize_trackers()
    assert tab.internet_checks == 0 and tab_engine.attempts == 0
    assert tab._tracker_last_attempt == 0  # it did not try: its own minute has not started

    _pause_over()
    try:
        await tab.initialize_trackers()

        assert tab_engine.attempts == 1 and core_app.get_tracker_engine(USER) is tab_engine
        assert not core_app.tracker_paused(USER, core_app.API_PAUSE)
    finally:
        await _stop(tab_engine)


async def test_a_tabs_connect_that_times_out_holds_the_api_and_the_users_other_tabs_back(
        new_engines):
    failing = _connects(delay=1.0)
    new_engines.append(failing)
    tab, other_tab = _tab(), _tab()

    await tab.initialize_trackers()
    assert failing.attempts == 1 and core_app.tracker_paused(USER)

    assert not core_app.start_tracker_engine_in_background(USER, None)
    assert core_app._tracker_background_starts == {}  # nothing started
    await other_tab.initialize_trackers()
    assert other_tab.internet_checks == 0 and new_engines == []

    connecting = _connects()
    new_engines.append(connecting)
    _pause_over()
    assert core_app.start_tracker_engine_in_background(USER, None)
    try:
        await core_app._tracker_background_starts[USER]

        assert core_app.get_tracker_engine(USER) is connecting
    finally:
        await _stop(connecting)


async def test_a_reinit_ends_the_pause_so_an_added_customer_connects_at_once(new_engines):
    failing, connecting = _connects(delay=1.0), _connects()
    new_engines.extend([failing, connecting])
    assert core_app.start_tracker_engine_in_background(USER, None)
    await core_app._tracker_background_starts[USER]
    assert core_app.tracker_paused(USER)
    tab = _tab()

    tab.force_tracker_reinit()  # a customer was added
    try:
        assert not core_app.tracker_paused(USER, core_app.API_PAUSE)
        # the reinit's start has ended: the tab marks itself once its start returns
        await _until(lambda: tab._tracker_initialized)

        assert core_app.get_tracker_engine(USER) is connecting and tab._tracker_initialized
    finally:
        await _stop(connecting)


async def test_an_api_start_that_raises_starts_the_pause(monkeypatch):
    """An error outside the connect (making the engine) is a connect that
    failed too: the API does not try again on the dialog's next reload."""

    def broken(query_engine, log_engine):
        raise RuntimeError("no engine")

    monkeypatch.setattr(wt_globals, "TrackerEngine", broken)

    assert core_app.start_tracker_engine_in_background(USER, None)
    await core_app._tracker_background_starts[USER]

    assert core_app.tracker_paused(USER)
    assert not core_app.start_tracker_engine_in_background(USER, None)


# ── The API's restart (spec next-ui-build-2 C8) ─────────────────────────────


async def test_the_apis_restart_drops_the_users_engine_and_connects_a_new_one(new_engines):
    """Disabling a customer from the API: the user's ready engine goes at
    once, its syncs stopped, and a new one connects in the background. A tab
    that adopted the old one is not told (decision 22)."""
    old, new = _connects(), _connects()
    new_engines.extend([old, new])
    assert core_app.start_tracker_engine_in_background(USER, None)
    await core_app._tracker_background_starts[USER]
    tab = _tab()
    await tab.initialize_trackers()
    await asyncio.sleep(0.05)  # the old engine's syncs have started
    assert tab.tracker_engine is old and old._scheduled_started

    core_app.restart_tracker_engine_in_background(USER, None)
    try:
        assert core_app.get_tracker_engine(USER) is None  # gone at once, never waited for
        assert not old._scheduled_started  # its syncs stopped
        await core_app._tracker_background_starts[USER]

        assert core_app.get_tracker_engine(USER) is new and new.attempts == 1
        assert tab.tracker_engine is old and tab._tracker_initialized
    finally:
        await _stop(old, new)


async def test_the_apis_restart_ends_the_pause_so_the_new_start_runs_at_once(new_engines):
    failing, connecting = _connects(delay=1.0), _connects()
    new_engines.extend([failing, connecting])
    assert core_app.start_tracker_engine_in_background(USER, None)
    await core_app._tracker_background_starts[USER]
    assert core_app.tracker_paused(USER, core_app.API_PAUSE)

    core_app.restart_tracker_engine_in_background(USER, None)
    try:
        assert not core_app.tracker_paused(USER, core_app.API_PAUSE)
        await core_app._tracker_background_starts[USER]

        assert core_app.get_tracker_engine(USER) is connecting
    finally:
        await _stop(connecting)


@pytest.mark.parametrize("starter", ["api", "tab"])
async def test_the_apis_restart_replaces_a_start_still_connecting(new_engines, monkeypatch,
                                                                  starter):
    """The connection being made when the customer was disabled is never
    used: once it has connected, the new start runs and connects again."""
    monkeypatch.setattr(core_app, "TRACKER_CONNECT_TIMEOUT", 5.0)
    old, new = _connects(delay=0.2), _connects()
    new_engines.extend([old, new])
    tab = _tab()
    first = None
    if starter == "api":
        assert core_app.start_tracker_engine_in_background(USER, None)
        first = core_app._tracker_background_starts[USER]
    else:
        first = asyncio.create_task(tab.initialize_trackers())
    await _until(lambda: old.attempts == 1)  # connecting

    core_app.restart_tracker_engine_in_background(USER, None)
    try:
        restart = core_app._tracker_background_starts[USER]
        assert restart is not first
        await restart

        assert core_app.get_tracker_engine(USER) is new and new.attempts == 1
        assert not old.syncing and old._first_sync_task is None  # dropped, never synced
        assert not core_app.tracker_paused(USER, core_app.API_PAUSE)
    finally:
        await first
        await _stop(old, new)


# ── one customer's fetch fails: the real TrackerManager ─────────────────────


class _Provider(_Tracker):
    """A connected customer's provider: each fetch answers the next of
    `answers` — its items, or an exception it raises — and records the
    watermark it was asked from (None: in full)."""

    def __init__(self, customer, projects, answers):
        self.customer_name, self.projects = customer, list(projects)
        self.answers, self.asked = list(answers), []

    def fetch_work_items(self, min_id=None, min_changed_date=None):
        self.asked.append(min_id)
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer


def _manager(*providers):
    """The real TrackerManager over providers connected already."""
    manager = TrackerManager.__new__(TrackerManager)  # no connect(): no network
    manager.clients = {p.customer_name: p for p in providers}
    manager.log = _logger()
    return manager


@pytest.mark.parametrize("beta_finds", ["items", "nothing"])
async def test_a_customer_whose_fetch_failed_is_fetched_in_full_again_the_other_is_not(beta_finds):
    """Each customer has a project with nothing cached (Mobile, Infra), so
    both are fetched in full. Acme's fetch fails: only Beta — with items or
    with none at all — counts as fetched in full, and its items load all the
    same. The next sync asks Acme in full again, Beta from its watermark."""
    found = (_items(("Beta", 9, "Ops", "User Story", "Monitor", "New"))
             if beta_finds == "items" else _items())
    acme = _Provider("Acme", ["Platform", "Mobile"], [
        ConnectionError("connection reset"),
        _items(("Acme", 5, "Mobile", "User Story", "Old story", "New"))])
    beta = _Provider("Beta", ["Ops", "Infra"], [found, _items()])
    store = _Store([("Acme", 1, "Platform", "User Story", "Login", "New"),
                    ("Beta", 2, "Ops", "User Story", "Deploy", "New")])
    engine = TrackerEngine(query_engine=store, log_engine=_logger())
    engine.manager = _manager(acme, beta)

    await engine.refresh_tracker_data(incremental=True)

    assert engine._fully_fetched == {("Beta", "Ops"), ("Beta", "Infra")}
    assert set(engine.df["title"]) == {"Login", "Deploy", *found["title"]}

    await engine.refresh_tracker_data(incremental=True)

    assert acme.asked == [None, None]  # in full, and in full again
    assert beta.asked == [None, 9 if beta_finds == "items" else 2]  # then from its watermark
    assert engine._fully_fetched == {("Acme", "Platform"), ("Acme", "Mobile"),
                                     ("Beta", "Ops"), ("Beta", "Infra")}
    assert "Old story" in set(engine.df["title"])


@pytest.mark.parametrize("acme_fails", [True, False], ids=["acme fails", "both fetched"])
async def test_a_full_refresh_keeps_the_cached_items_of_a_customer_whose_fetch_failed(acme_fails):
    """The nightly refresh replaces the cache — merging instead while a
    customer's fetch failed, whose items would otherwise go as if it had
    none."""
    acme = _Provider("Acme", ["Platform"],
                     [ConnectionError("tracker unreachable") if acme_fails else _items()])
    beta = _Provider("Beta", ["Ops"], [_items(("Beta", 3, "Ops", "User Story", "Monitor", "New"))])
    store = _Store([("Acme", 1, "Platform", "User Story", "Login", "New"),
                    ("Beta", 2, "Ops", "User Story", "Deploy", "New")])
    engine = TrackerEngine(query_engine=store, log_engine=_logger())
    engine.manager = _manager(acme, beta)

    await engine.refresh_tracker_data(incremental=False)

    assert sorted(engine.df["title"]) == (["Deploy", "Login", "Monitor"] if acme_fails
                                          else ["Monitor"])
