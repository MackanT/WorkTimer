"""src/report_data.py, the new front end's Reports (spec next-ui-build-4
D2–D5): the ranges and their comparison ranges on fixed dates, the columns
by span, and the report worked out from the data layer's typed rows, the
tiles adding up to the breakdown (ticket 09). No database: the rows are made
here.
"""

from datetime import date
from decimal import Decimal

import pytest

from src import report_data
from src.pg_database import (
    ReportCounts,
    ReportCustomerRow,
    ReportDayRow,
    ReportProjectRow,
    ReportRows,
    ReportWorkItemRow,
)
from src.report_data import RangeRefused, bucket_spans, resolve_range, step_for

WEDNESDAY = date(2026, 3, 11)


def _bounds(rng) -> tuple[str, str, str, str]:
    return tuple(d.isoformat() for d in (rng.start, rng.end, rng.prev_start, rng.prev_end))


# ── The current period: to date, against the same span before ──────────────


@pytest.mark.parametrize("period, bounds", [
    ("day", ("2026-03-11", "2026-03-11", "2026-03-10", "2026-03-10")),
    ("week", ("2026-03-09", "2026-03-11", "2026-03-02", "2026-03-04")),
    ("month", ("2026-03-01", "2026-03-11", "2026-02-01", "2026-02-11")),
    ("year", ("2026-01-01", "2026-03-11", "2025-01-01", "2025-03-11")),
])
def test_the_current_period_runs_to_today_against_the_same_span_before(period, bounds):
    rng = resolve_range(period, WEDNESDAY)

    assert _bounds(rng) == bounds
    assert rng.current is True
    assert rng.today == WEDNESDAY
    assert (rng.label.period, rng.label.first_day) == (period, rng.start)


def test_month_to_date_stops_at_the_end_of_a_shorter_month_before():
    """31 March to date against February's first 28 days, as NiceGUI's
    _period_bounds caps it."""
    assert _bounds(resolve_range("month", date(2026, 3, 31))) == (
        "2026-03-01", "2026-03-31", "2026-02-01", "2026-02-28")


def test_january_to_date_is_compared_with_december():
    assert _bounds(resolve_range("month", date(2026, 1, 20))) == (
        "2026-01-01", "2026-01-20", "2025-12-01", "2025-12-20")


def test_a_week_to_date_on_monday_is_one_day():
    assert _bounds(resolve_range("week", date(2026, 3, 9))) == (
        "2026-03-09", "2026-03-09", "2026-03-02", "2026-03-02")


# ── A past period: whole, against the whole one before ──────────────────────


@pytest.mark.parametrize("period, offset, bounds", [
    ("day", -1, ("2026-03-10", "2026-03-10", "2026-03-09", "2026-03-09")),
    ("day", -11, ("2026-02-28", "2026-02-28", "2026-02-27", "2026-02-27")),
    ("week", -1, ("2026-03-02", "2026-03-08", "2026-02-23", "2026-03-01")),
    ("week", -11, ("2025-12-22", "2025-12-28", "2025-12-15", "2025-12-21")),
    ("month", -1, ("2026-02-01", "2026-02-28", "2026-01-01", "2026-01-31")),
    ("month", -3, ("2025-12-01", "2025-12-31", "2025-11-01", "2025-11-30")),
    ("month", -14, ("2025-01-01", "2025-01-31", "2024-12-01", "2024-12-31")),
    ("year", -1, ("2025-01-01", "2025-12-31", "2024-01-01", "2024-12-31")),
])
def test_a_past_period_is_whole_against_the_whole_one_before(period, offset, bounds):
    rng = resolve_range(period, WEDNESDAY, offset)

    assert _bounds(rng) == bounds
    assert rng.current is False
    assert rng.label.first_day == rng.start


# ── 29 February ─────────────────────────────────────────────────────────────


def test_the_year_to_29_february_is_compared_with_the_year_to_28_february():
    assert _bounds(resolve_range("year", date(2028, 2, 29))) == (
        "2028-01-01", "2028-02-29", "2027-01-01", "2027-02-28")


