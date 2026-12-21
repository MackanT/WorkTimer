"""src/clock.py — the one source of "now" for the user's calendar (v6 phase
0.3). Without a zone it returns what the standard library does; with the
user's zone (6.4.0), that zone's wall-clock time. Everything on the user's
calendar reads the time here, so freezing this one module freezes the app's
notion of now.

The page tests at the end freeze it with the user in Auckland, where it is
already tomorrow: the Time Tracker's Day and Week, its midnight refresh and a
form's default date are the user's, not the server's (spec D22, D23). They run
the app on a seeded throwaway database as user 1, like
tests/test_user_timezone.py.
"""

import asyncio
import logging
import re
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest
from nicegui import events, ui
from nicegui.storage import Storage

from _smoke import REAL_STORAGE, app_url, page_built  # noqa: F401
from src import clock, helpers
from src.pages import root

AUCKLAND = ZoneInfo("Pacific/Auckland")


def _ids(db, customer, project):
    df = db.get_data_input_list()
    row = df[(df.customer_name == customer) & (df.c_current == 1) & (df.project_name == project)]
    return int(row.iloc[0].customer_id), int(row.iloc[0].project_id)


def test_clock_returns_what_the_standard_library_does():
    before = datetime.now()
    now = clock.now_local()
    after = datetime.now()
    assert before <= now <= after
    assert now.tzinfo is None  # naive local time, as before

    assert clock.today_local() in {date.today(), date.today() - timedelta(days=1)}


class _FrozenDatetime(datetime):
    """datetime with now() fixed at 2026-03-01 11:30 UTC."""

    @classmethod
    def now(cls, tz=None):
        utc = datetime(2026, 3, 1, 11, 30, tzinfo=timezone.utc)
        return utc.replace(tzinfo=None) if tz is None else utc.astimezone(tz)


@pytest.mark.parametrize("zone, wall_clock", [
    ("Europe/Stockholm", datetime(2026, 3, 1, 12, 30)),
    ("America/New_York", datetime(2026, 3, 1, 6, 30)),
    ("Pacific/Auckland", datetime(2026, 3, 2, 0, 30)),  # already tomorrow there
])
def test_with_a_zone_the_clock_gives_that_zones_wall_clock_time(monkeypatch, zone, wall_clock):
    monkeypatch.setattr(clock, "datetime", _FrozenDatetime)

    now = clock.now_local(ZoneInfo(zone))
    assert now == wall_clock and now.tzinfo is None  # naive, like the server's
    assert clock.today_local(ZoneInfo(zone)) == wall_clock.date()


def test_without_a_zone_the_clock_is_the_servers(monkeypatch):
    monkeypatch.setattr(clock, "datetime", _FrozenDatetime)
    assert clock.now_local() == clock.now_local(None) == datetime(2026, 3, 1, 11, 30)


def test_the_zones_a_user_can_pick():
    names = clock.zone_names()
    assert list(names[:-1]) == sorted(names[:-1]) and names[-1] == "UTC"
    assert {clock.DEFAULT_ZONE, "America/New_York", "Pacific/Auckland"} <= set(names)
    assert not {"US/Eastern", "EST5EDT", "Etc/GMT+5", "localtime", "Factory"} & set(names)

    assert clock.user_zone("Pacific/Auckland") == ZoneInfo("Pacific/Auckland")
    for bad in ("Mars/Olympus", "US/Eastern", "", None, "../../etc/passwd"):
        with pytest.raises(ValueError, match="not a time zone"):
            clock.user_zone(bad)


# ── a typed end time in the repeated autumn hour (decision 45) ──────────────
#
# Sunday 25 October 2026 in Stockholm: 02:00–02:59 happens twice, first in
# summer time (+02:00, 00:00–00:59 UTC), then in winter time (+01:00,
# 01:00–01:59 UTC).

STOCKHOLM = ZoneInfo(clock.DEFAULT_ZONE)


def _utc(hour: int, minute: int, day: date = date(2026, 10, 25)) -> datetime:
    return datetime(day.year, day.month, day.day, hour, minute, tzinfo=timezone.utc)


