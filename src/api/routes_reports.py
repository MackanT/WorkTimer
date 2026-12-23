"""GET /api/reports: the Reports page's report for one range and choice of
customers (spec next-ui-build-4 D1–D5, D7).

The range is decided here, in the user's zone: today is
clock.today_local(<the user's zone>), and src/report_data.py turns the
period and offset (or a custom range's dates) into the range and its
comparison range. The figures are the data layer's typed rows, read in one
call (report_rows, one transaction: Postgres' now() is the same for every
part, so a running timer counts the same hours in the tiles, the breakdown
and the charts), which src/report_data.py works into the report: the totals
with their deltas, the target, every day, the columns by span, the
breakdown and the top work items. Nothing here writes, so there is no
request id. A customer's colour is a card's (#rrggbb in lower case, else
none), as the Time Tracker gives it.

An offset above 0, a custom range without both dates, a start after its end,
an end after today and a range starting before 1900 are refused with a 422,
and so is a customer id outside 1 to 2^31 - 1 (CustomerKey). Every figure is
the signed-in user's own: row-level security scopes each read, so another
user's customer ids select nothing.
"""

from dataclasses import asdict, replace
from datetime import date
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query

from .. import clock, report_data
from .deps import CurrentUser
from .models import CustomerKey, Report, ReportPeriod
from .routes_time import _color as card_color

router = APIRouter(tags=["reports"])


@router.get(
    "/reports",
    response_model=Report,
    responses={422: {"description": "An offset above 0, a custom range without both dates, "
                                    "a start after its end, an end after today, or a "
                                    "customer id outside 1 to 2^31 - 1"}},
)
async def reports(
    user: CurrentUser,
    period: Annotated[ReportPeriod, Query(
        description="Day, week (Monday to Sunday), month or year on the user's calendar, or "
                    "custom with start and end")] = "month",
    offset: Annotated[int, Query(
        description="Periods back from the current one: 0 the current one, -1 the one "
                    "before; never above 0. Not for custom")] = 0,
    start: Annotated[date | None, Query(
        description="Custom: the range's first day, YYYY-MM-DD")] = None,
    end: Annotated[date | None, Query(
        description="Custom: the range's last day, YYYY-MM-DD; not after today")] = None,
    customer_id: Annotated[list[CustomerKey] | None, Query(
        description="A customer's key to show, 1 to 2^31 - 1, repeated for more; none "
                    "means all")] = None,
) -> Report:
    """The report for the period `offset` periods back (the current one runs
    to today and is compared with the same span of the one before, a past
    one whole with the whole one before), or for a custom range, compared
    with as many days just before it; for the customers `customer_id`, all
    without one."""
    today = clock.today_local(await user.timezone())
    try:
        rng = report_data.resolve_range(period, today, offset, start, end)
    except report_data.RangeRefused as e:
        raise HTTPException(status_code=422, detail=str(e)) from None
    selected = sorted(set(customer_id)) if customer_id else None

    # One call, one transaction: every part read at the same moment.
    rows = await user.call("report_rows", rng.start, rng.end, rng.prev_start, rng.prev_end,
                           selected)
    rows = replace(rows, customers=[replace(row, color=card_color(row.color))
                                    for row in rows.customers])

    report = report_data.build_report(rng, rows, selected, user.target_hours_per_day(),
                                      user.target_percent())
    return Report.model_validate(asdict(report))