def test_february_of_a_leap_year_is_whole_with_its_29th():
    assert _bounds(resolve_range("month", date(2028, 3, 15), -1)) == (
        "2028-02-01", "2028-02-29", "2028-01-01", "2028-01-31")
    assert _bounds(resolve_range("month", date(2028, 3, 30))) == (
        "2028-03-01", "2028-03-30", "2028-02-01", "2028-02-29")
    assert _bounds(resolve_range("month", date(2027, 3, 29))) == (
        "2027-03-01", "2027-03-29", "2027-02-01", "2027-02-28")


def test_the_day_after_29_february_is_compared_with_it():
    assert _bounds(resolve_range("day", date(2028, 3, 1))) == (
        "2028-03-01", "2028-03-01", "2028-02-29", "2028-02-29")


# ── Custom ──────────────────────────────────────────────────────────────────


def test_a_custom_range_is_compared_with_as_many_days_just_before_it():
    rng = resolve_range("custom", WEDNESDAY, start=date(2026, 3, 1), end=date(2026, 3, 10))

    assert _bounds(rng) == ("2026-03-01", "2026-03-10", "2026-02-19", "2026-02-28")
    assert rng.current is False
    assert (rng.label.period, rng.label.first_day) == ("custom", date(2026, 3, 1))


def test_a_custom_range_to_today_is_current_and_takes_no_offset():
    rng = resolve_range("custom", WEDNESDAY, offset=-4, start=date(2026, 3, 11),
                        end=date(2026, 3, 11))

    assert _bounds(rng) == ("2026-03-11", "2026-03-11", "2026-03-10", "2026-03-10")
    assert rng.current is True


def test_a_custom_range_over_a_year_end_and_29_february():
    rng = resolve_range("custom", date(2028, 6, 1), start=date(2028, 1, 1),
                        end=date(2028, 3, 1))  # 61 days

    assert _bounds(rng) == ("2028-01-01", "2028-03-01", "2027-11-01", "2027-12-31")


# ── What it refuses ─────────────────────────────────────────────────────────


@pytest.mark.parametrize("args, message", [
    (dict(period="month", offset=1), report_data.OFFSET_ABOVE_ZERO),
    (dict(period="day", offset=1), report_data.OFFSET_ABOVE_ZERO),
    (dict(period="custom", start=date(2026, 3, 1)), report_data.BOTH_DATES),
    (dict(period="custom", end=date(2026, 3, 1)), report_data.BOTH_DATES),
    (dict(period="custom"), report_data.BOTH_DATES),
    (dict(period="custom", start=date(2026, 3, 2), end=date(2026, 3, 1)),
     report_data.START_AFTER_END),
    (dict(period="custom", start=date(2026, 3, 1), end=date(2026, 3, 12)),
     report_data.END_AFTER_TODAY),
    (dict(period="custom", start=date(1899, 12, 31), end=date(1900, 1, 5)),
     report_data.TOO_EARLY),
    (dict(period="year", offset=-200), report_data.TOO_EARLY),
    (dict(period="month", offset=-100_000), report_data.TOO_EARLY),
    (dict(period="day", offset=-10**12), report_data.TOO_EARLY),
])
def test_a_range_it_cannot_make_is_refused(args, message):
    with pytest.raises(RangeRefused) as refused:
        resolve_range(today=WEDNESDAY, **args)

    assert str(refused.value) == message


def test_the_earliest_range_is_taken():
    rng = resolve_range("custom", WEDNESDAY, start=report_data.EARLIEST,
                        end=date(1900, 1, 31))

    assert rng.start == date(1900, 1, 1)


# ── The columns by span (D5) ────────────────────────────────────────────────


@pytest.mark.parametrize("days, step", [
    (1, "day"), (62, "day"), (63, "week"), (183, "week"), (184, "month"), (2000, "month"),
])
def test_the_step_follows_the_span(days, step):
    start = date(2026, 1, 1)

    assert step_for(start, date.fromordinal(start.toordinal() + days - 1)) == step


def test_day_columns_tile_the_range_and_a_day_before_today_is_whole():
    spans = bucket_spans(date(2026, 3, 9), date(2026, 3, 11), "day", WEDNESDAY)

    assert spans == [(date(2026, 3, 9), date(2026, 3, 9), True),
                     (date(2026, 3, 10), date(2026, 3, 10), True),
                     (date(2026, 3, 11), date(2026, 3, 11), False)]