@pytest.mark.parametrize("start, end, moment, minutes", [
    # Started 02:45 in the first pass: 02:30 is the second pass.
    (_utc(0, 45), datetime(2026, 10, 25, 2, 30), _utc(1, 30), 45),
    # Started 02:45 in the second pass: 02:50 is the second pass too.
    (_utc(1, 45), datetime(2026, 10, 25, 2, 50), _utc(1, 50), 5),
    # Started 02:15 in the first pass: 02:30 is the first pass, which wins.
    (_utc(0, 15), datetime(2026, 10, 25, 2, 30), _utc(0, 30), 15),
], ids=["second pass after a first-pass start", "second pass after a second-pass start",
        "the first pass wins"])
def test_a_typed_end_in_the_repeated_hour_is_read_after_its_start(start, end, moment, minutes):
    read = clock.end_instant(end, STOCKHOLM, start)

    assert read == moment and read.utcoffset() == timedelta(0)
    assert read - start == timedelta(minutes=minutes)


def test_an_end_before_its_start_in_both_passes_stays_before_it():
    """Started 03:10 (winter time, 02:10 UTC): 02:30 is before it either
    way, so the first pass is answered and the caller refuses it."""
    start = _utc(2, 10)

    read = clock.end_instant(datetime(2026, 10, 25, 2, 30), STOCKHOLM, start)

    assert read == _utc(0, 30) and read < start


@pytest.mark.parametrize("start, end, moment", [
    # An ordinary day: what the clock says, in winter time.
    (_utc(8, 0, date(2026, 3, 1)), datetime(2026, 3, 1, 10, 30), _utc(9, 30, date(2026, 3, 1))),
    # An end before its start on an ordinary day is still before it.
    (_utc(8, 0, date(2026, 3, 1)), datetime(2026, 3, 1, 8, 30), _utc(7, 30, date(2026, 3, 1))),
    # The spring change's skipped hour reads with the offset before it, as always:
    # 02:30 on 29 March is 01:30 UTC, also when the start is later.
    (_utc(1, 10, date(2026, 3, 29)), datetime(2026, 3, 29, 2, 30),
     _utc(1, 30, date(2026, 3, 29))),
    (_utc(1, 40, date(2026, 3, 29)), datetime(2026, 3, 29, 2, 30),
     _utc(1, 30, date(2026, 3, 29))),
], ids=["ordinary", "ordinary, before the start", "skipped hour", "skipped hour, before"])
def test_any_other_end_is_read_as_today(start, end, moment):
    assert clock.end_instant(end, STOCKHOLM, start) == moment
    # As before (fold 0). In UTC: Python never finds a gap's time equal to another zone's.
    assert moment == end.replace(tzinfo=STOCKHOLM).astimezone(timezone.utc)


def test_the_end_is_naive_and_the_start_aware():
    with pytest.raises(ValueError, match="naive"):
        clock.end_instant(_utc(1, 30), STOCKHOLM, _utc(0, 45))
    with pytest.raises(ValueError, match="aware"):
        clock.end_instant(datetime(2026, 10, 25, 2, 30), STOCKHOLM, datetime(2026, 10, 25, 2, 45))


# ── a typed start in the repeated autumn hour (decision 47) ─────────────────


@pytest.mark.parametrize("now, moment, ago", [
    # Now 02:40 in the second pass: 02:30's second pass was 10 minutes ago.
    (_utc(1, 40), _utc(1, 30), timedelta(minutes=10)),
    # Now 02:29 in the second pass: its second pass is 1 minute ahead, within the limit.
    (_utc(1, 29), _utc(1, 30), timedelta(minutes=-1)),
    # Now 02:50 in the first pass: the second pass would be 40 minutes ahead.
    (_utc(0, 50), _utc(0, 30), timedelta(minutes=20)),
], ids=["second pass, in the past", "second pass, a minute ahead", "first pass"])
def test_a_typed_start_in_the_repeated_hour_is_the_later_pass_up_to_now(now, moment, ago):
    read = clock.start_instant(datetime(2026, 10, 25, 2, 30), STOCKHOLM, now)

    assert read == moment and read.utcoffset() == timedelta(0)
    assert now - read == ago


def test_a_typed_start_ahead_in_both_passes_is_the_first():
    """Now 01:50, before the change (23:50 UTC): 02:30 is ahead either way,
    so the first pass is answered and the caller refuses it."""
    now = _utc(23, 50, date(2026, 10, 24))

    read = clock.start_instant(datetime(2026, 10, 25, 2, 30), STOCKHOLM, now)

    assert read == _utc(0, 30) and read - now > clock.AHEAD_LIMIT


