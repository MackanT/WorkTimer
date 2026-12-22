"""The new front end's Reports (spec next-ui-build-4 D2–D5, D7): the report
for one range and choice of customers.

There is no UI and no FastAPI here, as in src/exports.py: GET /api/reports
(src/api/routes_reports.py) turns the request into a range with
``resolve_range``, asks the data layer for its typed rows in one call
(PgDatabase.report_rows, one transaction, so every part counts a running
timer at the same moment) and hands them to ``build_report``, whose answer
it maps to its models. Calendar time is the caller's: it passes today on the
user's calendar (clock.today_local in their zone).

The range (D2). Day, Week, Month and Year are the user's calendar's, Week
Monday to Sunday; ``offset`` 0 is the current one, -1 the one before. The
current period runs to today and is compared with the same elapsed span of
the period before, as NiceGUI's Reports does (``_period_bounds``): Month to
date against the previous month's first days, Year to date against the same
days a year before (29 February against 28 February). A past period is whole
and is compared with the whole period before it. A custom range is compared
with the same number of days just before it.

The figures (D3) are the data layer's: an entry counts on the local day it
starts, a running timer up to now, soft-deleted entries never, disabled
customers' and projects' time does. Money is per currency, never summed
across currencies, each project's rounded once to öre, so the projects add up
to their customer and the customers to the tiles. The tiles and the
breakdown count the same project rows: every one, hours ≤ 0 too (see
``breakdown``). A delta is the percent change against the comparison range,
null without a baseline; an amount's or the bonus's is null too unless both
ranges together have one currency.

The target (D4) is hours per day × the range's workdays (Monday to Friday) ×
a percent: the selected customers' expected work % summed, all enabled
customers' when none is selected, the default when none of them has one.

The columns (D5): up to 62 days, one per day; up to 183 days, one per ISO
week; longer, one per calendar month; each cut to the range. A week or month
column is ``whole`` when it is the full week or month, inside the range, and
ended before today; a day column when the day ended before today. The days'
columns tile the range, empty days too: the chart draws those with time.
"""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from datetime import date, timedelta
from decimal import ROUND_HALF_UP, Decimal
from typing import TYPE_CHECKING, Iterable, Literal

if TYPE_CHECKING:
    from .pg_database import (
        ReportCounts,
        ReportCustomerRow,
        ReportDayRow,
        ReportProjectRow,
        ReportRows,
    )

Period = Literal["day", "week", "month", "year", "custom"]
Step = Literal["day", "week", "month"]

PERIODS: tuple[Period, ...] = ("day", "week", "month", "year", "custom")

DAY_COLUMNS_UP_TO = 62
"""A range of up to this many days has one column per day (52 Q16)."""
WEEK_COLUMNS_UP_TO = 183
"""Up to this many days one per ISO week; a longer range one per month."""

EARLIEST = date(1900, 1, 1)
"""The first day a range may start on: time entries' dates start there
(time_entries.fk_date), and a range is listed day by day."""

OFFSET_ABOVE_ZERO = "offset is 0 for the current period and below 0 for earlier ones"
BOTH_DATES = "A custom range needs both start and end"
START_AFTER_END = "start is after end"
END_AFTER_TODAY = "end is after today"
TOO_EARLY = "The range starts before 1900-01-01"

_CENT = Decimal("0.01")


class RangeRefused(ValueError):
    """A range no report is made for; its text says why (the API's 422)."""


# ── the range ───────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Label:
    """What the page names a range by: the period's kind and its first day."""

    period: Period
    first_day: date


@dataclass(frozen=True)
class Range:
    """A report's range and its comparison range, all days inclusive."""

    start: date
    end: date
    prev_start: date
    prev_end: date
    today: date
    """Today on the user's calendar."""
    current: bool
    """The range runs to today."""
    label: Label


def last_of_month(day: date) -> date:
    """The last day of `day`'s month."""
    return (day.replace(day=28) + timedelta(days=4)).replace(day=1) - timedelta(days=1)


def _month_start(year: int, month_index: int) -> date:
    """The first day of the month `month_index` months after January of
    `year` (negative: before it)."""
    years, month = divmod(month_index, 12)
    return date(year + years, month + 1, 1)


def _year_ago(day: date) -> date:
    """The same day a year before; 29 February → 28 February."""
    try:
        return day.replace(year=day.year - 1)
    except ValueError:
        return day.replace(year=day.year - 1, day=28)


