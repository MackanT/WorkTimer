"""The user's log buffer (spec next-ui-build-5 D8, ticket 04): each record of a
user's loggers enters their buffer once, with a process-wide rising seq and an
aware time, whether or not a NiceGUI tab is open. Each per-user logger gets
one buffer handler when it is first set up, by a tab (AppCore._setup_logger)
or the API (events.user_logger); a tab's EventBusLogHandler feeds only its own
buffer and live lines. In single-user mode the root logger's lines reach user
1's buffer once, however many tabs are open, and from startup on (ticket 22:
main.start_server_log attaches its buffer handler and the console's before any
tab opens). With several users the console's is attached at startup too, and
the root logger feeds no buffer (ticket 23). The buffer keeps 2000 lines.

No NiceGUI client and no database: a tab is an AppCore made without its
__init__ (as tests/test_per_user_files.py does) with a fake event bus, and an
API-started engine is _start_new_engine over a fake start. Each test uses user
keys of its own, so the loggers it sets up are new to it.
"""

import asyncio
import io
import itertools
import logging
from collections import deque
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone

import pytest

import main
from _access import CONFIG
from src import auth
from src.auth import AuthConfig
from src.core import app as core_app
from src.core import events

_keys = itertools.count(9101)


def _new_key() -> int:
    """A user key no other test's loggers use."""
    return next(_keys)


@pytest.fixture(autouse=True)
def buffers(monkeypatch) -> dict:
    """Empty buffers, and a root logger without another test's buffer
    handler (put back afterwards); its level is restored too."""
    monkeypatch.setattr(events, "_RECENT_LOGS", {})
    root = logging.getLogger()
    level = root.level
    kept = [h for h in root.handlers if isinstance(h, events.UserLogHandler)]
    for handler in kept:
        root.removeHandler(handler)
    yield events._RECENT_LOGS
    for handler in [h for h in root.handlers if isinstance(h, events.UserLogHandler)]:
        root.removeHandler(handler)
    for handler in kept:
        root.addHandler(handler)
    root.setLevel(level)


class _Bus:
    """A tab's event bus: what it was sent live, and its own buffer."""

    def __init__(self):
        self._recent_logs = deque(maxlen=500)
        self.seen = []

    def emit(self, event, **item):
        self.seen.append(item["message"])


def _tab(user_key: int):
    """A NiceGUI tab of the user's, without a client."""
    core = core_app.AppCore.__new__(core_app.AppCore)
    core.user_key, core.event_bus, core.debug = user_key, _Bus(), False
    core._log_handlers, core._root_logger_attached = [], False
    return core


def _messages(user_key: int) -> list[str]:
    return [line["message"] for line in events.get_recent_logs(user_key)]


def _buffer_handlers(logger: logging.Logger) -> list:
    return [h for h in logger.handlers if isinstance(h, events.UserLogHandler)]


# ── Once per record ─────────────────────────────────────────────────────────


def test_two_tabs_of_one_user_store_each_line_once_and_both_see_it_live():
    key = _new_key()
    first, second = _tab(key), _tab(key)
    try:
        log = first._setup_logger("Database")
        assert second._setup_logger("Database") is log
        log.info("Acme saved")
        log.warning("Beta is late")

        assert _messages(key) == ["Acme saved", "Beta is late"]
        assert len(_buffer_handlers(log)) == 1
        # Each tab's own buffer and live lines, as before.
        assert first.event_bus.seen == second.event_bus.seen == ["Acme saved", "Beta is late"]
        assert [i["message"] for i in first.event_bus._recent_logs] == ["Acme saved",
                                                                        "Beta is late"]
    finally:
        first.detach_log_handlers()
        second.detach_log_handlers()


def test_the_buffer_keeps_its_handler_and_lines_when_the_tabs_close():
    key = _new_key()
    tab = _tab(key)
    log = tab._setup_logger("AppCore")
    log.info("while open")
    tab.detach_log_handlers()

    log.info("after closing")

    assert _messages(key) == ["while open", "after closing"]
    assert tab.event_bus.seen == ["while open"]
    # A tab opened later adds its event handler, not a second buffer handler.
    later = _tab(key)
    try:
        assert later._setup_logger("AppCore") is log
        log.info("in the new tab")
        assert _messages(key) == ["while open", "after closing", "in the new tab"]
        assert len(_buffer_handlers(log)) == 1
    finally:
        later.detach_log_handlers()