def test_iso_weeks_run_monday_to_sunday_across_a_year_end():
    spans = bucket_spans(date(2025, 12, 24), date(2026, 1, 14), "week", date(2026, 6, 1))

    assert spans == [
        (date(2025, 12, 24), date(2025, 12, 28), False),  # cut: starts on a Wednesday
        (date(2025, 12, 29), date(2026, 1, 4), True),     # week 1 of 2026, over the year end
        (date(2026, 1, 5), date(2026, 1, 11), True),
        (date(2026, 1, 12), date(2026, 1, 14), False),    # cut: ends on a Wednesday
    ]


def test_the_current_week_is_not_whole_even_on_its_sunday():
    sunday = date(2026, 3, 15)

    spans = bucket_spans(date(2026, 3, 2), sunday, "week", sunday)

    assert spans == [(date(2026, 3, 2), date(2026, 3, 8), True),
                     (date(2026, 3, 9), date(2026, 3, 15), False)]  # ends today, not before


def test_months_are_cut_to_the_range_and_the_current_one_is_not_whole():
    today = date(2026, 6, 10)

    spans = bucket_spans(date(2025, 12, 15), today, "month", today)

    assert spans == [
        (date(2025, 12, 15), date(2025, 12, 31), False),  # cut
        (date(2026, 1, 1), date(2026, 1, 31), True),
        (date(2026, 2, 1), date(2026, 2, 28), True),
        (date(2026, 3, 1), date(2026, 3, 31), True),
        (date(2026, 4, 1), date(2026, 4, 30), True),
        (date(2026, 5, 1), date(2026, 5, 31), True),
        (date(2026, 6, 1), date(2026, 6, 10), False),     # the current one, cut to today
    ]


def test_a_past_month_ending_on_its_last_day_is_whole():
    spans = bucket_spans(date(2026, 1, 1), date(2026, 7, 31), "month", date(2026, 8, 1))

    assert all(whole for _, _, whole in spans) and len(spans) == 7


def test_a_whole_month_that_ends_today_is_not_whole():
    spans = bucket_spans(date(2026, 1, 1), date(2026, 7, 31), "month", date(2026, 7, 31))

    assert [whole for _, _, whole in spans] == [True] * 6 + [False]


# ── The report from the data layer's rows ───────────────────────────────────

ACME, GLOBEX, HOOLI, UMBRELLA, INITECH = 1, 2, 3, 4, 5

CUSTOMERS = [
    ReportCustomerRow(ACME, "Acme", "#0ea5e9", "SEK", 50.0, True),
    ReportCustomerRow(GLOBEX, "Globex", None, "EUR", 30.0, True),
    ReportCustomerRow(HOOLI, "Hooli", "#e11d48", "SEK", 20.0, False),  # disabled, with time
    ReportCustomerRow(INITECH, "Initech", None, "SEK", 90.0, False),   # disabled, no time
    ReportCustomerRow(UMBRELLA, "Umbrella", None, "USD", None, True),
]


def _project(customer, project, name, hours, amount, bonus=0, currency=None, customer_name=None):
    names = {c.customer_id: c for c in CUSTOMERS}
    return ReportProjectRow(customer, customer_name or names[customer].customer_name,
                            currency or names[customer].currency, project, name, hours,
                            Decimal(str(amount)), Decimal(str(bonus)))


PROJECTS = [
    _project(ACME, 10, "Build", 3.0, 3000, 300),
    _project(ACME, 11, "Support", 1.5, 1500, 150),
    _project(GLOBEX, 20, "Ops", 2.5, 300, 30),
    _project(HOOLI, 30, "Gone", 5.0, 4000, 400),
    _project(ACME, 12, "Idle", 0.0, 0, 0),  # an entry without hours
]
DAYS = [
    ReportDayRow(date(2026, 3, 2), ACME, 1.5),
    ReportDayRow(date(2026, 3, 2), GLOBEX, 2.5),
    ReportDayRow(date(2026, 3, 7), HOOLI, 5.0),  # a Saturday
    ReportDayRow(date(2026, 3, 11), ACME, 3.0),
]


