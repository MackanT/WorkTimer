"""GET /api/time: the Time Tracker's customers and projects for a range (spec
next-ui-build-1, ticket 05).

A span becomes dates on the user's calendar as the NiceGUI page makes them
(src/pages/time_tracking.py, spec B4): helpers.get_range_for on today in the
user's zone, All-Time from the date of the first entry. Custom sends dates of
its own. The hours and bonus are get_customer_ui_list's, the numbers the page
shows. Every enabled customer gets a card, in the user's saved order and in
its own currency (get_time_tracker_customers), so a customer without projects
has one too. A card's colour is the customer's when it is #rrggbb, the Data
Input dialog's picker's format; anything else stored (blank, a name typed into
the field) gives no colour, so no dot (spec next-ui-build-2 decision 29).

Each card also lists its customer's disabled projects, `disabled_projects`
(spec next-ui-build-3 C1, decision 43; get_disabled_projects): the card ⋮'s
"Enable a project (N)", which enables one through POST
/api/projects/{id}/enable.
"""

import re
from datetime import date
from typing import Annotated

import pandas as pd
from fastapi import APIRouter, HTTPException, Query

from .. import clock, helpers
from .deps import ApiUser, CurrentUser
from .models import DisabledProject, Span, TimeCustomer, TimeProject, TimeView, ViewSpan

BOTH_DATES = "Give both start and end"
SPAN_OR_DATES = "Give a span or start and end, not both"
START_AFTER_END = "start is after end"

_HEX_COLOR = re.compile(r"#[0-9a-fA-F]{6}")

router = APIRouter(tags=["time"])


@router.get("/time", response_model=TimeView)
async def time_tracker(
    user: CurrentUser,
    span: Annotated[Span | None, Query(
        description="Day, Week, Month, Year or All-Time on the user's calendar; "
                    "Day without span and dates")] = None,
    start: Annotated[date | None, Query(
        description="Custom: the range's first day, YYYY-MM-DD (with end, without span)")] = None,
    end: Annotated[date | None, Query(
        description="Custom: the range's last day, YYYY-MM-DD (with start, without span)")] = None,
) -> TimeView:
    """Every enabled customer in the user's order, each with its currency,
    its enabled projects' hours and bonus in the range (running timers counted
    up to now) and its disabled projects, and the range itself. 422 when only
    one of start and end is given, when a span comes with them, or when start
    is after end."""
    view_span: ViewSpan
    if start is not None or end is not None:
        if start is None or end is None:
            raise HTTPException(status_code=422, detail=BOTH_DATES)
        if span is not None:
            raise HTTPException(status_code=422, detail=SPAN_OR_DATES)
        if start > end:
            raise HTTPException(status_code=422, detail=START_AFTER_END)
        view_span, first, last = "Custom", start, end
    else:
        view_span = span or "Day"
        first, last = await _span_range(user, view_span)

    projects = await user.call("get_customer_ui_list", start_date=_key(first),
                               end_date=_key(last))
    customers = await user.call("get_time_tracker_customers")
    running = await user.call("get_running_timers")
    disabled = await user.call("get_disabled_projects")
    return TimeView(span=view_span, start=first, end=last,
                    customers=_cards(customers, projects, _project_ids(running),
                                     _disabled(disabled)))


async def _span_range(user: ApiUser, span: Span) -> tuple[date, date]:
    """The span's first and last day around today in the user's zone, as the
    page's time span radio sets its date range."""
    today = clock.today_local(await user.timezone())
    first, last = helpers.parse_date_range(helpers.get_range_for(span, today))
    first, last = date.fromisoformat(first), date.fromisoformat(last)
    if span == "All-Time":
        # From the first entry, not get_range_for's 2000-01-01 (kept without entries).
        found = await user.call("get_first_entry_date")
        earliest = found.iloc[0]["min_date"] if not found.empty else None
        if isinstance(earliest, str) and earliest:
            first = date.fromisoformat(earliest)
    return first, last


def _color(stored: str | None) -> str | None:
    """A stored colour as a card's: #rrggbb in lower case, else None."""
    value = (stored or "").strip()
    return value.lower() if _HEX_COLOR.fullmatch(value) else None


def _key(day: date) -> str:
    """A date as get_customer_ui_list takes it: YYYYMMDD."""
    return day.strftime("%Y%m%d")


def _project_ids(running: pd.DataFrame) -> set[int]:
    """The projects get_running_timers says a timer runs on."""
    return set() if running.empty else {int(p) for p in running["project_id"]}


def _disabled(rows) -> dict[int, list[DisabledProject]]:
    """get_disabled_projects' projects by customer, each customer's in its order."""
    disabled: dict[int, list[DisabledProject]] = {}
    for row in rows:
        disabled.setdefault(row.customer_id, []).append(
            DisabledProject(id=row.project_id, name=row.project_name))
    return disabled


def _cards(customers, projects: pd.DataFrame, running: set[int],
           disabled: dict[int, list[DisabledProject]]) -> list[TimeCustomer]:
    """One card per customer of get_time_tracker_customers (its order, names
    and currencies), each with its rows of get_customer_ui_list (their order:
    the user's) and its disabled projects. A customer the second read missed,
    enabled in between, comes last, from the first read's row, without its
    colour and disabled projects until the next read."""
    rows: dict[int, list[TimeProject]] = {}
    seen: dict[int, tuple[str, str]] = {}
    for row in projects.itertuples(index=False):
        customer = int(row.customer_id)
        project = int(row.project_id)
        rows.setdefault(customer, []).append(TimeProject(
            id=project, name=str(row.project_name), hours=float(row.total_time),
            bonus=float(row.user_bonus), running=project in running))
        seen.setdefault(customer, (str(row.customer_name), str(row.currency)))

    cards = [TimeCustomer(id=c.customer_id, name=c.customer_name, currency=c.currency,
                          color=_color(c.color), projects=rows.pop(c.customer_id, []),
                          disabled_projects=disabled.get(c.customer_id, []))
             for c in customers]
    cards += [TimeCustomer(id=customer, name=seen[customer][0], currency=seen[customer][1],
                           projects=left)
              for customer, left in rows.items()]
    return cards
