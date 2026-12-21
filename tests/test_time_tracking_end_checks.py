"""NiceGUI's Time Tracker and an end before its start (spec next-ui-build-3,
ticket 11; decisions 45 and 46), or a start in the future (ticket 12;
decision 48).

The stop dialog, Add time entry and Manage entries' edit no longer compare
times as text: the data layer judges them and refuses an end before the
start, and the page shows its message as a warning. The dialog (or the edit)
stays open, nothing is written and no ERROR is logged; Start from past time
does the same with a start more than 2 minutes ahead. A time typed in the
hour the autumn change repeats is read after its start and saved: on Sunday
25 October 2026 Stockholm's 02:00–02:59 comes twice, first in summer time
(00:00–00:59 UTC), then in winter time (01:00–01:59 UTC).

The app runs on a seeded throwaway database as user 1, as in
tests/test_smoke_pages_pg.py (tests/_smoke.py); each test adds a customer and
a project of its own. The page logs through `core.logger`, which does not
propagate to the root logger the user fixture watches, so each test counts
that logger's ERRORs itself.
"""

import asyncio
import logging
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest

psycopg = pytest.importorskip("psycopg")
from nicegui import ui  # noqa: E402
from nicegui.testing import User  # noqa: E402
from nicegui.testing.user_interaction import UserInteraction  # noqa: E402
from nicegui.testing.user_notify import UserNotify  # noqa: E402

from src import clock  # noqa: E402
from src.core import app as core_app  # noqa: E402
from src.pages import root  # noqa: E402
from src.pg_connection import PgConfig, Pools  # noqa: E402
from src.pg_database import (  # noqa: E402
    END_BEFORE_START,
    START_IN_THE_FUTURE,
    STOP_BEFORE_START,
    PgDatabase,
)

from _smoke import app_url, isolated_app, page_built, readonly_url  # noqa: E402, F401

pytestmark = [pytest.mark.module_under_test(root), pytest.mark.asyncio(loop_scope="module"),
              pytest.mark.postgres]


class _Notifications(UserNotify):
    """The simulated user's notifications, with each one's type."""

    def __init__(self) -> None:
        super().__init__()
        self.typed: list[tuple[str, str | None]] = []

    def __call__(self, message: str, **kwargs) -> None:
        super().__call__(message, **kwargs)
        self.typed.append((message, kwargs.get("type")))


class _Errors(logging.Handler):
    """The ERRORs a logger logs."""

    def __init__(self) -> None:
        super().__init__(logging.ERROR)
        self.records: list[logging.LogRecord] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.records.append(record)


@pytest.fixture
def data(app_url, tmp_path):
    """User 1's data layer on the seeded database, for each test's own data."""
    pools = Pools(PgConfig(app_url), max_size=1)
    yield PgDatabase(pools, logging.getLogger("end_checks.seed"), secrets_dir=str(tmp_path))
    pools.close()


def _add_project(data, customer: str, project: str) -> tuple[int, int]:
    data.insert_customer(customer, "2026-01-01", 1000)
    data.insert_project(customer, project)
    row = data.get_data_input_list().query("project_name == @project").iloc[0]
    return int(row.customer_id), int(row.project_id)


def _entries(data, project_id: int) -> list[dict]:
    """The project's entries: start and end in UTC, hours."""
    df = data.fetch_query(
        """
        select to_char(started_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as started,
               to_char(ended_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as ended,
               duration_hours::float8 as hours
        from time_entries where fk_project = %s and deleted_at is null
        order by key_time_entry
        """, (project_id,))
    return df.to_dict("records")


async def _open_time(user: User):
    """The Time Tracker as user 1, the notifications kept with their types
    and the page's ERRORs counted; (its AppCore, the ERRORs)."""
    user.notify = _Notifications()
    await user.open("/time")
    await page_built()
    core = core_app._app_cores[user.client.id]
    errors = _Errors()
    core.logger.addHandler(errors)
    return core, errors


async def _until(condition, what: str):
    for _ in range(200):
        if condition():
            return
        await asyncio.sleep(0.05)
    raise AssertionError(f"timed out waiting for {what}")


def _click(user: User, element) -> None:
    UserInteraction(user, {element}, None).click()


