"""NiceGUI's Log page fixes.

- The "j" test line (spec next-ui-build-5 D15 fix 7; decision 53 Q10) is gone
  with its keyboard handler, src/ui/keyboard_handlers.py, which the Time
  Tracker, the Query Editor and the Log page called. These fail if anything
  under src/ brings it back: the module, its function, its message, or a key
  handler that answers "j".
- The user's clock (spec next-ui-build-6 D6; decision 55 Q2): the page shows
  its lines' times, and names its download, on the user's clock
  (core.timezone), not the server's. The page tests run the app as user 1 on
  tests/_smoke.py's seeded Postgres database, with the server's clock in
  Tokyo and the user in New York.
- New lines (spec next-ui-build-6 D6, mid-build Q14): a line logged while
  the page is open shows on it, as a loaded line does and only when it
  matches the filter, and never twice.
- Repeats (next-ui-build-6 ticket 19): a line's time has whole seconds only,
  so two identical lines in the same second share a key. A live line is
  skipped only as the live copy of a line the history has just shown (one
  count each); a repeat shows, and after Clear Log every live line shows.
"""

import ast
import logging
import os
import re
import time
from datetime import datetime, timezone
from pathlib import Path

import pytest

from _smoke import app_url, readonly_url  # noqa: F401  (the page tests' database)

SRC = Path(__file__).resolve().parents[1] / "src"

# What the handler was named and wrote into the user's log (6.8.0).
HANDLER_MODULE = "keyboard_handlers"
HANDLER = "setup_debug_keyboard_handlers"
MESSAGES = ("This is a test log message", "triggered by 'j' key")

# The handler as 6.8.0 shipped it, for the guards' own test.
REMOVED_HANDLER = '''
from nicegui import ui
from nicegui.events import KeyEventArguments


def setup_debug_keyboard_handlers(core):
    def handle_key(e: KeyEventArguments):
        if e.key == "j" and not e.action.repeat:
            if e.action.keyup:
                core.logger.info("This is a test log message triggered by 'j' key")

    ui.keyboard(on_key=handle_key)
'''


def _sources():
    """(path under src/, text) of every source file under src/."""
    for path in sorted(SRC.rglob("*")):
        if path.is_file() and "__pycache__" not in path.parts:
            yield path.relative_to(SRC).as_posix(), path.read_text("utf-8", errors="replace")


def _named(text: str) -> list[str]:
    """The handler's module, its function and its message, as `text` names them."""
    found = [name for name in (HANDLER_MODULE, HANDLER) if name in text]
    return found + [m for m in MESSAGES if m.lower() in text.lower()]


def _is_j(node) -> bool:
    """`node` is the text "j" (either case), or a tuple, list or set holding it."""
    if isinstance(node, ast.Constant):
        return isinstance(node.value, str) and node.value.lower() == "j"
    return isinstance(node, (ast.Tuple, ast.List, ast.Set)) and any(map(_is_j, node.elts))


def _is_key(node) -> bool:
    """`node` reads a key event's key: `<e>.key` or `<e>.key.name`."""
    if isinstance(node, ast.Attribute) and node.attr == "name":
        node = node.value
    return isinstance(node, ast.Attribute) and node.attr == "key"


def _j_handlers(text: str) -> list[int]:
    """Lines where `text` compares a key event's key with "j"."""
    return [node.lineno for node in ast.walk(ast.parse(text))
            if isinstance(node, ast.Compare)
            and any(map(_is_key, [node.left, *node.comparators]))
            and any(map(_is_j, [node.left, *node.comparators]))]


def test_the_keyboard_handler_module_is_gone():
    assert not (SRC / "ui" / f"{HANDLER_MODULE}.py").exists()
    assert not list(SRC.rglob(f"{HANDLER_MODULE}.py"))


def test_no_source_names_the_handler_or_its_test_message():
    offenders = [f"src/{rel}: {', '.join(names)}"
                 for rel, text in _sources() if (names := _named(text))]
    assert not offenders, "The Log page's \"j\" test line is back:\n" + "\n".join(offenders)


def test_no_key_handler_answers_j():
    offenders = [f"src/{rel}:{line}" for rel, text in _sources() if rel.endswith(".py")
                 for line in _j_handlers(text)]
    assert not offenders, "A key handler answers \"j\" again:\n" + "\n".join(offenders)