def _report(rng=None, projects=PROJECTS, prev=(), counts=ReportCounts(6, 3),
            prev_counts=ReportCounts(0, 0), days=DAYS, items=(), selected=None,
            hours_per_day=8.0, percent=100.0):
    rng = rng or resolve_range("month", WEDNESDAY)
    rows = ReportRows(CUSTOMERS, list(projects), list(prev), counts, prev_counts, list(days),
                      list(items))
    return report_data.build_report(rng, rows, selected, hours_per_day, percent)


def test_the_customers_are_the_enabled_ones_and_the_disabled_ones_with_time():
    report = _report()

    assert [(c.name, c.enabled, c.color) for c in report.customers] == [
        ("Acme", True, "#0ea5e9"), ("Globex", True, None), ("Hooli", False, "#e11d48"),
        ("Umbrella", True, None)]


def test_a_customer_with_time_the_customer_rows_miss_comes_last():
    report = _report(projects=PROJECTS + [_project(9, 90, "New", 1.0, 100, currency="NOK",
                                                   customer_name="Newco")])

    assert report.customers[-1] == report_data.Customer(9, "Newco", None, "NOK", None, False)


def test_the_totals_are_per_currency_and_count_disabled_customers():
    report = _report()

    totals = report.totals
    assert totals.hours.value == 12.0
    assert [(a.currency, a.amount) for a in totals.amounts.values] == [
        ("EUR", Decimal("300.00")), ("SEK", Decimal("8500.00"))]
    assert [(a.currency, a.amount) for a in totals.bonus.values] == [
        ("EUR", Decimal("30.00")), ("SEK", Decimal("850.00"))]
    assert (totals.entries.value, totals.active_days.value) == (6, 3)


def test_no_comparison_gives_no_deltas():
    totals = _report().totals

    assert (totals.hours.delta, totals.entries.delta, totals.active_days.delta,
            totals.amounts.delta, totals.bonus.delta) == (None, None, None, None, None)


def test_deltas_are_the_percent_change_against_the_comparison_range():
    projects = [_project(ACME, 10, "Build", 3.0, 3000, 300)]
    prev = [_project(ACME, 10, "Build", 2.0, 2000, 250)]

    totals = _report(projects=projects, prev=prev, counts=ReportCounts(3, 2),
                     prev_counts=ReportCounts(4, 2)).totals

    assert totals.hours.delta == pytest.approx(50.0)
    assert totals.entries.delta == pytest.approx(-25.0)
    assert totals.active_days.delta == 0.0
    assert totals.amounts.delta == pytest.approx(50.0)
    assert totals.bonus.delta == pytest.approx(20.0)


@pytest.mark.parametrize("now, before, change", [
    ([(ACME, "SEK", 1000)], [(GLOBEX, "EUR", 100)], None),                  # SEK against EUR
    ([(ACME, "SEK", 1000), (GLOBEX, "EUR", 100)], [(ACME, "SEK", 500)], None),  # two now
    ([(ACME, "SEK", 1000)], [(ACME, "SEK", 500), (GLOBEX, "EUR", 1)], None),  # two before
    ([(ACME, "SEK", 1000)], [(ACME, "SEK", 500)], 100.0),                   # one currency
    ([(ACME, "SEK", 1000)], [], None),                                      # no baseline
    ([], [(ACME, "SEK", 500)], -100.0),                                     # none now
])
def test_money_deltas_are_null_across_currencies(now, before, change):
    def rows(spec):
        return [_project(c, 10 + i, f"P{i}", 1.0, amount, amount / 10, currency=currency)
                for i, (c, currency, amount) in enumerate(spec)]

    totals = _report(projects=rows(now), prev=rows(before)).totals

    assert totals.amounts.delta == change
    assert totals.bonus.delta == change