def _period_bounds(period: Period, today: date, offset: int) -> tuple[date, date, date, date]:
    """(start, end, prev_start, prev_end) of a calendar period: the current
    one (offset 0) to date against the same span before it, an earlier one
    whole against the whole one before."""
    current = offset == 0
    if period == "day":
        day = today + timedelta(days=offset)
        before = day - timedelta(days=1)
        return day, day, before, before
    if period == "week":
        monday = today - timedelta(days=today.weekday()) + timedelta(weeks=offset)
        prev_monday = monday - timedelta(weeks=1)
        if current:
            return monday, today, prev_monday, today - timedelta(weeks=1)
        return monday, monday + timedelta(days=6), prev_monday, monday - timedelta(days=1)
    if period == "month":
        first = _month_start(today.year, today.month - 1 + offset)
        prev_first = _month_start(first.year, first.month - 2)
        if current:
            prev_end = prev_first.replace(day=min(today.day, last_of_month(prev_first).day))
            return first, today, prev_first, prev_end
        return first, last_of_month(first), prev_first, first - timedelta(days=1)
    if period == "year":
        first = date(today.year + offset, 1, 1)
        prev_first = date(first.year - 1, 1, 1)
        if current:
            return first, today, prev_first, _year_ago(today)
        return first, date(first.year, 12, 31), prev_first, first - timedelta(days=1)
    raise ValueError(f"Unknown period '{period}'")


def resolve_range(period: Period, today: date, offset: int = 0, start: date | None = None,
                  end: date | None = None) -> Range:
    """The range of `period` around `today` (the user's date): `offset`
    periods back for Day, Week, Month and Year, `start` to `end` for Custom
    (which ignores `offset`, as the others ignore the dates). RangeRefused
    for an offset above 0, a custom range without both dates, a start after
    its end or an end after today, and a range starting before EARLIEST."""
    if period == "custom":
        if start is None or end is None:
            raise RangeRefused(BOTH_DATES)
        if start > end:
            raise RangeRefused(START_AFTER_END)
        if end > today:
            raise RangeRefused(END_AFTER_TODAY)
        if start < EARLIEST:
            raise RangeRefused(TOO_EARLY)
        length = end - start + timedelta(days=1)
        return Range(start, end, start - length, start - timedelta(days=1), today,
                     end == today, Label(period, start))
    if offset > 0:
        raise RangeRefused(OFFSET_ABOVE_ZERO)
    try:
        first, last, prev_first, prev_last = _period_bounds(period, today, offset)
    except (OverflowError, ValueError):  # before year 1
        raise RangeRefused(TOO_EARLY) from None
    if first < EARLIEST:
        raise RangeRefused(TOO_EARLY)
    return Range(first, last, prev_first, prev_last, today, offset == 0, Label(period, first))


def each_day(start: date, end: date) -> Iterable[date]:
    """Every day from `start` to `end`, both included."""
    for n in range((end - start).days + 1):
        yield start + timedelta(days=n)


def is_workday(day: date) -> bool:
    """Monday to Friday."""
    return day.weekday() < 5


def workdays(start: date, end: date) -> int:
    """The workdays (Monday to Friday) from `start` to `end`, both included."""
    return sum(1 for day in each_day(start, end) if is_workday(day))


# ── the columns (D5) ────────────────────────────────────────────────────────


def step_for(start: date, end: date) -> Step:
    """One column per day up to 62 days, per ISO week up to 183, else per
    calendar month."""
    days = (end - start).days + 1
    if days <= DAY_COLUMNS_UP_TO:
        return "day"
    return "week" if days <= WEEK_COLUMNS_UP_TO else "month"


def bucket_spans(start: date, end: date, step: Step,
                 today: date) -> list[tuple[date, date, bool]]:
    """(first day, last day, whole) of each column from `start` to `end`,
    each cut to the range. A week (Monday to Sunday) or a month is whole
    when all of it is inside the range and it ended before `today`; a day
    when it ended before `today`."""
    if step == "day":
        return [(day, day, day < today) for day in each_day(start, end)]
    spans = []
    if step == "week":
        first = start - timedelta(days=start.weekday())
        while first <= end:
            last = first + timedelta(days=6)
            spans.append((max(first, start), min(last, end),
                          first >= start and last <= end and last < today))
            first = last + timedelta(days=1)
        return spans
    first = start.replace(day=1)
    while first <= end:
        last = last_of_month(first)
        spans.append((max(first, start), min(last, end),
                      first >= start and last <= end and last < today))
        first = last + timedelta(days=1)
    return spans


# ── the report ──────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Customer:
    """A customer the selector offers (enabled) or the range has time for."""

    id: int
    name: str
    color: str | None
    currency: str
    expected_work_pct: float | None
    enabled: bool


@dataclass(frozen=True)
class Amount:
    currency: str
    amount: Decimal


