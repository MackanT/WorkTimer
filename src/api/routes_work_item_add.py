"""Adding a work item (spec next-ui-build-8 D7, ticket 07): the add form's
choices and the create, through src/work_item_add.py, the plain module
NiceGUI's add dialog creates through too.

- GET /api/work-items/new answers the form's choices. Without customer_id:
  the customers it offers (work_item_add.add_customers: the user's enabled
  customers whose own tracker is connected, also those without cached items),
  each with its colour, tracker, tracker projects and main one, and the
  trackers' state as GET /api/tracker/sync says it (no customers unless
  ready). With customer_id (and optional project and type): also that
  customer's choices (work_item_add.options) for the project (the main one
  unless another of the customer's is asked for) and the type (the
  project's preferred one unless another of its types is asked for), the
  answer naming which: the types root → leaf, the type's states, board
  columns, parents, whether Source and Contact person show, the customer's
  assignees, contacts and default assignee, the user's tags, the form
  defaults, the description template with its placeholders, today in the
  user's zone (its {{today}}), whether the status is the board column (the
  form's "Status"), the capabilities, and with branches the project's
  first repository (where the add's branch is made), its branches and
  default branch (none where the project has no repositories).
- POST /api/work-items creates the item through work_item_add.create on the
  customer's own tracker, its values first checked against those choices
  for its own project and type (work_item_add.check: 422 for a project,
  type, state, parent or initial column they lack, a tag holding ";", which
  Azure would split in two, or a branch on a tracker without branches;
  lengths as the Update's). 201 {id, title, warnings, branch}: each
  step that failed once the item existed is a warning, and branch names the
  git branch made (its name, the new id filled in, and its repository),
  also one made but not linked, which a warning names too; null when none
  was asked for or it could not be made. A refused create is a 409 with the
  tracker's message, and nothing was made. The add writes
  nothing to WorkTimer's copy: as NiceGUI's add does, it starts the
  incremental sync (in the background, never waited for), which brings the
  new item into it; GET /api/tracker/sync says running from the answer on,
  until the sync has ended.

Only these two paths: under /work-items/ nothing but routes_work_items'
item router may have two segments, since FastAPI takes the first path that
matches and would read /work-items/<a>/<b> as {customer_id}/{item_id} (spec
D7's note).

Every route acts as the signed-in user (401 without one), on their own
tracker engine and their enabled customers only: a customer_id that is not
one of them is a 404, returned as a JSONResponse (NiceGUI turns a raised one
into its HTML page). They never wait for a tracker to connect: with a
customer, 409 "Connecting to <tracker>…" while the user's trackers connect
(started in the background, as GET /api/board starts them), "Not connected
to <tracker>" when the customer's own tracker is not connected, or
"<customer> has no tracker". The create is a state-changing request, so the
cross-site guard (src/http_safety.py) refuses another site's.
"""

import asyncio
from typing import Annotated

from fastapi import APIRouter, Query, status
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from .. import clock, work_item_add
from .deps import ApiUser, CurrentUser
from .models import (
    MAX_CUSTOMER_KEY,
    MAX_FIELD_CHARS,
    AddedBranch,
    AddWorkItem,
    ApiError,
    NewWorkItem,
    NewWorkItemCapabilities,
    NewWorkItemChoices,
    NewWorkItemCustomer,
    NewWorkItemDefaults,
    NewWorkItemParent,
    NewWorkItemTag,
    NewWorkItemType,
    WorkItemAdded,
)
from .routes_board import _tracker_kinds
from .routes_tracker import _sync_state
from .routes_work_item_images import _connected, _customer
from .routes_work_items import git_repository

NO_SUCH_CUSTOMER = "No such customer"

router = APIRouter(prefix="/work-items", tags=["work items"])

SYNCS_AFTER_ADD: set = set()
"""The incremental syncs the adds started, each held until it ends."""

_NOT_FOUND = {404: {"model": ApiError,
                    "description": f"No such customer of the user's (\"{NO_SUCH_CUSTOMER}\")"}}
