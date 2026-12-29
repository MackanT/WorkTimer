"""Customers (spec next-ui-build-2): the Time Tracker's customer menu and form.

GET /api/customers lists every customer, enabled or not, each with its
colour as a card's (GET /api/time): the names the customer form checks as
you type, and Add customer's disabled rows with their dots (spec
next-ui-build-3, ticket 14; decision 49, Q22). GET /api/customers/{customer_id} is the
form's customer: its colour, expected work %, currency, tracker, tracker
project, more tracker projects and rate periods (ticket 04, decision 31).

POST /api/customers adds one, in SEK, with its first rate (decision 31). Any
name a customer of the user's has is refused with 409 (decision 32): an
enabled one's "X already exists. To change its rate, use Update customer in
its menu." (a raise goes through Change rate, no longer through Add), a
disabled one's that it is disabled; POST /api/customers/{customer_id}/enable
brings that one back, with its projects, settings and rates as they were and
no rate change. PUT /api/customers/{customer_id} renames it and sets its
colour, expected work %, tracker, tracker project and more tracker projects
(the projects only with a tracker, as an add keeps them); a colour left out
stays as stored, also one that is not #rrggbb, which GET shows as none (C14).
409 for a name another customer has, enabled or not, also when another save
took it a moment before. The currency never changes here. They write through
new typed data-layer methods (add_customer, change_customer,
enable_customer_again: C5), so NiceGUI keeps its insert_customer,
update_customer and enable_customer as they are. A rename carries the
customer's contacts, assignees and default assignee to the new name in the
user's devops_contacts.yml (spec next-ui-build-8 D3,
work_item_settings.rename_customer), as NiceGUI's entity form does; a new name
with contacts of its own keeps them, with a warning in the user's log, and
the rename is answered as done. A refused rename moves nothing.

Its rates (ticket 05, decision 31): POST /api/customers/{customer_id}/rate-preview
tells what a rate from a day would re-price (preview_rate_change, as NiceGUI's
preview_customer_rate; nothing changes), the PUT's optional `rate` saves one
with the rest in one transaction, and POST
/api/customers/{customer_id}/rates/remove removes a rate change: the earlier
period's rate from its day (remove_rate_change, as set_customer_rate sets it),
409 for the first period or a day no period starts on. Both re-price the
finished entries dated where the rate changes, and say how many.

POST /api/customers/{customer_id}/disable (ticket 03, decision 33) takes the
customer, and its projects with it, off the Time Tracker; Add customer's list
of disabled customers enables it again (spec next-ui-build-3, ticket 04;
decision 43), through POST /api/customers/{customer_id}/enable. It is refused
with 409 "A timer runs on <project>. Stop it first." while one runs on any of
its projects, the check and the disable in one transaction
(disable_idle_customer, C5: NiceGUI keeps its disable_customer).

The user's tracker connection restarts in the background (C8,
core.app.restart_tracker_engine_in_background), never waited for, after an
add with a tracker, an update that touches the tracker connection (the
tracker, its project or the more tracker projects of a customer on a tracker,
or its name: the connections are per customer name), an enable and a
disable; the answers to add, update and enable say whether it does
(`tracker_restarts`). Every write takes a request id (C2): a repeat within 24
hours gets the first answer and changes nothing, the restart included.

A customer the user does not have is a 404, returned as JSON (spec B1):
row-level security hides another user's, so it is not found either. A
tracker the user does not have, in an add or an update, is a 422.
"""

import asyncio
from typing import Annotated

from fastapi import APIRouter, Path, status
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from .. import work_item_settings
from ..core import app as core_app
from ..core.events import user_logger
from ..pg_database import (
    KEEP_COLOR,
    CustomerConflict,
    CustomerDetails as CustomerRow,
    CustomerInfo,
    DisableConflict,
    InvalidCustomer,
    RateConflict,
    RatePlan as RatePlanRow,
)
from .deps import ApiUser, CurrentUser
from .models import (
    AddCustomer,
    ApiError,
    CustomerDetails,
    Customers,
    CustomerSummary,
    Disable,
    EnableCustomer,
    ListedCustomer,
    RateChange,
    RatePeriod,
    RatePlan,
    RemoveRate,
    SavedCustomer,
    UpdateCustomer,
    UpdatedCustomer,
)
from .requests import Answer, RequestIds
from .routes_time import _color as card_color

NO_SUCH_CUSTOMER = "No such customer"

REQUESTS = RequestIds()
"""The customer requests' ids (add, update, a rate change's removal, enable,
disable), each user's, kept for 24 hours."""

router = APIRouter(tags=["customers"])

_NOT_FOUND = {404: {"model": ApiError, "description": "The user has no such customer"}}


@router.get("/customers", response_model=Customers)
async def customers(user: CurrentUser) -> JSONResponse:
    """Every customer of the user's, enabled or not, in the user's order,
    each with its colour (null without one)."""
    rows = await user.call("get_customer_list")
    return JSONResponse(jsonable_encoder(Customers(customers=[_listed(r) for r in rows])))