@dataclass(frozen=True)
class Figure:
    value: float
    delta: float | None
    """The percent change against the comparison range; None without one."""


@dataclass(frozen=True)
class Count:
    value: int
    delta: float | None


@dataclass(frozen=True)
class Money:
    values: tuple[Amount, ...]
    """Per currency, by its code: every currency with entries in the range."""
    delta: float | None
    """None unless both ranges together have one currency."""


@dataclass(frozen=True)
class Totals:
    hours: Figure
    entries: Count
    active_days: Count
    amounts: Money
    bonus: Money


@dataclass(frozen=True)
class Target:
    hours_per_day: float
    percent: float
    workdays: int
    hours: float
    """hours_per_day × workdays × percent / 100."""


@dataclass(frozen=True)
class Day:
    date: date
    workday: bool
    hours: dict[int, float]
    """Per customer id: those with entries that day."""


@dataclass(frozen=True)
class Bucket:
    start: date
    end: date
    whole: bool
    hours: dict[int, float]


@dataclass(frozen=True)
class OverTime:
    step: Step
    buckets: tuple[Bucket, ...]


@dataclass(frozen=True)
class Project:
    id: int
    name: str
    hours: float
    amount: Decimal


@dataclass(frozen=True)
class BreakdownCustomer:
    id: int
    name: str
    currency: str
    hours: float
    amount: Decimal
    projects: tuple[Project, ...]


@dataclass(frozen=True)
class WorkItem:
    id: int
    label: str
    customer_id: int
    hours: float


@dataclass(frozen=True)
class Report:
    range: Range
    customers: tuple[Customer, ...]
    totals: Totals
    target: Target
    days: tuple[Day, ...]
    over_time: OverTime
    breakdown: tuple[BreakdownCustomer, ...]
    work_items: tuple[WorkItem, ...]


def delta(current: float, previous: float) -> float | None:
    """The percent change from `previous` to `current`; None when there is
    no baseline (previous is 0)."""
    if not previous:
        return None
    return (current - previous) / previous * 100.0


def cents(value) -> Decimal:
    """Money rounded once to öre (cents)."""
    return Decimal(str(value)).quantize(_CENT, ROUND_HALF_UP)


def _per_currency(rows: list[ReportProjectRow], part: str) -> dict[str, Decimal]:
    """{currency: the rows' `part` (amount or bonus)}, each row rounded first,
    as the breakdown rounds each project: every row, hours ≤ 0 too."""
    sums: dict[str, Decimal] = {}
    for row in rows:
        sums[row.currency] = sums.get(row.currency, Decimal(0)) + cents(getattr(row, part))
    return sums


def _money(rows: list[ReportProjectRow], prev_rows: list[ReportProjectRow], part: str) -> Money:
    """The rows' amounts or bonus per currency, with the delta when both
    ranges together have one currency."""
    now, before = _per_currency(rows, part), _per_currency(prev_rows, part)
    change = None
    if len(set(now) | set(before)) == 1:
        change = delta(float(sum(now.values(), Decimal(0))),
                       float(sum(before.values(), Decimal(0))))
    return Money(tuple(Amount(currency, now[currency]) for currency in sorted(now)), change)


def totals(rows: list[ReportProjectRow], prev_rows: list[ReportProjectRow],
           counts: ReportCounts, prev_counts: ReportCounts) -> Totals:
    """The tiles' figures, each with its delta against the comparison range.
    Hours, amounts and bonus count every project row, the ones with hours
    ≤ 0 too, as ``breakdown`` lists them: the tiles add up to the breakdown."""
    hours = sum(row.hours for row in rows)
    prev_hours = sum(row.hours for row in prev_rows)
    return Totals(
        hours=Figure(hours, delta(hours, prev_hours)),
        entries=Count(counts.entries, delta(counts.entries, prev_counts.entries)),
        active_days=Count(counts.active_days,
                          delta(counts.active_days, prev_counts.active_days)),
        amounts=_money(rows, prev_rows, "amount"),
        bonus=_money(rows, prev_rows, "bonus"),
    )


def target(rng: Range, customers: Iterable[Customer], selected: Iterable[int] | None,
           hours_per_day: float, default_percent: float) -> Target:
    """The range's target (D4): the selected enabled customers' expected
    work % summed, all enabled customers' when none is selected; the
    default when none of them has one."""
    enabled = [c for c in customers if c.enabled]
    chosen = set(selected or ())
    counted = [c for c in enabled if c.id in chosen] if chosen else enabled
    known = [c.expected_work_pct for c in counted if c.expected_work_pct is not None]
    percent = float(sum(known)) if known else float(default_percent)
    count = workdays(rng.start, rng.end)
    return Target(float(hours_per_day), percent, count, hours_per_day * count * percent / 100.0)