_REFUSED = {409: {"model": ApiError,
                  "description": "The trackers are connecting (\"Connecting to <tracker>…\"), "
                                 "the customer's tracker is not connected (\"Not connected to "
                                 "<tracker>\") or it has none (\"<customer> has no tracker\")"}}
_BAD_VALUE = {422: {"description": "A value the choices do not offer: {\"detail\": \"…\"}, or "
                                   "FastAPI's list for a request that fails validation"}}


@router.get("/new", response_model=NewWorkItem,
            responses={**_NOT_FOUND, **_REFUSED, **_BAD_VALUE})
async def new_work_item(
    user: CurrentUser,
    customer_id: Annotated[int | None, Query(
        gt=0, le=MAX_CUSTOMER_KEY,
        description="The customer whose choices to answer too; none: the customers only")
    ] = None,
    project: Annotated[str | None, Query(
        min_length=1, max_length=MAX_FIELD_CHARS,
        description="One of the customer's tracker projects; the main one without it (or for "
                    "one that is not the customer's)")] = None,
    wtype: Annotated[str | None, Query(
        alias="type", min_length=1, max_length=MAX_FIELD_CHARS,
        description="The work-item type the choices are for; the project's preferred one "
                    "without it (or for one that is not the project's)")] = None,
) -> JSONResponse:
    """The add form's choices: the customers it offers and, with a
    customer_id, that customer's choices for the project and type. Never
    waits for a connection: without a customer the customers are listed only
    once the trackers are ready (state); with one, 409 while they are not."""
    if customer_id is None:
        state, engine = await _sync_state(user)
        customers = await _customers(user, engine) if state == "ready" else []
        return _answer(NewWorkItem(state=state, customers=customers, choices=None))
    customer = await _customer(user, customer_id)
    if customer is None:
        return _not_found(NO_SUCH_CUSTOMER)
    engine = await _connected(user, customer)
    if isinstance(engine, JSONResponse):
        return engine
    offered = await asyncio.to_thread(work_item_add.options, engine, user.config_loader,
                                      customer, project, wtype)
    kinds = _tracker_kinds(await user.call("get_tracker_types"))
    today = clock.today_local(await user.timezone())
    return _answer(NewWorkItem(state="ready", customers=await _customers(user, engine),
                               choices=_choices(customer_id, offered, kinds, today)))


@router.post("", response_model=WorkItemAdded, status_code=status.HTTP_201_CREATED,
             responses={
                 **_NOT_FOUND,
                 409: {"model": ApiError,
                       "description": "Nothing was made: the tracker refused the create, in "
                                      "its words, or the trackers are connecting (\"Connecting "
                                      "to <tracker>…\"), the customer's tracker is not "
                                      "connected (\"Not connected to <tracker>\") or it has "
                                      "none (\"<customer> has no tracker\")"},
                 **_BAD_VALUE})
async def add_work_item(user: CurrentUser, body: AddWorkItem) -> JSONResponse:
    """Create the work item on the customer's own tracker, then its steps
    (staged images, the initial board column, the branch), and start the
    incremental sync that brings it into WorkTimer's copy. 201 with its id,
    title, a warning for each step that failed once it existed and the
    branch made; 409 with the tracker's message when it refused the
    create."""
    customer = await _customer(user, body.customer_id)
    if customer is None:
        return _not_found(NO_SUCH_CUSTOMER)
    engine = await _connected(user, customer)
    if isinstance(engine, JSONResponse):
        return engine
    values = body.model_dump(exclude={"customer_id"})
    try:
        # The check needs no repository: the create lists no branches.
        offered = await asyncio.to_thread(work_item_add.options, engine, user.config_loader,
                                          customer, body.project, body.type,
                                          with_repository=False)
        work_item_add.check(offered, values)
        added = await work_item_add.create(engine, customer, values,
                                           settings_folder=user.config_loader.user_folder)
    except work_item_add.AddRefused as refused:
        return _refused(refused.message)
    except ValueError as e:
        return JSONResponse({"detail": str(e)}, status_code=422)
    _sync_after_add(engine)
    # One turn of the loop: the sync has begun (sync_running) before the answer.
    await asyncio.sleep(0)
    made = added.branch
    branch = AddedBranch(name=made.name, repository=made.repository) if made else None
    return _answer(WorkItemAdded(id=added.id, title=added.title, warnings=list(added.warnings),
                                 branch=branch),
                   status.HTTP_201_CREATED)