def test_the_event_bus_handler_no_longer_writes_the_shared_buffer():
    key = _new_key()
    bus = _Bus()
    log = logging.getLogger(f"Plain.user{key}")
    log.propagate, log.level = False, logging.INFO
    handler = events.EventBusLogHandler(bus, key)
    log.addHandler(handler)
    try:
        log.info("only live")
    finally:
        log.removeHandler(handler)

    assert bus.seen == ["only live"]
    assert events.get_recent_logs(key) == []


def test_a_line_of_an_api_started_engine_with_no_tab_is_stored(monkeypatch):
    """The API's engine start (tracker_engine_for without a tab) logs on the
    user's DevOps and AppCore loggers: INFO lines too, while the root logger
    is still at Python's default WARNING (no tab has set it)."""
    key = _new_key()
    logging.getLogger().setLevel(logging.WARNING)
    started = []

    async def start(user_key, engine, log, still_wanted=None, tab=None):
        started.append(user_key)
        log.info("Connecting the trackers")
        engine.log.info("Fetched 12 work items")
        return core_app.NOT_CONNECTED

    monkeypatch.setattr(core_app, "start_tracker_engine", start)

    asyncio.run(core_app._start_new_engine(key, query_engine=object()))

    assert started == [key]
    assert [(line["logger"], line["level"], line["message"])
            for line in events.get_recent_logs(key)] == [
        ("AppCore", "INFO", "Connecting the trackers"),
        ("DevOps", "INFO", "Fetched 12 work items")]


def test_a_failed_background_start_is_stored(monkeypatch):
    key = _new_key()

    async def failing(user_key, query_engine=None, start=None):
        raise RuntimeError("Azure DevOps is down")

    monkeypatch.setattr(core_app, "tracker_engine_for", failing)
    monkeypatch.setattr(core_app, "_tracker_not_connected", {})

    asyncio.run(core_app._start_in_background(key, query_engine=object()))

    assert [(line["logger"], line["level"]) for line in events.get_recent_logs(key)] == [
        ("AppCore", "WARNING")]
    assert "Azure DevOps is down" in _messages(key)[0]


def test_a_logger_the_api_set_up_first_gets_no_second_handler_from_a_tab():
    key = _new_key()
    api_log = events.user_logger("Database", key)
    tab = _tab(key)
    try:
        assert tab._setup_logger("Database") is api_log
        api_log.info("one line")

        assert len(_buffer_handlers(api_log)) == 1
        assert _messages(key) == ["one line"]
        assert tab.event_bus.seen == ["one line"]
    finally:
        tab.detach_log_handlers()


# ── seq, time, the 2000 lines, each user's own ──────────────────────────────


def test_seq_rises_across_users_and_each_line_has_an_aware_time():
    ada, bob = _new_key(), _new_key()
    ada_log, bob_log = events.user_logger("AppCore", ada), events.user_logger("AppCore", bob)
    before = datetime.now(timezone.utc)

    ada_log.info("a1")
    bob_log.info("b1")
    ada_log.info("a2")

    seqs = [line["seq"] for line in events.get_recent_logs(ada)]
    [bob_seq] = [line["seq"] for line in events.get_recent_logs(bob)]
    assert seqs[0] < bob_seq < seqs[1]
    for line in events.get_recent_logs(ada) + events.get_recent_logs(bob):
        assert line["time"].tzinfo is not None
        assert before - timedelta(seconds=1) <= line["time"] <= datetime.now(timezone.utc)
        # NiceGUI's Log page keeps its fields.
        assert set(line) >= {"message", "level", "timestamp", "logger"}


def test_each_user_gets_their_own_lines_only():
    ada, bob = _new_key(), _new_key()
    events.user_logger("Database", ada).info("Ada's line")
    events.user_logger("Database", bob).info("Bob's line")

    assert _messages(ada) == ["Ada's line"]
    assert _messages(bob) == ["Bob's line"]


def test_the_buffer_keeps_the_last_2000_lines():
    key = _new_key()
    log = events.user_logger("AppCore", key)

    for n in range(2005):
        log.info(f"line {n}")

    lines = events.get_recent_logs(key)
    assert events.LOG_LINES == 2000
    assert len(lines) == 2000
    assert (lines[0]["message"], lines[-1]["message"]) == ("line 5", "line 2004")