def _hours_by_day(day_rows: Iterable[ReportDayRow]) -> dict[date, dict[int, float]]:
    by_day: dict[date, dict[int, float]] = defaultdict(dict)
    for row in day_rows:
        hours = by_day[row.day]
        hours[row.customer_id] = hours.get(row.customer_id, 0.0) + row.hours
    return by_day


def days(rng: Range, day_rows: Iterable[ReportDayRow]) -> tuple[Day, ...]:
    """Every day of the range, empty ones too, with its hours per customer."""
    by_day = _hours_by_day(day_rows)
    return tuple(Day(day, is_workday(day), dict(by_day.get(day, {})))
                 for day in each_day(rng.start, rng.end))


def over_time(rng: Range, day_list: Iterable[Day]) -> OverTime:
    """The range's columns by its span (D5), each with its hours per customer."""
    step = step_for(rng.start, rng.end)
    by_day = {day.date: day.hours for day in day_list}
    buckets = []
    for first, last, whole in bucket_spans(rng.start, rng.end, step, rng.today):
        hours: dict[int, float] = {}
        for day in each_day(first, last):
            for customer, value in by_day.get(day, {}).items():
                hours[customer] = hours.get(customer, 0.0) + value
        buckets.append(Bucket(first, last, whole, hours))
    return OverTime(step, tuple(buckets))


def _by_hours(item) -> tuple:
    """Most hours first, then by name (as Postgres' "C" collation), then id."""
    return (-item.hours, item.name, item.id)


def breakdown(rows: Iterable[ReportProjectRow]) -> tuple[BreakdownCustomer, ...]:
    """Every customer with entries in the range and its projects with
    entries, most hours first: hours and amount (in the customer's currency,
    each project's rounded to öre, the customer's their sum)."""
    # The rule the tiles share (totals): every project row counts, here and
    # there alike, the ones with hours ≤ 0 too. A zero-hour row can carry a
    # cost, and a running timer started ahead of now (up to clock.AHEAD_LIMIT)
    # has negative hours and amount until its start. Left out of one and
    # counted in the other, the tiles would not add up to the table; counted
    # in both, the tiles stay NiceGUI's (report_totals and report_amounts sum
    # every entry) and equal to the days' hours.
    grouped: dict[int, list[ReportProjectRow]] = defaultdict(list)
    for row in rows:
        grouped[row.customer_id].append(row)
    customers = []
    for customer_id, projects in grouped.items():
        listed = sorted((Project(p.project_id, p.project_name, p.hours, cents(p.amount))
                         for p in projects), key=_by_hours)
        first = projects[0]
        customers.append(BreakdownCustomer(
            customer_id, first.customer_name, first.currency,
            sum(p.hours for p in listed), sum((p.amount for p in listed), Decimal(0)),
            tuple(listed)))
    return tuple(sorted(customers, key=_by_hours))


def report_customers(rows: Iterable[ReportCustomerRow],
                     projects: Iterable[ReportProjectRow]) -> tuple[Customer, ...]:
    """The enabled customers, and each disabled one with time in the range,
    in the rows' order. A customer with time the rows miss (added in
    between) comes last, from its project rows."""
    projects = list(projects)
    with_time = {row.customer_id for row in projects}
    customers = [Customer(r.customer_id, r.customer_name, r.color, r.currency,
                          r.expected_work_pct, r.enabled)
                 for r in rows if r.enabled or r.customer_id in with_time]
    known = {c.id for c in customers}
    for row in projects:
        if row.customer_id not in known:
            known.add(row.customer_id)
            customers.append(Customer(row.customer_id, row.customer_name, None, row.currency,
                                      None, False))
    return tuple(customers)


def build_report(rng: Range, rows: ReportRows, selected: Iterable[int] | None,
                 hours_per_day: float, target_percent: float) -> Report:
    """The report (D2) for `rng` from the data layer's rows (report_rows: the
    range's and its comparison range's, read at one moment), all for the
    customers `selected` (None or empty: all). `hours_per_day` and
    `target_percent` are the user's time settings."""
    customers = report_customers(rows.customers, rows.projects)
    day_list = days(rng, rows.days)
    return Report(
        range=rng,
        customers=customers,
        totals=totals(rows.projects, rows.prev_projects, rows.counts, rows.prev_counts),
        target=target(rng, customers, selected, hours_per_day, target_percent),
        days=day_list,
        over_time=over_time(rng, day_list),
        breakdown=breakdown(rows.projects),
        work_items=tuple(WorkItem(w.work_item_id, w.label, w.customer_id, w.hours)
                         for w in rows.work_items),
    )
