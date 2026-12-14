"""src/clock.py — the one source of "now" for the user's calendar (v6 phase
0.3). Without a zone it returns what the standard library does; with the
user's zone (6.4.0), that zone's wall-clock time. Everything on the user's
calendar reads the time here, so freezing this one module freezes the app's
notion of now."""

from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest

from src import clock, helpers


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
    monkeypatch.setattr(clock, "today_local", lambda: date(2026, 2, 14))  # a Saturday

    assert helpers.get_range_for("Day") == "2026-02-14 - 2026-02-14"
    assert helpers.get_range_for("Week") == "2026-02-09 - 2026-02-15"
    assert helpers.get_range_for("Month") == "2026-02-01 - 2026-02-28"
    assert helpers.get_range_for("Year") == "2026-01-01 - 2026-12-31"
