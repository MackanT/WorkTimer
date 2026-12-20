"""The stop dialog's tracker section (spec next-ui-build-1, ticket 08; B7).

GET /api/tracker/options?project_id= answers what the section offers for a
timer on the project, as the NiceGUI dialog lists it (src/tracker_options.py):
the customer's tracker projects when it has several, the listed one's open
work items with the project's default item and its subtree first, the default
item preselected. A customer without a tracker gets {"available": false}.

The user's tracker engine is the one their NiceGUI tabs use (decision 23):
the API starts it the first time it needs it, and never waits for it (spec
B18): the start runs in the background, one per user
(core.app.start_tracker_engine_in_background), and the options answer at
once, `syncing` with no items, until it has connected; its first sync then
runs in the background too (`syncing`), and the list holds what was cached
meanwhile. The dialog loads the options again while they say `syncing`. A
start that did not connect starts a 60 s pause for the user, shared with
their NiceGUI tabs: meanwhile the options answer {"available": false} and
start nothing.

store_comment() is the stop's "Store to tracker" (routes_timers.py): the
comment posted to the work item off the event loop, the tracker's message
answered; a tracker that fails never undoes the entry. It uses only an
engine that is ready and never starts one: without one it answers "Tracker
not connected yet".

The customer form's tracker section (spec next-ui-build-2, ticket 04;
decision 31): GET /api/trackers lists the user's trackers, and GET
/api/trackers/{name}/projects the tracker projects it offers for one (C7):
those a ready engine lists for one of the user's customers on that tracker
(`live`), else the tracker projects and more tracker projects their
customers on it use. It never connects and never waits (B18): a typed name
works too.
"""

import asyncio
import logging
from typing import Annotated

import pandas as pd
from fastapi import APIRouter, Path, Query
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from ..tracker_options import default_item, tracker_choices
from ..core import app as core_app
from .deps import ApiUser, CurrentUser
from .models import (
    ApiError,
    Tracker,
    TrackerItem,
    TrackerOptions,
    TrackerProjects,
    Trackers,
    TrackerStored,
)

NO_SUCH_PROJECT = "No such project"
NO_SUCH_TRACKER = "No such tracker"
NOT_CONNECTED_YET = "Tracker not connected yet"

logger = logging.getLogger(__name__)

router = APIRouter(tags=["tracker"])


@router.get(
    "/tracker/options",
    response_model=TrackerOptions,
    responses={404: {"model": ApiError, "description": "The user has no such project"}},
)
async def tracker_options(
    user: CurrentUser,
    project_id: Annotated[int, Query(description="The project the timer runs on")],
    tracker_project: Annotated[str | None, Query(
        description="List this tracker project's items (one of the customer's) instead "
                    "of the default item's, or the main one")] = None,
) -> JSONResponse:
    """The tracker section of the stop dialog for a timer on the project:
    available false when its customer has no connected tracker. Never waits
    for a connection: when the user's tracker engine is not running yet and
    the customer has a tracker, it is started in the background and the
    answer, at once, is syncing with no items; load the options again while
    they say syncing. Within the 60 s after a start that did not connect,
    available false, and nothing is started."""
    project = await project_tracker(user, project_id)
    if project is None:
        # Returned, not raised: NiceGUI turns a raised 404 into its HTML page (spec B1).
        return JSONResponse({"detail": NO_SUCH_PROJECT}, status_code=404)
    customer, default_id = project
    engine = core_app.get_tracker_engine(user.key)
    if engine is None and await has_tracker(user, customer) and \
            core_app.start_tracker_engine_in_background(user.key, user.query_engine):
        options = TrackerOptions(available=True, syncing=True, projects=[], project=None,
                                 items=[], selected_id=None, default_id=default_id)
        return JSONResponse(jsonable_encoder(options))
    if engine is None or not engine.has_customer_connection(customer):
        options = TrackerOptions(available=False, syncing=False, projects=[], project=None,
                                 items=[], selected_id=None, default_id=default_id)
        return JSONResponse(jsonable_encoder(options))
    choices = tracker_choices(engine, customer, default_id, tracker_project)
    options = TrackerOptions(
        available=True, syncing=bool(engine.syncing), projects=choices.projects,
        project=choices.project,
        items=[TrackerItem(id=o.id, label=o.label, recommended=o.recommended)
               for o in choices.items],
        selected_id=choices.selected_id, default_id=default_id)
    return JSONResponse(jsonable_encoder(options))