@router.get("/customers/{customer_id}", response_model=CustomerDetails, responses=_NOT_FOUND)
async def customer(
    user: CurrentUser,
    customer_id: Annotated[int, Path(description="The customer's key")],
) -> JSONResponse:
    """The customer as the customer form shows it: its settings, its tracker
    and its rate periods."""
    try:
        row = await user.call("get_customer_details", customer_id)
    except LookupError:
        # Returned, not raised: NiceGUI turns a raised 404 into its HTML page (spec B1).
        return JSONResponse({"detail": NO_SUCH_CUSTOMER}, status_code=404)
    return JSONResponse(jsonable_encoder(_details(row)))


@router.post(
    "/customers",
    response_model=SavedCustomer,
    status_code=status.HTTP_201_CREATED,
    responses={
        409: {"model": ApiError,
              "description": "A customer of that name exists, enabled or disabled"},
        422: {"description": "A bad value, or a tracker the user does not have"},
    },
)
async def add_customer(user: CurrentUser, body: AddCustomer) -> JSONResponse:
    """Add a customer in SEK with its first hourly rate, and answer its key.
    With a tracker, the user's tracker connection restarts in the
    background. With a request id, a repeat within 24 hours gets the first
    answer and adds nothing."""

    async def add() -> Answer:
        try:
            row = await user.call(
                "add_customer", body.name, body.wage, body.valid_from, color=body.color,
                expected_work_pct=body.expected_work_pct, tracker_name=body.tracker,
                tracker_project=body.tracker_project,
                extra_tracker_projects=body.extra_tracker_projects)
        except CustomerConflict as e:
            return Answer(409, {"detail": str(e)})
        except InvalidCustomer as e:
            return Answer(422, {"detail": str(e)})
        restarts = row.tracker_name is not None
        return Answer(201, _saved(user, row, restarts))

    answer = await REQUESTS.answer(user.key, body.request_id, add)
    return JSONResponse(answer.body, status_code=answer.status)


@router.put(
    "/customers/{customer_id}",
    response_model=UpdatedCustomer,
    responses={
        **_NOT_FOUND,
        409: {"model": ApiError, "description": "Another customer has the name"},
        422: {"description": "A bad value, or a tracker the user does not have"},
    },
)
async def update_customer(
    user: CurrentUser,
    customer_id: Annotated[int, Path(description="The customer's key")],
    body: UpdateCustomer,
) -> JSONResponse:
    """Rename the customer and set its settings, each as given (null clears
    it; the colour left out stays as stored), and with `rate` its hourly rate
    from a day, in one transaction: the entries dated where the rate changes
    are re-priced. Its currency stays. When that touches the tracker
    connection, it restarts in the background. With a request id, a repeat
    within 24 hours gets the first answer and changes nothing."""
    rate = body.rate
    color = body.color if "color" in body.model_fields_set else KEEP_COLOR

    async def update() -> Answer:
        try:
            before = await user.call("get_customer_details", customer_id)
            changed = await user.call(
                "change_customer", customer_id, body.name, color, body.expected_work_pct,
                body.tracker, body.tracker_project, body.extra_tracker_projects,
                wage=rate.wage if rate else None, rate_from=rate.valid_from if rate else None)
        except LookupError:
            return Answer(404, {"detail": NO_SUCH_CUSTOMER})
        except CustomerConflict as e:
            return Answer(409, {"detail": str(e)})
        except InvalidCustomer as e:
            return Answer(422, {"detail": str(e)})
        if changed.customer.customer_name != before.customer_name:
            # Its contacts and assignees follow it, in the user's own file (D3).
            await asyncio.to_thread(work_item_settings.rename_customer, user.config_loader,
                                    before.customer_name, changed.customer.customer_name,
                                    user_logger("Settings", user.key))
        saved = _saved(user, changed.customer, changed.tracker_changed)
        return Answer(200, jsonable_encoder(UpdatedCustomer(
            **saved, entries_repriced=changed.entries_repriced)))

    answer = await REQUESTS.answer(user.key, body.request_id, update)
    return JSONResponse(answer.body, status_code=answer.status)


@router.post(
    "/customers/{customer_id}/rate-preview",
    response_model=RatePlan,
    responses={**_NOT_FOUND, 422: {"description": "A bad value: a negative rate, not a date"}},
)
async def rate_preview(
    user: CurrentUser,
    customer_id: Annotated[int, Path(description="The customer's key")],
    body: RateChange,
) -> JSONResponse:
    """What the rate from its day would re-price, as the customer form tells
    it before saving: the rate periods before and after, and the finished
    entries re-priced with their cost before and after. Nothing changes."""
    try:
        plan = await user.call("preview_rate_change", customer_id, body.wage, body.valid_from)
    except LookupError:
        return JSONResponse({"detail": NO_SUCH_CUSTOMER}, status_code=404)
    except InvalidCustomer as e:
        return JSONResponse({"detail": str(e)}, status_code=422)
    return JSONResponse(jsonable_encoder(_plan(plan)))