def test_running_timers_amounts_are_rounded_per_project_and_add_up():
    """Each project's money rounded once to öre, so the projects add up to
    the customer and the customers to the tile."""
    projects = [_project(ACME, 10, "Build", 1.0, "1000.005", "100.0004"),
                _project(ACME, 11, "Support", 1.0, "1000.005", "100.0004")]

    report = _report(projects=projects)

    [acme] = report.breakdown
    assert [p.amount for p in acme.projects] == [Decimal("1000.01"), Decimal("1000.01")]
    assert acme.amount == Decimal("2000.02")
    assert report.totals.amounts.values[0].amount == Decimal("2000.02")
    assert report.totals.bonus.values[0].amount == Decimal("200.00")


def test_the_breakdown_lists_customers_and_projects_with_entries_by_hours():
    report = _report()

    assert [(c.name, c.currency, c.hours, c.amount, [(p.name, p.hours, p.amount)
                                                      for p in c.projects])
            for c in report.breakdown] == [
        ("Hooli", "SEK", 5.0, Decimal("4000.00"), [("Gone", 5.0, Decimal("4000.00"))]),
        ("Acme", "SEK", 4.5, Decimal("4500.00"), [("Build", 3.0, Decimal("3000.00")),
                                                  ("Support", 1.5, Decimal("1500.00")),
                                                  ("Idle", 0.0, Decimal("0.00"))]),
        ("Globex", "EUR", 2.5, Decimal("300.00"), [("Ops", 2.5, Decimal("300.00"))]),
    ]


def _breakdown_sums(report) -> tuple[float, dict[str, Decimal]]:
    """The breakdown's hours, and its amounts per currency."""
    amounts: dict[str, Decimal] = {}
    for customer in report.breakdown:
        amounts[customer.currency] = amounts.get(customer.currency, Decimal(0)) + customer.amount
    return sum(c.hours for c in report.breakdown), amounts


def _tiles(report) -> tuple[float, dict[str, Decimal]]:
    """The Hours tile, and the Amount tile per currency."""
    return (report.totals.hours.value,
            {a.currency: a.amount for a in report.totals.amounts.values})


@pytest.mark.parametrize("row", [
    _project(ACME, 12, "Idle", 0.0, "125.50", "12.55"),          # a zero-hour row with a cost
    _project(GLOBEX, 21, "Ahead", -0.0125, "-1.50", "-0.15"),    # a timer started 45 s ahead
], ids=["zero hours with a cost", "a timer started ahead"])
def test_a_row_with_hours_at_or_below_zero_counts_in_the_tiles_and_the_breakdown(row):
    """Every project row counts in both (the rule totals and breakdown
    share): the Amount tile is the breakdown's sum per currency, and the
    Hours tile its hours."""
    report = _report(projects=PROJECTS[:4] + [row])

    hours, amounts = _breakdown_sums(report)
    tile_hours, tile_amounts = _tiles(report)
    assert tile_amounts == amounts
    assert tile_hours == pytest.approx(hours)
    [listed] = [p for c in report.breakdown for p in c.projects if p.id == row.project_id]
    assert (listed.hours, listed.amount) == (row.hours, row.amount)
    assert tile_amounts[row.currency] == sum(
        (p.amount for p in PROJECTS[:4] + [row] if p.currency == row.currency), Decimal(0))
    bonus = {a.currency: a.amount for a in report.totals.bonus.values}
    assert bonus[row.currency] == sum(
        (p.bonus for p in PROJECTS[:4] + [row] if p.currency == row.currency), Decimal(0))


def test_a_customer_whose_only_row_has_no_hours_is_listed_and_counted():
    report = _report(projects=[_project(GLOBEX, 21, "Ahead", -0.01, "-1.20", "-0.12"),
                               _project(ACME, 10, "Build", 3.0, 3000, 300)])

    assert [(c.name, c.hours, c.amount) for c in report.breakdown] == [
        ("Acme", 3.0, Decimal("3000.00")), ("Globex", -0.01, Decimal("-1.20"))]
    assert _tiles(report) == (pytest.approx(2.99), {"EUR": Decimal("-1.20"),
                                                    "SEK": Decimal("3000.00")})


def test_breakdown_ties_go_by_name_then_id():
    projects = [_project(ACME, 12, "b", 1.0, 1), _project(ACME, 11, "a", 1.0, 1),
                _project(ACME, 10, "a", 1.0, 1)]

    [acme] = _report(projects=projects).breakdown

    assert [(p.name, p.id) for p in acme.projects] == [("a", 10), ("a", 11), ("b", 12)]