def test_lines_after_a_seq_and_the_last_one():
    key = _new_key()
    log = events.user_logger("AppCore", key)
    assert events.log_lines_after(key, 0) == ([], 0)

    log.info("one")
    log.info("two")
    log.info("three")
    seqs = [line["seq"] for line in events.get_recent_logs(key)]

    lines, last = events.log_lines_after(key, 0)
    assert ([line["message"] for line in lines], last) == (["one", "two", "three"], seqs[-1])
    lines, last = events.log_lines_after(key, seqs[0])
    assert [line["message"] for line in lines] == ["two", "three"]
    assert events.log_lines_after(key, seqs[-1]) == ([], seqs[-1])
    # A page that polled before a restart asks above the last seq: nothing.
    assert events.log_lines_after(key, seqs[-1] + 500) == ([], seqs[-1])


# ── The root logger ─────────────────────────────────────────────────────────


def test_in_single_user_mode_a_root_line_reaches_user_1s_buffer_once(monkeypatch):
    monkeypatch.setattr(auth, "_config", AuthConfig())
    first, second = _tab(1), _tab(1)
    try:
        first._attach_root_logger_handler()
        second._attach_root_logger_handler()
        logging.getLogger("src.some_library").warning("A library's warning")

        # (count: the root logger takes any thread's records meanwhile)
        assert _messages(1).count("A library's warning") == 1
        assert len(_buffer_handlers(logging.getLogger())) == 1
        assert first.event_bus.seen.count("A library's warning") == 1
        assert second.event_bus.seen.count("A library's warning") == 1
    finally:
        first.detach_log_handlers()
        second.detach_log_handlers()


def test_in_single_user_mode_an_api_loggers_line_is_stored_once(monkeypatch):
    """A logger only the API set up passes its records up to the root logger
    (no tab made it stop): the root's buffer handler leaves them out."""
    monkeypatch.setattr(auth, "_config", AuthConfig())
    key = _new_key()
    tab = _tab(key)
    try:
        tab._attach_root_logger_handler()
        events.user_logger("DevOps", key).info("Fetched 3 work items")

        assert _messages(key).count("Fetched 3 work items") == 1
        # The tab's live lines get it through the root logger, as before.
        assert tab.event_bus.seen.count("Fetched 3 work items") == 1
    finally:
        tab.detach_log_handlers()


def test_with_several_users_root_lines_stay_out_of_every_buffer(monkeypatch):
    monkeypatch.setattr(auth, "_config", CONFIG)
    tab = _tab(_new_key())
    try:
        tab._attach_root_logger_handler()
        logging.getLogger("src.some_library").warning("Someone else's warning")

        assert _buffer_handlers(logging.getLogger()) == []
        assert not any(line["message"] == "Someone else's warning"
                       for lines in events._RECENT_LOGS.values() for line in lines)
    finally:
        tab.detach_log_handlers()


# ── From startup (ticket 22) ────────────────────────────────────────────────


@contextmanager
def _server_root():
    """The root logger as a server process starts with it: no handler (not
    even pytest's, whose stream handlers would count as a console) and
    Python's WARNING. Its handlers and level are put back afterwards."""
    root = logging.getLogger()
    handlers, level = root.handlers[:], root.level
    for handler in handlers:
        root.removeHandler(handler)
    root.setLevel(logging.WARNING)
    try:
        yield root
    finally:
        for handler in root.handlers[:]:
            root.removeHandler(handler)
        for handler in handlers:
            root.addHandler(handler)
        root.setLevel(level)


def _consoles(root: logging.Logger) -> list:
    return [h for h in root.handlers if isinstance(h, logging.StreamHandler)]


def _printed(root: logging.Logger) -> io.StringIO:
    """What the server's one console handler prints from here on."""
    [console] = _consoles(root)
    out = io.StringIO()
    console.setStream(out)
    return out


def test_in_single_user_mode_the_root_logger_feeds_user_1_and_the_console_from_startup(
        monkeypatch):
    """No NiceGUI tab has opened: a module's lines enter user 1's buffer once,
    INFO too, and its warnings and a user logger's reach the console."""
    monkeypatch.setattr(auth, "_config", AuthConfig())
    with _server_root() as root:
        main.start_server_log(debug=False)
        printed = _printed(root)

        logging.getLogger("src.api.deps").warning("Unknown time zone 'Mars/Base'")
        logging.getLogger("src.services.update_checker").info("Checked for a newer version")
        events.user_logger("StartupCheck", 1).warning("Jira is not reachable")

        # (count: the root logger takes any thread's records meanwhile)
        assert _messages(1).count("Unknown time zone 'Mars/Base'") == 1
        assert _messages(1).count("Checked for a newer version") == 1
        assert _messages(1).count("Jira is not reachable") == 1
        text = printed.getvalue()
        assert text.count("| WARNING  | src.api.deps :: Unknown time zone 'Mars/Base'") == 1
        assert text.count("| WARNING  | StartupCheck.user1 :: Jira is not reachable") == 1
        assert len(_buffer_handlers(root)) == 1
        assert root.level == _consoles(root)[0].level == logging.INFO