def test_the_guards_recognise_the_removed_handler():
    assert _named(REMOVED_HANDLER) == [HANDLER_MODULE, HANDLER, *MESSAGES]
    assert _named("from ..ui.keyboard_handlers import x") == [HANDLER_MODULE]
    assert _j_handlers(REMOVED_HANDLER) == [8]
    for answers_j in ('if "j" == e.key: pass', "if e.key.name == 'J': pass",
                      "if e.key in ('j', 'k'): pass"):
        assert _j_handlers(answers_j) == [1], answers_j
    # The handlers src/ keeps: Ctrl+K, F5, Ctrl+Enter and Escape.
    for other in ('if e.modifiers.ctrl and e.key == "k": pass', "if e.key.f5: pass",
                  'if e.key == "Escape": pass', 'if key == "j": pass'):
        assert _j_handlers(other) == [], other


# ── the Log page on the user's clock (next-ui-build-6 D6) ───────────────────

# A line logged at 00:30 UTC: 09:30 on the server's clock in Tokyo (UTC+9),
# and 19:30 the day before in New York (UTC-5 in March, before its DST).
AT = datetime(2026, 3, 4, 0, 30, tzinfo=timezone.utc)
SERVER_TIME = "2026-03-04 09:30:00"
USER_TIME = "2026-03-03 19:30:00"
USER_ZONE = "America/New_York"


def on_a_page(test):
    """A page test: the app on a simulated browser (NiceGUI's user fixture).
    The guards above need neither the app nor a database."""
    from src.pages import root

    for mark in (pytest.mark.module_under_test(root), pytest.mark.asyncio(loop_scope="module"),
                 pytest.mark.postgres):
        test = mark(test)
    return test


@pytest.fixture
def server_in_tokyo():
    """The server's own clock (what a log record's local text is written on)
    in Tokyo, UTC+9, and back afterwards."""
    if not hasattr(time, "tzset"):
        pytest.skip("sets the server's zone with time.tzset (Unix only)")
    before = os.environ.get("TZ")
    os.environ["TZ"] = "Asia/Tokyo"
    time.tzset()
    try:
        assert datetime.fromtimestamp(AT.timestamp()).strftime("%Y-%m-%d %H:%M:%S") == SERVER_TIME
        yield
    finally:
        if before is None:
            os.environ.pop("TZ", None)
        else:
            os.environ["TZ"] = before
        time.tzset()


@pytest.fixture
def log_app(app_url, readonly_url, tmp_path_factory, monkeypatch):  # noqa: F811
    """The app on the seeded database, offline, as user 1 in New York, with an
    empty log buffer: tests/_smoke.py's isolated_app, for these tests only.
    Listed before `user`, so it runs before NiceGUI's fixtures reset storage."""
    from nicegui.storage import Storage

    from _smoke import REAL_STORAGE
    from src.core import app as core_app
    from src.core import events
    from src.pg_connection import PgConfig, Pools
    from src.pg_database import PgDatabase
    from src.services import update_checker

    assert Storage.path.resolve() != REAL_STORAGE
    monkeypatch.setenv("DATABASE_URL", app_url)
    monkeypatch.setenv("DATABASE_URL_READONLY", readonly_url)
    monkeypatch.setenv("DB_NAME", str(tmp_path_factory.mktemp("data") / "worktimer.db"))
    monkeypatch.setattr(core_app, "_config_loaders", {})
    monkeypatch.setattr(update_checker, "_fetch_latest_blocking", update_checker._current_version)
    monkeypatch.setattr(events, "_RECENT_LOGS", {})

    async def offline(self):
        return False  # skips tracker initialisation, which would need network

    monkeypatch.setattr(core_app.AppCore, "_check_internet", offline)
    quiet = logging.getLogger("log_page.zone")
    quiet.handlers, quiet.propagate = [logging.NullHandler()], False
    pools = Pools(PgConfig(app_url), max_size=1)
    db = PgDatabase(pools, quiet, secrets_dir=str(tmp_path_factory.mktemp("zone")))
    before = db.get_user_timezone()
    db.set_user_timezone(USER_ZONE)
    try:
        yield
    finally:
        db.set_user_timezone(before)
        pools.close()


def _record(message: str, name: str, level: int = logging.INFO) -> logging.LogRecord:
    """A record of the logger `name`, made at AT."""
    record = logging.LogRecord(name, level, __file__, 0, message, (), None)
    record.created = AT.timestamp()
    return record


async def _open_log(user):
    from _smoke import page_built
    from src.core import app as core_app

    user.javascript_rules[re.compile(r".*resolvedOptions\(\)\.timeZone")] = lambda _: None
    await user.open("/log")
    await page_built()
    core = core_app._app_cores[user.client.id]
    assert core.timezone.key == USER_ZONE
    return core