@pytest.mark.parametrize("selected, percent", [
    (None, 80.0),              # every enabled customer: Acme 50 + Globex 30 (Umbrella has none)
    ([], 80.0),
    ([ACME], 50.0),
    ([ACME, GLOBEX], 80.0),
    ([UMBRELLA], 100.0),       # none of them has one: the setting
    ([HOOLI], 100.0),          # a disabled one counts no percent, as NiceGUI's
    ([ACME, HOOLI], 50.0),
])
def test_the_targets_percent_follows_the_selected_customers(selected, percent):
    target = _report(selected=selected).target

    assert target.percent == percent
    assert target.workdays == 8  # 2–6 and 9–11 March
    assert target.hours == pytest.approx(8.0 * 8 * percent / 100)


def test_the_target_takes_the_users_hours_per_day_and_default_percent():
    target = _report(selected=[UMBRELLA], hours_per_day=7.5, percent=60.0).target

    assert (target.hours_per_day, target.percent, target.workdays) == (7.5, 60.0, 8)
    assert target.hours == pytest.approx(7.5 * 8 * 0.6)


def test_every_day_of_the_range_is_listed_with_its_hours_and_workday_flag():
    days = _report().days

    assert [d.date for d in days] == [date(2026, 3, n) for n in range(1, 12)]
    assert [d.date.day for d in days if d.workday] == [2, 3, 4, 5, 6, 9, 10, 11]
    assert {d.date.day: d.hours for d in days if d.hours} == {
        2: {ACME: 1.5, GLOBEX: 2.5}, 7: {HOOLI: 5.0}, 11: {ACME: 3.0}}
    assert days[0].hours == {}


def test_a_month_to_date_has_a_column_per_day():
    over_time = _report().over_time

    assert over_time.step == "day"
    assert len(over_time.buckets) == 11
    assert over_time.buckets[1].hours == {ACME: 1.5, GLOBEX: 2.5}
    assert over_time.buckets[-1].whole is False  # today


def test_week_columns_add_up_their_days():
    rng = resolve_range("custom", WEDNESDAY, start=date(2025, 12, 1), end=date(2026, 3, 11))
    rows = [ReportDayRow(date(2025, 12, 31), ACME, 2.0), ReportDayRow(date(2026, 1, 2), ACME, 1.0),
            ReportDayRow(date(2026, 1, 3), GLOBEX, 4.0), ReportDayRow(date(2026, 3, 10), ACME, 1.0)]

    over_time = _report(rng=rng, days=rows).over_time

    assert over_time.step == "week"  # 101 days
    by_start = {b.start: b for b in over_time.buckets}
    assert by_start[date(2025, 12, 29)].hours == {ACME: 3.0, GLOBEX: 4.0}
    assert by_start[date(2025, 12, 29)].end == date(2026, 1, 4)
    assert by_start[date(2026, 3, 9)].hours == {ACME: 1.0}
    assert (by_start[date(2026, 3, 9)].end, by_start[date(2026, 3, 9)].whole) == (
        date(2026, 3, 11), False)
    assert sum(sum(b.hours.values()) for b in over_time.buckets) == 8.0


def test_the_work_items_keep_their_order_and_labels():
    items = [ReportWorkItemRow(101, ACME, "101 - Login flow", 3.0),
             ReportWorkItemRow(202, GLOBEX, "202", 1.0)]

    report = _report(items=items)

    assert [(w.id, w.label, w.customer_id, w.hours) for w in report.work_items] == [
        (101, "101 - Login flow", ACME, 3.0), (202, "202", GLOBEX, 1.0)]


def test_an_empty_range_has_every_day_and_nothing_else():
    report = _report(projects=[], counts=ReportCounts(0, 0), days=[])

    assert report.totals.hours.value == 0
    assert report.totals.amounts.values == () and report.totals.bonus.values == ()
    assert report.breakdown == () and report.work_items == ()
    assert len(report.days) == 11 and all(d.hours == {} for d in report.days)
    assert [c.name for c in report.customers] == ["Acme", "Globex", "Umbrella"]