def test_debug_mode_logs_from_startup_at_debug(monkeypatch):
    monkeypatch.setattr(auth, "_config", AuthConfig())
    with _server_root() as root:
        main.start_server_log(debug=True)

        assert root.level == _consoles(root)[0].level == logging.DEBUG


def test_a_tab_opened_after_startup_adds_no_second_buffer_or_console_handler(monkeypatch):
    monkeypatch.setattr(auth, "_config", AuthConfig())
    with _server_root() as root:
        main.start_server_log(debug=False)
        printed = _printed(root)
        first, second = _tab(1), _tab(1)
        try:
            first._attach_root_logger_handler()
            second._attach_root_logger_handler()
            logging.getLogger("src.api.deps").warning("Unknown time zone 'Mars/Base'")
            events.user_logger("StartupCheck", 1).warning("Jira is not reachable")

            assert len(_buffer_handlers(root)) == 1
            assert len(_consoles(root)) == 1
            for line in ("Unknown time zone 'Mars/Base'", "Jira is not reachable"):
                assert _messages(1).count(line) == 1
                assert printed.getvalue().count(line) == 1
                # Each tab's live lines, as before.
                assert first.event_bus.seen.count(line) == second.event_bus.seen.count(line) == 1
        finally:
            first.detach_log_handlers()
            second.detach_log_handlers()


def _in_no_buffer(message: str) -> bool:
    return not any(line["message"] == message
                   for lines in events._RECENT_LOGS.values() for line in lines)


def test_with_several_users_the_console_prints_from_startup_and_no_buffer_takes_root_lines(
        monkeypatch):
    """Ticket 23: no NiceGUI tab has opened on the hosted server. A user
    logger's warning (its buffer handler stops Python's last-resort printing)
    and a module's reach the console once each; the root logger feeds no
    user's buffer."""
    monkeypatch.setattr(auth, "_config", CONFIG)
    key = _new_key()
    with _server_root() as root:
        main.start_server_log(debug=False)
        printed = _printed(root)

        logging.getLogger("src.api.deps").warning("Someone's unknown time zone")
        events.user_logger("StartupCheck", key).warning("Jira is not reachable")

        text = printed.getvalue()
        assert text.count("| WARNING  | src.api.deps :: Someone's unknown time zone") == 1
        assert text.count(f"| WARNING  | StartupCheck.user{key} :: Jira is not reachable") == 1
        assert _buffer_handlers(root) == []
        assert _in_no_buffer("Someone's unknown time zone")
        # The user logger's line enters its own user's buffer, once.
        assert _messages(key) == ["Jira is not reachable"]
        assert root.level == _consoles(root)[0].level == logging.INFO


def test_with_several_users_debug_mode_logs_from_startup_at_debug(monkeypatch):
    monkeypatch.setattr(auth, "_config", CONFIG)
    with _server_root() as root:
        main.start_server_log(debug=True)

        assert root.level == _consoles(root)[0].level == logging.DEBUG
        assert _buffer_handlers(root) == []


def test_with_several_users_a_tab_after_startup_adds_no_console_and_no_buffer(monkeypatch):
    monkeypatch.setattr(auth, "_config", CONFIG)
    key = _new_key()
    with _server_root() as root:
        main.start_server_log(debug=False)
        printed = _printed(root)

        tab = _tab(key)
        try:
            tab._attach_root_logger_handler()
            logging.getLogger("src.api.deps").warning("Someone's unknown time zone")
            events.user_logger("StartupCheck", key).warning("Jira is not reachable")

            assert len(_consoles(root)) == 1
            for line in ("Someone's unknown time zone", "Jira is not reachable"):
                assert printed.getvalue().count(line) == 1
            assert _buffer_handlers(root) == []
            assert _in_no_buffer("Someone's unknown time zone")
            assert _messages(key) == ["Jira is not reachable"]
        finally:
            tab.detach_log_handlers()