@on_a_page
async def test_the_logs_lines_and_its_download_are_on_the_users_clock(
        log_app, server_in_tokyo, user, monkeypatch):
    from nicegui import ui

    from src import clock
    from src.core import events
    from src.pg_connection import LOCAL_USER

    # In the user's buffer before the page opens: the page's history.
    events.UserLogHandler(LOCAL_USER).emit(_record("Acme saved", "Database.user1"))
    [stored] = [i for i in events.get_recent_logs(LOCAL_USER) if i["message"] == "Acme saved"]
    assert stored["timestamp"] == SERVER_TIME  # the server's clock, as events.py keeps it

    await _open_log(user)

    await user.should_see(f"{USER_TIME} | INFO     | Database  :: Acme saved")
    await user.should_not_see(SERVER_TIME)

    # Saved at AT: the name and the lines on the user's clock too.
    monkeypatch.setattr(clock, "now_local",
                        lambda zone=None: AT.astimezone(zone).replace(tzinfo=None))
    user.find(kind=ui.button, content="Save to File").click()
    download = await user.download.next()
    await user.should_see("Log saved to worktimer_log_20260303_193000.txt")
    await user.should_not_see("worktimer_log_20260304_093000.txt")  # the server's clock
    lines = download.content.decode("utf-8").splitlines()
    assert f"{USER_TIME} | INFO     | Database  :: Acme saved" in lines
    assert not [line for line in lines if SERVER_TIME in line]


# ── new lines while the Log is open (next-ui-build-6 D6, mid-build Q14) ─────


def _lines(user, text: str) -> list:
    """The Log page's lines that read exactly `text`."""
    from nicegui import ui

    [log] = user.find(kind=ui.log).elements
    return [line for line in log.default_slot.children if line.text == text]


def _filter_by(user, source: str) -> None:
    """Pick `source` in "Filter by Source" as the browser does: an
    update:model-value event (to NiceGUI, update:modelValue) with its option,
    to every listener — the select's own, then the page's."""
    from nicegui import events, ui

    [select] = user.find(kind=ui.select, content="Filter by Source").elements
    arguments = events.GenericEventArguments(
        sender=select, client=user.client,
        args={"value": select.options.index(source), "label": source})
    with user.client:
        for listener in list(select._event_listeners.values()):
            if listener.type == "update:modelValue":
                events.handle_event(listener.handler, arguments)


@on_a_page
async def test_a_line_logged_while_the_log_is_open_shows_on_the_users_clock(
        log_app, server_in_tokyo, user):
    from src.core import events
    from src.pg_connection import LOCAL_USER

    events.UserLogHandler(LOCAL_USER).emit(
        _record("Acme saved", "Database.user1", logging.WARNING))
    core = await _open_log(user)
    [loaded] = _lines(user, f"{USER_TIME} | WARNING  | Database  :: Acme saved")

    # Through the tab's logger: its EventBusLogHandler hands the line to the
    # event bus, which runs the page's handler in a task of its own, outside
    # every NiceGUI slot.
    core.logger.handle(_record("Invoice sent", core.logger.name, logging.WARNING))
    line = f"{USER_TIME} | WARNING  | AppCore   :: Invoice sent"
    await user.should_see(line)
    [live] = _lines(user, line)
    assert list(live.classes) == list(loaded.classes) == ["text-orange"]  # its colour
    await user.should_not_see(SERVER_TIME)


@on_a_page
async def test_a_new_line_shows_only_when_it_matches_the_filter_and_once(
        log_app, server_in_tokyo, user):
    core = await _open_log(user)
    database = logging.getLogger(f"Database.user{core.user_key}")
    invoice = f"{USER_TIME} | INFO     | AppCore   :: Invoice sent"
    saved = f"{USER_TIME} | INFO     | Database  :: Acme saved"

    # The event bus runs its handlers in order: once the later line shows,
    # the earlier one was handled too.
    _filter_by(user, "Database")
    core.logger.handle(_record("Invoice sent", core.logger.name))
    database.handle(_record("Acme saved", database.name))
    await user.should_see(saved)
    assert not _lines(user, invoice)
    assert len(_lines(user, saved)) == 1

    # Lines pushed live are not pushed again when the filter changes: the
    # history goes into a cleared log.
    _filter_by(user, "All")
    await user.should_see(invoice)
    assert len(_lines(user, invoice)) == len(_lines(user, saved)) == 1

    # A line logged just before the filter changes is in the history already
    # when its live push comes: it is shown once.
    core.logger.handle(_record("Report sent", core.logger.name))
    _filter_by(user, "AppCore")
    core.logger.handle(_record("Reminder sent", core.logger.name))
    await user.should_see(f"{USER_TIME} | INFO     | AppCore   :: Reminder sent")
    assert len(_lines(user, f"{USER_TIME} | INFO     | AppCore   :: Report sent")) == 1
    assert len(_lines(user, invoice)) == 1
    assert not _lines(user, saved)


