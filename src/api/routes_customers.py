"""Customers (spec next-ui-build-2): the Time Tracker's customer menu.

POST /api/customers/{customer_id}/disable (ticket 03, decision 33) takes the
customer, and its projects with it, off the Time Tracker; the Data Input page
enables it again. It is refused with 409 "A timer runs on <project>. Stop it
first." while one runs on any of its projects, the check and the disable in
one transaction (disable_idle_customer, C5: NiceGUI keeps its
disable_customer). Then the user's tracker connection restarts in the
background, as NiceGUI's Disable customer restarts it
(core.app.restart_tracker_engine_in_background, C8), never waited for. A
request id makes a repeat within 24 hours get the first answer and change
nothing, the restart included (C2).

A customer the user does not have is a 404, returned as JSON (spec B1):
row-level security hides another user's, so it is not found either.
"""

from typing import Annotated

from fastapi import APIRouter, Path
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from ..core import app as core_app
from ..pg_database import CustomerInfo, DisableConflict
from .deps import CurrentUser
from .models import ApiError, CustomerSummary, Disable
from .requests import Answer, RequestIds

NO_SUCH_CUSTOMER = "No such customer"

REQUESTS = RequestIds()
"""The customer requests' ids (disable), each user's, kept for 24 hours."""

router = APIRouter(tags=["customers"])


@router.post(
    "/customers/{customer_id}/disable",
    response_model=CustomerSummary,
    responses={
        404: {"model": ApiError, "description": "The user has no such customer"},
        409: {"model": ApiError, "description": "A timer runs on one of its projects"},
    },
)
async def disable_customer(
    user: CurrentUser,
    customer_id: Annotated[int, Path(description="The customer's key")],
    body: Disable,
) -> JSONResponse:
    """Disable the customer, and answer it as it is then: it and its
    projects leave the Time Tracker, the Data Input page can enable it again,
    and the user's tracker connection restarts in the background. 409 "A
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


def _customer(row: CustomerInfo) -> CustomerSummary:
    return CustomerSummary(id=row.customer_id, name=row.customer_name, enabled=row.enabled)