@router.get("/trackers", response_model=Trackers)
async def trackers(user: CurrentUser) -> JSONResponse:
    """The user's trackers by name, each with its type: the customer form's
    Tracker choices."""
    rows = await user.call("get_tracker_list")
    listed = Trackers(trackers=[Tracker(name=r.tracker_name, type=r.integration_type)
                                for r in rows])
    return JSONResponse(jsonable_encoder(listed))


# {tracker_name:path}: a tracker's name may hold a "/", which the browser sends as %2F.
@router.get(
    "/trackers/{tracker_name:path}/projects",
    response_model=TrackerProjects,
    responses={404: {"model": ApiError, "description": "The user has no such tracker"}},
)
async def tracker_projects(
    user: CurrentUser,
    tracker_name: Annotated[str, Path(description="The tracker's name")],
) -> JSONResponse:
    """The tracker projects the customer form offers for the tracker: those
    the user's ready tracker engine lists for one of their customers on it
    (live), else those their customers on it use, main and more. Never
    connects and never waits: a typed name works too."""
    try:
        use = await user.call("get_tracker_use", tracker_name)
    except LookupError:
        return JSONResponse({"detail": NO_SUCH_TRACKER}, status_code=404)
    engine = core_app.get_tracker_engine(user.key)
    listed = engine.get_available_projects() if engine is not None else {}
    for customer in use.customers:
        if listed.get(customer):
            projects = TrackerProjects(projects=list(listed[customer]), live=True)
            return JSONResponse(jsonable_encoder(projects))
    projects = TrackerProjects(projects=list(use.projects), live=False)
    return JSONResponse(jsonable_encoder(projects))


async def project_tracker(user: ApiUser, project_id: int) -> tuple[str, int | None] | None:
    """The project's customer and default work item (None: none), or None
    when the user has no such project."""
    df = await user.call("get_data_input_list")
    rows = df[df["project_id"] == project_id]
    if rows.empty:
        return None
    row = rows.iloc[0]
    git_id = row["git_id"]
    return str(row["customer_name"]), (None if pd.isna(git_id)
                                       else default_item(git_id))


async def has_tracker(user: ApiUser, customer: str) -> bool:
    """`customer` has a tracker set up: only then is the user's engine
    started, so a user without one never starts an engine."""
    connections = await user.call("get_tracker_connections")
    return not connections.empty and customer in set(connections["customer_name"])


async def store_comment(user: ApiUser, project_id: int, work_item_id: int,
                        comment: str | None) -> TrackerStored:
    """Post `comment` to the work item on the tracker of the project's
    customer, in a worker thread (a blocking network call), as the NiceGUI
    dialog's "Store to tracker" does; what the tracker answered. Only with
    the user's engine ready: this never starts one (spec B18). Never raises:
    the entry is saved already."""
    try:
        engine = core_app.get_tracker_engine(user.key)
        if engine is None or engine.manager is None:
            return TrackerStored(stored=False, message=NOT_CONNECTED_YET)
        project = await project_tracker(user, project_id)
        if project is None or not engine.has_customer_connection(project[0]):
            customer = project[0] if project else f"project {project_id}"
            return TrackerStored(stored=False, message=f"No tracker connection for {customer}")
        stored, message = await asyncio.to_thread(
            engine.manager.save_comment, customer_name=project[0], comment=comment or "",
            git_id=work_item_id)
        return TrackerStored(stored=bool(stored), message=str(message))
    except Exception as e:
        logger.warning(f"Storing the comment to work item {work_item_id} failed: {e}")
        return TrackerStored(stored=False, message=f"Could not store to the tracker: {e}")