# ── internals ───────────────────────────────────────────────────────────────


async def _customers(user: ApiUser, engine) -> list[NewWorkItemCustomer]:
    """The customers the add form offers, in the Time Tracker's order."""
    rows = work_item_add.add_customers(engine, await user.call("get_customer_list"))
    kinds = _tracker_kinds(await user.call("get_tracker_types"))
    customers = []
    for row in rows:
        name = row.customer_name
        projects = list(engine.projects(name) or [])
        tracker = engine.tracker_name(name)
        customers.append(NewWorkItemCustomer(
            customer_id=row.customer_id, customer=name, color=row.color, tracker=tracker,
            kind=kinds.get(tracker), projects=projects,
            main_project=projects[0] if projects else None))
    return customers


def _choices(customer_id: int, offered: work_item_add.Choices, kinds: dict,
             today) -> NewWorkItemChoices:
    people, defaults, caps = offered.contacts, offered.defaults, offered.capabilities
    return NewWorkItemChoices(
        customer_id=customer_id, customer=offered.customer, tracker=offered.tracker,
        kind=kinds.get(offered.tracker), projects=list(offered.projects),
        project=offered.project,
        types=[NewWorkItemType(name=t, preferred=t == offered.preferred) for t in offered.types],
        type=offered.type, states=list(offered.states), columns=list(offered.columns),
        status_is_column=offered.status_is_column, takes_parent=offered.takes_parent,
        parents=[NewWorkItemParent(id=p.id, type=p.type, title=p.title)
                 for p in offered.parents],
        shows_source=offered.shows_source, assignees=list(people.assignees),
        contacts=list(people.contacts), default_assignee=people.default_assignee,
        tags=[NewWorkItemTag(name=t.name, icon=t.icon, color=t.color) for t in offered.tags],
        defaults=NewWorkItemDefaults(
            state=defaults.state, priority=defaults.priority, column=defaults.column,
            source=defaults.source, contact_person=defaults.contact_person,
            branch_template=defaults.branch_template),
        template=offered.template, placeholders=list(offered.placeholders), today=today,
        capabilities=NewWorkItemCapabilities(attachments=bool(caps.attachments),
                                             staging=bool(caps.attachments_require_item),
                                             branches=bool(caps.branches)),
        repository=git_repository(offered.repository) if offered.repository else None)


def _sync_after_add(engine) -> None:
    """Start the incremental sync in the background, as NiceGUI's add runs
    it after a create: it brings the new item into WorkTimer's copy. Held in
    SYNCS_AFTER_ADD until it ends."""
    task = asyncio.create_task(_incremental_sync(engine))
    SYNCS_AFTER_ADD.add(task)
    task.add_done_callback(SYNCS_AFTER_ADD.discard)


async def _incremental_sync(engine) -> None:
    try:
        await engine.refresh_tracker_data(incremental=True)
    except Exception as e:  # logged: the add itself is done
        engine.log.error(f"[ADD] The sync after the add failed: {e}")


def _answer(model, status_code: int = status.HTTP_200_OK) -> JSONResponse:
    return JSONResponse(jsonable_encoder(model), status_code=status_code)


def _refused(detail: str | None) -> JSONResponse:
    return JSONResponse({"detail": detail or "The tracker refused"}, status_code=409)


def _not_found(detail: str) -> JSONResponse:
    # Returned, not raised: NiceGUI turns a raised 404 into its HTML page.
    return JSONResponse({"detail": detail}, status_code=404)