def _inputs(user: User, label: str) -> list:
    return [e for e in user.client.elements.values()
            if isinstance(e, ui.input) and e.props.get("label") == label]


def _button(container, text: str):
    return next(e for e in container.descendants()
                if isinstance(e, ui.button) and e.text == text)


def _menu_item(user: User, text: str, project: str):
    """`text` in the context menu of `project`'s row."""

    def in_row(item) -> bool:
        menu = next((a for a in item.ancestors() if isinstance(a, ui.context_menu)), None)
        return menu is not None and any(isinstance(d, ui.label) and d.text == project
                                        for d in menu.parent_slot.parent.descendants())

    [item] = [e for e in user.client.elements.values()
              if isinstance(e, ui.menu_item) and in_row(e)
              and any(getattr(d, "text", None) == text for d in e.descendants())]
    return item


async def test_the_stop_dialog_warns_of_a_stop_before_the_start_and_stays_open(
        user: User, data):
    cid, pid = _add_project(data, "Stop AB", "Night")
    # Started in the first pass: 00:45 UTC. (A typed 02:45 is the later pass up
    # to now, decision 47: the second, by now.)
    data.start_timer(pid, datetime(2026, 10, 25, 0, 45, tzinfo=timezone.utc))
    core, errors = await _open_time(user)

    with user.client:  # the command palette's stop, on the Time page
        user.client.storage["palette_stop"] = [cid, pid]
        core.event_bus.emit("palette_stop_timer")
    await _until(lambda: _inputs(user, "Stop time"), "the stop dialog")
    [stop] = _inputs(user, "Stop time")
    dialog = next(a for a in stop.ancestors() if isinstance(a, ui.dialog))
    card = next(a for a in stop.ancestors() if isinstance(a, ui.card))
    [show_stop_time] = [e for e in card.descendants()
                        if isinstance(e, ui.button) and e.props.get("icon") == "schedule"]
    _click(user, show_stop_time)
    with user.client:
        stop.value = "2026-10-24 23:00"
    _click(user, _button(card, "Save"))

    await _until(lambda: (STOP_BEFORE_START, "warning") in user.notify.typed, "the warning")
    await asyncio.sleep(0.3)  # time to close, were it to
    assert dialog.value
    assert _entries(data, pid) == [{"started": "2026-10-25 00:45", "ended": None,
                                    "hours": None}]  # still running, nothing written

    # 02:30 is before 02:45 in the first pass: the second pass, 45 minutes later.
    with user.client:
        stop.value = "2026-10-25 02:30"
    _click(user, _button(card, "Save"))

    await _until(lambda: not dialog.value, "the dialog closing")
    assert _entries(data, pid) == [{"started": "2026-10-25 00:45", "ended": "2026-10-25 01:30",
                                    "hours": 0.75}]
    assert "Entry saved successfully!" in user.notify.messages
    assert errors.records == []


async def test_add_time_entry_warns_of_an_end_before_the_start_and_stays_open(user: User, data):
    _, pid = _add_project(data, "Add AB", "Evening")
    _, errors = await _open_time(user)

    _click(user, _menu_item(user, "Add time entry", "Evening"))
    await _until(lambda: _inputs(user, "End time"), "the Add time entry dialog")
    [start] = _inputs(user, "Start time")
    [end] = _inputs(user, "End time")
    dialog = next(a for a in end.ancestors() if isinstance(a, ui.dialog))
    card = next(a for a in end.ancestors() if isinstance(a, ui.card))
    with user.client:
        start.value, end.value = "2026-09-01 10:00", "2026-09-01 09:00"
    _click(user, _button(card, "Save"))

    await _until(lambda: (END_BEFORE_START, "warning") in user.notify.typed, "the warning")
    await asyncio.sleep(0.3)
    assert dialog.value
    assert _entries(data, pid) == []

    # The start is typed too: its first pass. 02:30 is then the second pass.
    with user.client:
        start.value, end.value = "2026-10-25 02:45", "2026-10-25 02:30"
    _click(user, _button(card, "Save"))

    await _until(lambda: not dialog.value, "the dialog closing")
    assert _entries(data, pid) == [{"started": "2026-10-25 00:45", "ended": "2026-10-25 01:30",
                                    "hours": 0.75}]
    assert "Time entry added!" in user.notify.messages
    assert errors.records == []