@router.post(
    "/customers/{customer_id}/rates/remove",
    response_model=RatePlan,
    responses={
        **_NOT_FOUND,
        409: {"model": ApiError,
              "description": "The first rate period, or a day no period starts on"},
    },
)
async def remove_rate(
    user: CurrentUser,
    customer_id: Annotated[int, Path(description="The customer's key")],
    body: RemoveRate,
) -> JSONResponse:
    """Remove the rate change on its day, and answer what that did: the
    earlier period's rate applies from then until the next change, the
    entries dated in that span re-priced. 409 for the first period, which has
    no earlier rate, and for a day no period starts on. With a request id, a
    repeat within 24 hours gets the first answer and changes nothing."""

    async def remove() -> Answer:
        try:
            plan = await user.call("remove_rate_change", customer_id, body.valid_from)
        except LookupError:
            return Answer(404, {"detail": NO_SUCH_CUSTOMER})
        except RateConflict as e:
            return Answer(409, {"detail": str(e)})
        return Answer(200, jsonable_encoder(_plan(plan)))

    answer = await REQUESTS.answer(user.key, body.request_id, remove)
    return JSONResponse(answer.body, status_code=answer.status)


@router.post("/customers/{customer_id}/enable", response_model=SavedCustomer,
             responses=_NOT_FOUND)
async def enable_customer(
    user: CurrentUser,
    customer_id: Annotated[int, Path(description="The customer's key")],
    body: EnableCustomer,
) -> JSONResponse:
    """Enable a disabled customer again, with its projects, settings and
    rates as they were (no rate change); the user's tracker connection
    restarts in the background. An enabled one stays as it is. With a
    request id, a repeat within 24 hours gets the first answer and changes
    nothing."""

    async def enable() -> Answer:
        try:
            row = await user.call("enable_customer_again", customer_id)
        except LookupError:
            return Answer(404, {"detail": NO_SUCH_CUSTOMER})
        core_app.restart_tracker_engine_in_background(user.key, user.query_engine)
        return Answer(200, jsonable_encoder(SavedCustomer(
            id=row.customer_id, name=row.customer_name, enabled=row.enabled,
            tracker_restarts=True)))

    answer = await REQUESTS.answer(user.key, body.request_id, enable)
    return JSONResponse(answer.body, status_code=answer.status)


@router.post(
    "/customers/{customer_id}/disable",
    response_model=CustomerSummary,
    responses={
        **_NOT_FOUND,
        409: {"model": ApiError, "description": "A timer runs on one of its projects"},
    },
)
async def disable_customer(
    user: CurrentUser,
    customer_id: Annotated[int, Path(description="The customer's key")],
    body: Disable,
) -> JSONResponse:
    """Disable the customer, and answer it as it is then: it and its
    projects leave the Time Tracker, Add customer can enable it again, and
    the user's tracker connection restarts in the background. 409 "A
    timer runs on <project>. Stop it first." while one runs on any of its
    projects. With a request id, a repeat within 24 hours gets the first
    answer and changes nothing."""

    async def disable() -> Answer:
        try:
            row = await user.call("disable_idle_customer", customer_id)
        except LookupError:
            return Answer(404, {"detail": NO_SUCH_CUSTOMER})
        except DisableConflict as e:
            return Answer(409, {"detail": str(e)})
        core_app.restart_tracker_engine_in_background(user.key, user.query_engine)
        return Answer(200, jsonable_encoder(_customer(row)))

    answer = await REQUESTS.answer(user.key, body.request_id, disable)
    return JSONResponse(answer.body, status_code=answer.status)


def _saved(user: ApiUser, row: CustomerRow, restarts: bool) -> dict:
    """An add's or an update's answer; the tracker connection restarted first
    when the change touched it."""
    if restarts:
        core_app.restart_tracker_engine_in_background(user.key, user.query_engine)
    return jsonable_encoder(SavedCustomer(id=row.customer_id, name=row.customer_name,
                                          enabled=row.enabled, tracker_restarts=restarts))


def _customer(row: CustomerInfo) -> CustomerSummary:
    return CustomerSummary(id=row.customer_id, name=row.customer_name, enabled=row.enabled)


def _listed(row: CustomerInfo) -> ListedCustomer:
    return ListedCustomer(id=row.customer_id, name=row.customer_name, enabled=row.enabled,
                          color=card_color(row.color))


def _details(row: CustomerRow) -> CustomerDetails:
    return CustomerDetails(
        id=row.customer_id, name=row.customer_name, enabled=row.enabled,
        color=card_color(row.color), expected_work_pct=row.expected_work_pct,
        currency=row.currency, tracker=row.tracker_name, tracker_project=row.tracker_project,
        extra_tracker_projects=list(row.extra_tracker_projects),
        rates=_periods(row.rates))


def _periods(periods) -> list[RatePeriod]:
    return [RatePeriod(valid_from=p.valid_from, valid_to=p.valid_to, wage=p.wage)
            for p in periods]


def _plan(row: RatePlanRow) -> RatePlan:
    return RatePlan(
        currency=row.currency, wage=row.wage, valid_from=row.valid_from,
        before=_periods(row.before), after=_periods(row.after), entries=row.entries,
        first_day=row.first_day, last_day=row.last_day,
        cost_before=round(float(row.cost_before), 2), cost_after=round(float(row.cost_after), 2))