@on_a_page
async def test_two_identical_lines_in_the_same_second_both_show(
        log_app, server_in_tokyo, user):
    core = await _open_log(user)
    fetched = f"{USER_TIME} | INFO     | AppCore   :: Fetched 0 work items"

    # Both made at AT: the same (timestamp, logger, message), two lines.
    for _ in range(2):
        core.logger.handle(_record("Fetched 0 work items", core.logger.name))
    core.logger.handle(_record("Invoice sent", core.logger.name))
    await user.should_see(f"{USER_TIME} | INFO     | AppCore   :: Invoice sent")
    assert len(_lines(user, fetched)) == 2

    # The history holds both, and shows both (the tab's own buffer's copies
    # of them are not shown a second time).
    _filter_by(user, "AppCore")
    assert len(_lines(user, fetched)) == 2


@on_a_page
async def test_a_line_in_the_history_and_then_arriving_live_shows_once(
        log_app, server_in_tokyo, user):
    core = await _open_log(user)
    report = f"{USER_TIME} | INFO     | AppCore   :: Report sent"

    # Logged just before the filter changes: the history shows it, and its
    # live copy, which comes after, is skipped.
    core.logger.handle(_record("Report sent", core.logger.name))
    _filter_by(user, "AppCore")
    core.logger.handle(_record("Reminder sent", core.logger.name))
    await user.should_see(f"{USER_TIME} | INFO     | AppCore   :: Reminder sent")
    assert len(_lines(user, report)) == 1

    # That live copy took the history's count: the same line again, in the
    # same second, is a new line and shows.
    core.logger.handle(_record("Report sent", core.logger.name))
    core.logger.handle(_record("Invoice sent", core.logger.name))
    await user.should_see(f"{USER_TIME} | INFO     | AppCore   :: Invoice sent")
    assert len(_lines(user, report)) == 2


@on_a_page
async def test_after_clear_log_a_line_shown_before_shows_again(
        log_app, server_in_tokyo, user):
    from nicegui import ui

    from src.core import events
    from src.pg_connection import LOCAL_USER

    # In the user's buffer only, so no live copy of it ever comes: the
    # history's count for its key stays until Clear Log.
    events.UserLogHandler(LOCAL_USER).emit(_record("Acme saved", "Database.user1"))
    core = await _open_log(user)
    saved = f"{USER_TIME} | INFO     | Database  :: Acme saved"
    assert len(_lines(user, saved)) == 1

    user.find(kind=ui.button, content="Clear Log").click()
    await user.should_see("--- Log cleared ---")
    assert not _lines(user, saved)

    database = logging.getLogger(f"Database.user{core.user_key}")
    database.handle(_record("Acme saved", database.name))
    await user.should_see(saved)
    [log] = user.find(kind=ui.log).elements
    texts = [line.text for line in log.default_slot.children]
    assert texts[0] == "--- Log cleared ---"
    assert texts.count(saved) == 1


@on_a_page
async def test_a_new_line_for_a_log_page_left_is_skipped_silently(
        log_app, server_in_tokyo, user, caplog):
    import asyncio

    from nicegui import ui

    core = await _open_log(user)
    [log] = user.find(kind=ui.log).elements
    with user.client:
        log.delete()  # what leaving the page in the shell does to it
    assert log.is_deleted

    core.logger.handle(_record("Invoice sent", core.logger.name))
    for _ in range(5):
        await asyncio.sleep(0.02)  # the event bus's task runs
    assert not [line for line in log.default_slot.children if "Invoice sent" in line.text]
    assert "Error in handler" not in caplog.text


def test_a_lines_time_is_on_the_given_zone_from_either_kind_of_line(server_in_tokyo):
    """A line of the user's buffer carries its moment; a tab's own line (its
    log_buffer, and a live line's event) only the server's clock as text."""
    from zoneinfo import ZoneInfo

    from src.pages.log import line_text, line_time

    zone = ZoneInfo(USER_ZONE)
    buffered = {"time": AT, "timestamp": SERVER_TIME, "level": "INFO", "logger": "Database",
                "message": "Acme saved"}
    live = {"timestamp": SERVER_TIME, "level": "WARNING", "logger": "DevOps",
            "message": "Slow"}
    assert line_time(buffered, zone) == USER_TIME
    assert line_time(live, zone) == USER_TIME  # read on the server's clock (Tokyo)
    assert line_time({"timestamp": "soon"}, zone) == "soon"
    assert line_text(live, zone) == f"{USER_TIME} | WARNING  | DevOps    :: Slow"