async def test_the_entry_edit_warns_of_an_end_before_the_start_and_stays_open(user: User, data):
    cid, pid = _add_project(data, "Edit AB", "Late")
    today = clock.today_local(ZoneInfo(clock.DEFAULT_ZONE))  # the Day the page lists
    data.insert_manual_time_row(cid, pid, f"{today} 00:00", f"{today} 00:30",
                                comment="Fix the times")
    before = _entries(data, pid)
    _, errors = await _open_time(user)

    _click(user, _menu_item(user, "Manage entries", "Late"))

    def edit_button():
        return [e for label in user.client.elements.values()
                if isinstance(label, ui.label) and label.text == "Fix the times"
                for e in label.parent_slot.parent.descendants()
                if isinstance(e, ui.button) and e.props.get("icon") == "edit"]

    await _until(edit_button, "the entry in the list")
    _click(user, edit_button()[0])

    def comment():
        return [e for e in user.client.elements.values()
                if isinstance(e, ui.textarea) and e.value == "Fix the times"]

    await _until(comment, "the edit row")
    row = next(a for a in comment()[0].ancestors() if isinstance(a, ui.column))
    start, end = [e for e in row.descendants()
                  if isinstance(e, ui.input) and not isinstance(e, ui.textarea)]
    with user.client:
        start.value, end.value = f"{today} 00:30", f"{today} 00:00"
    _click(user, _button(row, "Save"))

    await _until(lambda: (END_BEFORE_START, "warning") in user.notify.typed, "the warning")
    await asyncio.sleep(0.3)
    assert not start.is_deleted and not end.is_deleted  # the edit stays in place
    assert _entries(data, pid) == before

    with user.client:
        start.value, end.value = "2026-10-25 02:45", "2026-10-25 02:30"
    _click(user, _button(row, "Save"))

    await _until(lambda: "Entry updated" in user.notify.messages, "the edit saved")
    assert _entries(data, pid) == [{"started": "2026-10-25 00:45", "ended": "2026-10-25 01:30",
                                    "hours": 0.75}]
    assert errors.records == []


async def test_the_start_dialog_warns_of_a_start_in_the_future_and_stays_open(user: User,
                                                                             data):
    """Start from past time and a start more than 2 minutes ahead (spec
    next-ui-build-3, ticket 12; decision 48): the data layer refuses it with
    the API's message, the page shows it as a warning, and the dialog stays
    open. Times are typed on user 1's clock, minutes only, as the field
    takes them."""
    _, pid = _add_project(data, "Start AB", "Morning")
    zone = ZoneInfo(clock.DEFAULT_ZONE)
    now = clock.now_in(zone).replace(second=0, microsecond=0)
    _, errors = await _open_time(user)

    _click(user, _menu_item(user, "Start from past time", "Morning"))
    await _until(lambda: _inputs(user, "Start time"), "the start dialog")
    [start] = _inputs(user, "Start time")
    dialog = next(a for a in start.ancestors() if isinstance(a, ui.dialog))
    card = next(a for a in start.ancestors() if isinstance(a, ui.card))
    with user.client:
        start.value = f"{now + timedelta(minutes=10):%Y-%m-%d %H:%M}"
    _click(user, _button(card, "Start"))

    await _until(lambda: (START_IN_THE_FUTURE, "warning") in user.notify.typed, "the warning")
    await asyncio.sleep(0.3)  # time to close, were it to
    assert dialog.value
    assert _entries(data, pid) == []  # nothing started

    typed = now - timedelta(minutes=30)
    with user.client:
        start.value = f"{typed:%Y-%m-%d %H:%M}"
    _click(user, _button(card, "Start"))

    await _until(lambda: not dialog.value, "the dialog closing")
    started = clock.start_instant(typed, zone, clock.now_utc())  # the pass the data layer reads
    assert _entries(data, pid) == [{"started": f"{started:%Y-%m-%d %H:%M}", "ended": None,
                                    "hours": None}]
    assert "Timer started!" in user.notify.messages
    assert errors.records == []