@pytest.mark.parametrize("start, now, moment", [
    # An ordinary day: what the clock says, in winter time.
    (datetime(2026, 3, 1, 10, 30), _utc(11, 0, date(2026, 3, 1)),
     _utc(9, 30, date(2026, 3, 1))),
    # A start ahead of now on an ordinary day is still ahead, for the caller to refuse.
    (datetime(2026, 3, 1, 12, 30), _utc(11, 0, date(2026, 3, 1)),
     _utc(11, 30, date(2026, 3, 1))),
    # The spring change's skipped hour reads with the offset before it, as always.
    (datetime(2026, 3, 29, 2, 30), _utc(3, 0, date(2026, 3, 29)),
     _utc(1, 30, date(2026, 3, 29))),
], ids=["ordinary", "ordinary, ahead", "skipped hour"])
def test_any_other_start_is_read_as_today(start, now, moment):
    assert clock.start_instant(start, STOCKHOLM, now) == moment
    assert moment == start.replace(tzinfo=STOCKHOLM).astimezone(timezone.utc)  # fold 0


def test_the_start_is_naive_and_now_aware():
    assert clock.AHEAD_LIMIT == timedelta(minutes=2)
    with pytest.raises(ValueError, match="naive"):
        clock.start_instant(_utc(1, 30), STOCKHOLM, _utc(1, 40))
    with pytest.raises(ValueError, match="aware"):
        clock.start_instant(datetime(2026, 10, 25, 2, 30), STOCKHOLM,
                            datetime(2026, 10, 25, 2, 40))


@pytest.mark.postgres
def test_starting_and_stopping_a_timer_read_the_clock(db, monkeypatch):
    """The data layer asks the clock for now in the user's zone
    (clock.now_in, which clock.now_local(zone) also goes through)."""
    db.insert_customer("Acme", "2026-01-01", 1000)
    db.insert_project("Acme", "Build")
    cid, pid = _ids(db, "Acme", "Build")
    zones = []

    def at(wall_clock):
        def now_in(tz):
            zones.append(str(tz))
            return wall_clock
        return now_in

    monkeypatch.setattr(clock, "now_in", at(datetime(2026, 9, 1, 9, 0, 0)))
    db.insert_time_row(cid, pid)  # start
    monkeypatch.setattr(clock, "now_in", at(datetime(2026, 9, 1, 11, 30, 0)))
    db.insert_time_row(cid, pid)  # stop

    [entry] = db.get_completed_entries(cid, pid, 20260901, 20260901).to_dict("records")  # 1 Sept
    assert (entry["start_time"], entry["end_time"]) == ("2026-09-01 09:00:00", "2026-09-01 11:30:00")
    assert abs(entry["total_time"] - 2.5) < 1e-6
    assert zones == [clock.DEFAULT_ZONE] * 2  # the user's zone, not the server's


def test_date_presets_read_the_clock(monkeypatch):
    """The presets count from the date their caller reads off the clock, in
    the user's zone, and passes in (spec D38)."""
    monkeypatch.setattr(clock, "today_local", lambda zone: date(2026, 2, 14))  # a Saturday
    today = clock.today_local(ZoneInfo(clock.DEFAULT_ZONE))

    assert helpers.get_range_for("Day", today) == "2026-02-14 - 2026-02-14"
    assert helpers.get_range_for("Week", today) == "2026-02-09 - 2026-02-15"
    assert helpers.get_range_for("Month", today) == "2026-02-01 - 2026-02-28"
    assert helpers.get_range_for("Year", today) == "2026-01-01 - 2026-12-31"


# ── on a page: the user in Auckland, where it is already tomorrow ───────────
#
# _FrozenDatetime: the server's clock says Sunday 1 March 2026, 11:30 (UTC);
# in Auckland it is already Monday 2 March, 00:30.


def on_a_page(test):
    """A page test: the app on a simulated browser (NiceGUI's user fixture)."""
    for mark in (pytest.mark.module_under_test(root), pytest.mark.asyncio(loop_scope="module"),
                 pytest.mark.postgres):
        test = mark(test)
    return test


