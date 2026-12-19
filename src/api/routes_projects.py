"""Projects (spec next-ui-build-2, ticket 02): the Time Tracker's project form.

GET /api/projects lists a customer's projects, enabled or not, with their
default work items: the names the form checks as you type, and an Update's
work item. POST /api/projects adds one to an enabled customer; a disabled
project of that name is enabled again instead (decision 32), and an enabled
one's name is refused with 409 "<name> already exists". PUT
/api/projects/{project_id} renames a project and sets its default work item,
null clearing it; 409 for a name another of the customer's projects has,
enabled or not. Both write through new typed data-layer methods (add_project,
change_project: spec C5), so NiceGUI keeps its insert_project and
update_project as they are, and take request ids (C2): a repeat within 24
hours gets the first answer and changes nothing.

POST /api/projects/{project_id}/disable (ticket 03, decision 33) takes the
project off the Time Tracker; the Data Input page enables it again. It is
refused with 409 "A timer runs on <name>. Stop it first." while one runs on
it, the check and the disable in one transaction (disable_idle_project, C5:
NiceGUI keeps its disable_project), and takes a request id too.

A customer or project the user does not have is a 404, returned as JSON (spec
B1): row-level security hides another user's, so it is not found either.
"""

from typing import Annotated

from fastapi import APIRouter, Path, Query, status
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from ..pg_database import DisableConflict, ProjectConflict, ProjectInfo
from .deps import CurrentUser
from .models import (
    AddedProject,
    AddProject,
    ApiError,
    CustomerProjects,
    Disable,
    Project,
    UpdateProject,
)
from .requests import Answer, RequestIds

NO_SUCH_CUSTOMER = "No such customer"
NO_SUCH_PROJECT = "No such project"

REQUESTS = RequestIds()
"""The project requests' ids (add, update, disable), each user's, kept for 24 hours."""

router = APIRouter(tags=["projects"])


@router.get(
    "/projects",
    response_model=CustomerProjects,
    responses={404: {"model": ApiError, "description": "The user has no such customer"}},
)
async def customer_projects(
    user: CurrentUser,
    customer_id: Annotated[int, Query(description="The customer whose projects to list")],
) -> JSONResponse:
    """Every project of the customer, enabled or not, in the user's order,
    each with its default work item."""
    try:
        rows = await user.call("get_customer_projects", customer_id)
    except LookupError:
        return JSONResponse({"detail": NO_SUCH_CUSTOMER}, status_code=404)
    projects = CustomerProjects(projects=[_project(row) for row in rows])
    return JSONResponse(jsonable_encoder(projects))


@router.post(
    "/projects",
    response_model=AddedProject,
    status_code=status.HTTP_201_CREATED,
    responses={
        404: {"model": ApiError, "description": "The user has no such customer"},
        409: {"model": ApiError,
              "description": "The customer has an enabled project of that name, or it is "
                             "disabled"},
    },
)
async def add_project(user: CurrentUser, body: AddProject) -> JSONResponse:
    """Add a project to the customer, or enable its disabled project of that
    name again (`enabled_again`), and answer its key. With a request id, a
    repeat within 24 hours gets the first answer and adds nothing."""

    async def add() -> Answer:
        try:
            added = await user.call("add_project", body.customer_id, body.name,
                                    body.work_item_id)
        except LookupError:
            return Answer(404, {"detail": NO_SUCH_CUSTOMER})
        except ProjectConflict as e:
            return Answer(409, {"detail": str(e)})
        return Answer(201, jsonable_encoder(
            AddedProject(id=added.project_id, enabled_again=added.enabled_again)))

    answer = await REQUESTS.answer(user.key, body.request_id, add)
    return JSONResponse(answer.body, status_code=answer.status)


@router.put(
    "/projects/{project_id}",
    response_model=Project,
    responses={
        404: {"model": ApiError, "description": "The user has no such project"},
        409: {"model": ApiError,
              "description": "Another project of the customer has the name"},
    },
)
async def update_project(
    user: CurrentUser,
    project_id: Annotated[int, Path(description="The project's key")],
    body: UpdateProject,
) -> JSONResponse:
    """Rename the project and set its default work item (null clears it),
    and answer it as it is then. With a request id, a repeat within 24 hours
    gets the first answer and changes nothing."""

    async def update() -> Answer:
        try:
            row = await user.call("change_project", project_id, body.name, body.work_item_id)
        except LookupError:
            return Answer(404, {"detail": NO_SUCH_PROJECT})
        except ProjectConflict as e:
            return Answer(409, {"detail": str(e)})
        return Answer(200, jsonable_encoder(_project(row)))

    answer = await REQUESTS.answer(user.key, body.request_id, update)
    return JSONResponse(answer.body, status_code=answer.status)


@router.post(
    "/projects/{project_id}/disable",
    response_model=Project,
    responses={
        404: {"model": ApiError, "description": "The user has no such project"},
        409: {"model": ApiError, "description": "A timer runs on the project"},
    },
)
async def disable_project(
    user: CurrentUser,
    project_id: Annotated[int, Path(description="The project's key")],
    body: Disable,
) -> JSONResponse:
    """Disable the project, and answer it as it is then: it leaves the Time
    Tracker, and the Data Input page can enable it again. 409 "A timer runs
    on <project>. Stop it first." while one does. With a request id, a
    repeat within 24 hours gets the first answer and changes nothing."""

    async def disable() -> Answer:
        try:
            row = await user.call("disable_idle_project", project_id)
        except LookupError:
            return Answer(404, {"detail": NO_SUCH_PROJECT})
        except DisableConflict as e:
            return Answer(409, {"detail": str(e)})
        return Answer(200, jsonable_encoder(_project(row)))

    answer = await REQUESTS.answer(user.key, body.request_id, disable)
    return JSONResponse(answer.body, status_code=answer.status)


def _project(row: ProjectInfo) -> Project:
    return Project(id=row.project_id, customer_id=row.customer_id, name=row.project_name,
                   enabled=row.enabled, work_item_id=row.work_item_id)
