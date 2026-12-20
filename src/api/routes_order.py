"""Edit order (spec next-ui-build-2, ticket 09; decision 35): the order of the
Time Tracker's cards and of each card's projects.

GET /api/customers/{customer_id}/usage is what a card's "Sort by use (60
days)" sorts by: the hours logged on each of the customer's projects over the
last 60 days on the user's calendar, a running timer counted up to now
(get_recent_project_hours, NiceGUI's "Sort projects by usage"). A project
without time there is not listed.

PUT /api/order saves every position at once, in one transaction
(save_sort_order): the customers in their cards' order, and each customer's
projects in its card's. Every key is checked first: a customer or project the
user does not have, or a project listed under another customer than its own,
is a 404 and nothing is saved. Customers and projects are disabled, never
deleted, so a key found then is there when the order is saved. A save that
fails is an error (a 500), never a false success (decision 36), and its
request id is not kept: a retry saves again. A request id (C2) makes a repeat
within 24 hours get the first answer: it saves nothing again.

A customer or project the user does not have is a 404, returned as JSON (spec
B1): row-level security hides another user's, so it is not found either.
"""

from typing import Annotated

from fastapi import APIRouter, Path
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from .deps import CurrentUser
from .models import ApiError, CustomerUsage, ProjectUsage, SavedOrder, SaveOrder
from .requests import Answer, RequestIds

NO_SUCH_CUSTOMER = "No such customer"
NO_SUCH_PROJECT = "No such project"

REQUESTS = RequestIds()
"""The order requests' ids, each user's, kept for 24 hours."""

router = APIRouter(tags=["order"])


@router.get(
    "/customers/{customer_id}/usage",
    response_model=CustomerUsage,
    responses={404: {"model": ApiError, "description": "The user has no such customer"}},
)
async def customer_usage(
    user: CurrentUser,
    customer_id: Annotated[int, Path(description="The customer's key")],
) -> JSONResponse:
    """The hours logged on each of the customer's projects in the last 60
    days (running timers up to now), by project key; projects without any
    are left out."""
    try:
        await user.call("get_customer_projects", customer_id)
    except LookupError:
        return JSONResponse({"detail": NO_SUCH_CUSTOMER}, status_code=404)
    rows = await user.call("get_recent_project_hours", customer_id)
    usage = CustomerUsage(customer_id=customer_id, projects=[
        ProjectUsage(project_id=int(row.project_id), hours=float(row.h or 0))
        for row in rows.itertuples(index=False)])
    return JSONResponse(jsonable_encoder(usage))


@router.put(
    "/order",
    response_model=SavedOrder,
    responses={404: {"model": ApiError,
                     "description": "The user has no such customer or project, or the project "
                                    "is another customer's"}},
)
async def save_order(user: CurrentUser, body: SaveOrder) -> JSONResponse:
    """Save the cards' order and each card's projects' order, all in one
    transaction, and answer the order saved. 404 when a key is not the
    user's, or a project not its customer's: then nothing is saved. With a
    request id, a repeat within 24 hours gets the first answer and saves
    nothing."""

    async def save() -> Answer:
        names = {c.customer_id: c.customer_name for c in await user.call("get_customer_list")}
        if any(customer not in names for customer in [*body.customers, *body.projects]):
            return Answer(404, {"detail": NO_SUCH_CUSTOMER})
        project_orders = {}
        for customer, ids in body.projects.items():
            try:
                rows = await user.call("get_customer_projects", customer)
            except LookupError:
                return Answer(404, {"detail": NO_SUCH_CUSTOMER})
            projects = {p.project_id: p.project_name for p in rows}
            if any(project not in projects for project in ids):
                return Answer(404, {"detail": NO_SUCH_PROJECT})
            project_orders[customer] = [(project, projects[project]) for project in ids]
        # Raises when saving fails (decision 36): a 500, and the id is not kept.
        await user.call("save_sort_order",
                        [(customer, names[customer]) for customer in body.customers],
                        project_orders)
        return Answer(200, jsonable_encoder(
            SavedOrder(customers=body.customers, projects=body.projects)))

    answer = await REQUESTS.answer(user.key, body.request_id, save)
    return JSONResponse(answer.body, status_code=answer.status)
