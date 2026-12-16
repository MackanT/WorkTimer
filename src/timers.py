"""Timers left running (6.4.0, spec D24, D25): which running timers are past
the user's limit and which warnings are due — plain logic, no UI, so the shell
(src/pages/root.py) only shows the result and the check is tested on its own.

A timer's run time is measured from its absolute start (the data layer's
``start_epoch``) to the current instant, so it is the same in every tab, even
one whose zone (``core.timezone``) is stale because the user changed it in
another tab. The "running since yesterday" check converts that start into the
zone it compares with, so the start's date and "today" come from one zone.
"""

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone, tzinfo


def timer_label(timer) -> str:
    """A running timer's nav pill text: "Customer / Project"."""
    return f"{timer['customer_name']} / {timer['project_name']}"


@dataclass(frozen=True)
class TimerCheck:
    """What the shell does about the running timers.

    long: entry keys of the timers past the limit (red pills).
    warnings: (warning id, message) to show now — not shown before.
    warned: the warning ids to remember: those shown before or now, of
        timers still running (a stopped timer's are dropped).
    """

    long: frozenset
    warnings: tuple
    warned: tuple


def check_running_timers(timers, limit_hours: float, now: datetime, zone: tzinfo,
                         warned=()) -> TimerCheck:
    """The long-timer check (D25).

    Args:
        timers: running timers, records with time_id, customer_name,
            project_name and start_epoch (the start in seconds since
            1970-01-01 UTC) — get_running_timer_details().
        limit_hours: the user's limit (time_settings.long_timer_hours);
            0 = no long-timer warning and no red pill.
        now: the current instant, timezone-aware (clock.now_utc()); a naive
            one is a ValueError.
        zone: the zone the dates are read in (core.timezone): "today", and
            the start's date and time in the messages.
        warned: warning ids shown before (app.storage.user).

    Returns:
        The red pills, the warnings to show now and the ids to remember. A
        timer past the limit gets one warning; one whose start date is before
        today (both in `zone`) gets its own "running since yesterday" warning.
    """
    if now.tzinfo is None:  # a naive time would be read on the server's clock
        raise ValueError("now must be timezone-aware (clock.now_utc())")
    warned = set(warned or ())
    now = now.astimezone(timezone.utc)
    today = now.astimezone(zone).date()
    long, warnings, keep = set(), [], []
    for timer in timers:
        key = int(timer["time_id"])
        started = datetime.fromtimestamp(float(timer["start_epoch"]), timezone.utc)
        ran = now - started
        start = started.astimezone(zone).replace(tzinfo=None)  # its date and time in `zone`
        label = timer_label(timer)
        due = []
        if limit_hours > 0 and ran > timedelta(hours=limit_hours):
            long.add(key)
            since = f"{start:%H:%M}" if start.date() == today else f"{start:%Y-%m-%d %H:%M}"
            due.append((f"long:{key}", f"Timer {label} has run for more than "
                        f"{limit_hours:g} h (since {since}) — stop it if you're done."))
        if start.date() < today:
            when = ("yesterday" if start.date() == today - timedelta(days=1)
                    else f"{start:%Y-%m-%d}")
            due.append((f"yesterday:{key}", f"Timer {label} has been running since "
                        f"{when} {start:%H:%M} — did you forget to stop it?"))
        for warning_id, message in due:
            if warning_id not in warned:
                warnings.append((warning_id, message))
        keep += [w for w in warned if w.rsplit(":", 1)[-1] == str(key)]
        keep += [warning_id for warning_id, _ in due if warning_id not in warned]
    return TimerCheck(frozenset(long), tuple(warnings), tuple(sorted(set(keep))))