@pytest.fixture
def app_on_pg(app_url, tmp_path_factory, monkeypatch):
    """The app on the seeded database, offline, as user 1 — in Auckland, and
    back in Stockholm afterwards — with the clock frozen at _FrozenDatetime.
    Listed before `user`, so it runs before NiceGUI's fixtures reset storage."""
    from src.core import app as core_app
    from src.pg_connection import PgConfig, Pools
    from src.pg_database import PgDatabase
    from src.services import update_checker

    assert Storage.path.resolve() != REAL_STORAGE
    monkeypatch.setenv("DATABASE_URL", app_url)
    monkeypatch.setenv("DB_NAME", str(tmp_path_factory.mktemp("data") / "worktimer.db"))
    monkeypatch.setattr(core_app, "_config_loaders", {})
    monkeypatch.setattr(update_checker, "_fetch_latest_blocking", update_checker._current_version)

    async def offline(self):
        return False

    monkeypatch.setattr(core_app.AppCore, "_check_internet", offline)
    pools = Pools(PgConfig(app_url), max_size=1)
    db = PgDatabase(pools, logging.getLogger("clock.test"),
                    secrets_dir=str(tmp_path_factory.mktemp("clock")))
    db.set_user_timezone(AUCKLAND.key)
    monkeypatch.setattr(clock, "datetime", _FrozenDatetime)
    yield db
    db.set_user_timezone(clock.DEFAULT_ZONE)
    pools.close()


async def _open(user, path: str):
    """Open `path` as user 1 (no zone notice: the browser tells no zone);
    their AppCore."""
    from src.core import app as core_app

    user.javascript_rules[re.compile(r".*resolvedOptions\(\)\.timeZone")] = lambda _: None
    await user.open(path)
    await page_built()
    return core_app._app_cores[user.client.id]


async def _until(condition, what: str):
    for _ in range(200):
        if condition():
            return
        await asyncio.sleep(0.05)
    raise AssertionError(f"timed out waiting for {what}")


def _labelled(user, kind, label: str):
    [element] = [e for e in user.client.elements.values()
                 if isinstance(e, kind) and e.props.get("label") == label]
    return element


def _choose(user, radio, option: str) -> None:
    """Pick `option` as the browser does: an update:model-value event (to
    NiceGUI, update:modelValue) with its index, to every listener — the
    radio's own, then the page's."""
    arguments = events.GenericEventArguments(sender=radio, client=user.client,
                                             args=radio.options.index(option))
    with user.client:
        for listener in list(radio._event_listeners.values()):
            if listener.type == "update:modelValue":
                events.handle_event(listener.handler, arguments)


@on_a_page
async def test_the_time_trackers_day_and_week_are_the_users(app_on_pg, user, monkeypatch):
    """Day and Week on the Time Tracker are Auckland's — Monday 2 March and
    its week — not the server's Sunday 1 March, and the midnight refresh
    waits for Auckland's midnight."""
    from src.pages import time_tracking

    waits, real_wait = [], time_tracking._seconds_until_next

    def until_next(hour, now=None):
        waits.append((hour, now))
        return real_wait(hour, now)

    monkeypatch.setattr(time_tracking, "_seconds_until_next", until_next)

    core = await _open(user, "/time")
    assert core.timezone == AUCKLAND
    date_range = _labelled(user, ui.input, "Date range")
    assert date_range.value == "2026-03-02 - 2026-03-02"  # the server's day: 1 March

    [span] = [e for e in user.client.elements.values()
              if isinstance(e, ui.radio) and e.options == time_tracking.TIME_OPTIONS]
    _choose(user, span, "Week")
    await _until(lambda: date_range.value == "2026-03-02 - 2026-03-08",
                 "Auckland's week, Monday 2 to Sunday 8 March (the server's: 23 Feb – 1 March)")

    await _until(lambda: waits, "the midnight refresh's wait")
    assert waits[0] == (0, datetime(2026, 3, 2, 0, 30))  # Auckland's clock
    assert real_wait(*waits[0]) == 23.5 * 3600  # to Auckland's midnight, not the server's


@on_a_page
async def test_a_forms_default_date_is_the_users(app_on_pg, user):
    """The Customers dialog's date fields start on Auckland's 2 March, not
    the server's 1 March."""
    from src.pages.add_data import open_entity_dialog

    core = await _open(user, "/time")
    with user.client:
        await open_entity_dialog(core, "customer", "add")

    assert _labelled(user, ui.input, "Start Date").value == "2026-03-02"  # Add
    assert _labelled(user, ui.input, "Rate from").value == "2026-03-02"  # Update
