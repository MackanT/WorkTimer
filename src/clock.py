"""The app's one source of "now" for anything on the user's calendar.

Timer starts and stops, "today" defaults, date-range presets and stored
timestamps all read the time through here, so the move to UTC storage with
per-user local display (docs/v6_plan.md §4) is a change to this module and its
callers' intent — not a hunt through the codebase.

Each user has a time zone (``users.timezone``, 6.4.0). Calendar code passes it
in explicitly — ``clock.now_local(core.timezone)`` — and gets that zone's
wall-clock time, naive. There is no global or context variable holding a zone
(spec D23). The pages, the UI, the core and src/helpers.py always pass one
(tests/test_architecture.py); a helper that needs "today" gets the date or
the zone from its caller. Called without a zone, both functions still return
the server's local time, as before — left for what 6.4.0 keeps on the
server's clock (sync stamps, the importers). Technical timing — cache ages,
retry cooldowns, unique filenames, the 2 AM sync scheduler — deliberately
keeps using the standard library directly: "local" is the *user's* zone,
which is the wrong clock for server housekeeping.

Call as ``clock.now_local(zone)`` (module attribute), so tests can freeze time
by patching one name.
"""

from datetime import date, datetime, timedelta, timezone, tzinfo
from functools import cache
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError, available_timezones

# A new user's zone — the users.timezone column's default (migration 0001).
DEFAULT_ZONE = "Europe/Stockholm"

AHEAD_LIMIT = timedelta(minutes=2)
"""How far ahead of now a time may be: a device's clock (spec B6) and a start
from past time (decision 34), in the API (DEVICE_CLOCK_AHEAD) and NiceGUI
(decision 48) alike; the front end's AHEAD_MS (frontend/src/time/clock.ts)."""

# The IANA regions a user picks a zone from; the old aliases outside them
# (US/Eastern, Etc/GMT+5, EST5EDT, …) are left out of the list.
_REGIONS = frozenset({"Africa", "America", "Antarctica", "Arctic", "Asia", "Atlantic",
                      "Australia", "Europe", "Indian", "Pacific"})


def now_local(zone: tzinfo | None = None) -> datetime:
    """The current local date and time, naive: the wall-clock time in `zone`
    (the user's), or the server's clock without one."""
    if zone is None:
        return datetime.now()
    return now_in(zone)


def today_local(zone: tzinfo | None = None) -> date:
    """The current local date: the date in `zone` (the user's), or the
    server's without one."""
    if zone is None:
        return date.today()
    return now_in(zone).date()


def now_in(tz: tzinfo) -> datetime:
    """The current wall-clock time in `tz`, naive — "now" on the calendar of a
    user whose timezone is known (v6: users.timezone)."""
    return datetime.now(tz).replace(tzinfo=None)


def now_utc() -> datetime:
    """The current instant, timezone-aware in UTC — for how long something has
    run, which no zone may change (a running timer, 6.4.0 D25). Read through
    now_in, so a test freezing that freezes this too."""
    return now_in(timezone.utc).replace(tzinfo=timezone.utc)


def end_instant(end: datetime, zone: tzinfo, start: datetime) -> datetime:
    """The moment a typed end time stands for (decision 45): `end`, naive on
    the clock of `zone` (the user's), read after `start`, an aware moment.
    On the night the clocks go back, a time in the repeated hour is its
    first pass (fold 0) unless that is before `start`; then its second
    (fold 1), when that is a later moment not before `start`. Any other
    time reads as it always has: the first pass, and in the hour the spring
    change skips, with the offset before the change. The caller refuses an
    end the rule still puts before its start. Returned in UTC, so that no
    comparison or subtraction with a time in `zone` can drop its fold. The
    5.x importer keeps its own copy of the rule (src/importer_v5.py)."""
    if end.tzinfo is not None:
        raise ValueError("end is a naive time on the user's clock")
    if start.tzinfo is None:
        raise ValueError("start must be timezone-aware")
    first = end.replace(tzinfo=zone, fold=0).astimezone(timezone.utc)
    second = end.replace(tzinfo=zone, fold=1).astimezone(timezone.utc)
    if first < start and second > first and second >= start:
        return second
    return first


def start_instant(start: datetime, zone: tzinfo, now: datetime) -> datetime:
    """The moment a typed start stands for (decision 47): `start`, naive on
    the clock of `zone` (the user's), read at `now`, an aware moment. On the
    night the clocks go back, a time in the repeated hour is its second pass
    (fold 1), the later of its two, when that is not more than AHEAD_LIMIT
    ahead of `now`; else its first (fold 0). Any other time reads as it
    always has: the first pass, and in the hour the spring change skips,
    with the offset before the change. The caller refuses a start the rule
    still puts more than AHEAD_LIMIT ahead of `now`. Returned in UTC, as
    end_instant's. A typed end is read by end_instant, after its start."""
    if start.tzinfo is not None:
        raise ValueError("start is a naive time on the user's clock")
    if now.tzinfo is None:
        raise ValueError("now must be timezone-aware")
    first = start.replace(tzinfo=zone, fold=0).astimezone(timezone.utc)
    second = start.replace(tzinfo=zone, fold=1).astimezone(timezone.utc)
    if second > first and second - now <= AHEAD_LIMIT:
        return second
    return first


@cache
def zone_names() -> tuple[str, ...]:
    """The time zones a user can pick, sorted: every IANA Region/City zone,
    and UTC."""
    return tuple(sorted(name for name in available_timezones()
                        if name.split("/", 1)[0] in _REGIONS)) + ("UTC",)


def user_zone(name) -> ZoneInfo:
    """`name` as a zone a user can have; ValueError for anything else — an
    unknown name, or one outside zone_names()."""
    if not isinstance(name, str) or name not in zone_names():
        raise ValueError(f"'{name}' is not a time zone (pick one like Europe/Stockholm)")
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        raise ValueError(f"'{name}' is not a time zone (pick one like Europe/Stockholm)") from None


def offer_browser_zone(own_zone: str, browser_zone, kept, offered) -> bool:
    """Whether to offer switching to the browser's zone (spec D21): the browser
    reports a zone the user could pick (`offered`), it isn't the user's own
    (`own_zone`, a name), and the user hasn't chosen "Keep" while in it
    (`kept`)."""
    return (isinstance(browser_zone, str) and browser_zone != own_zone
            and browser_zone not in (kept or ()) and browser_zone in offered)
