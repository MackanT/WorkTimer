"""One work item's API (spec next-ui-build-7 D8, ticket 11): the routes behind
the Board's update drawer, its moves, its comments, Open in tracker and its
branches (spec next-ui-build-8 D8, ticket 08), under
/api/work-items/{customer_id}/{item_id}.

- GET answers the item for the update drawer (WorkItemDetail): work_items.load's
  detail (the tracker's live values written through to the copy, or the
  cached values with connected false or the reason), its tracker's name, type
  and connection, whether that tracker makes git branches (its capability
  `branches`, which tells the Demo's Webshop from its Helpdesk where the kind
  can't; false while not connected), and what its fields offer
  (work_items.options): the states
  of its type, the board columns (none on the task level or where the status
  is the column, Jira) and the assignees from the user's contacts list, read
  from disk, plus the current one.
- PATCH saves {state?, column?, assignee?, priority?, description?} through
  work_items.update: only the keys present are sent, null leaves a field and
  "" unassigns or empties the description. It answers the keys the tracker
  accepted, Jira's warning (a refused transition after the fields saved: 200
  with it) and the item as it is now.
- POST …/move moves the card through work_items.move, {column} on a tab or
  {category} on the combined board, and answers the moved card as GET
  /api/board/items has it (MovedCard), from WorkTimer's copy. When the
  tracker moved it but the copy did not take the whole move (not written, or
  the state without its board column: work_items.MoveResult.copy_follows),
  its `note` is the move's message, which says the rest follows at the next
  sync; else null.
- GET …/comments answers the thread newest first, the times in the user's
  zone and the texts as markdown; POST …/comments posts {text} and answers
  the comment as the tracker then holds it.
- GET …/open answers 303 to the item's page in its tracker (a link the page
  opens in a new tab, so no popup is blocked), or 404 "Could not build the
  <tracker> address for #<id>".
- GET …/branches answers what a branch for the item can be made of, through
  src/work_item_branches.py (the plain module the add's branch uses too):
  the repositories of the item's project, the one named like the project
  first, each with its branches (the default first) and default branch, and
  the suggested name (the tracker's per-type branch template among the
  user's form defaults, else <type>/<id>-<slug>). No repositories: an empty
  list and the reason, "No repositories found — the token may lack Code
  (Read & Write) scope". POST …/branches {repository, name, source} makes the
  branch in that repository (one of the item's project's, else 422) from the
  source branch's tip and links it to the item: 201 {name, repository,
  warning, message}, the warning the tracker's words when the branch was
  made but its link failed ("Branch '<x>' created, but linking it to #<n>
  failed: …"), else null. A tracker without branches (Jira, the Demo
  Helpdesk) answers both with 409 "<tracker> has no git branches".

Every route acts as the signed-in user, on their own tracker engine (the one
their NiceGUI tabs share), and on their enabled customers only: a customer_id
that is not one of them, or an item the customer's cache doesn't hold, is a
404 returned as a JSONResponse (NiceGUI turns a raised one into its HTML
page). The routes never wait for a tracker to connect: while the user's
trackers connect (the start made in the background, as GET /api/board does)
each answers 409 "Connecting to <tracker>…", having no cache to read. A
refusal and a missing connection answer 409 with the tracker's message or
"Not connected to <tracker>", having changed nothing; a bad value is a 422.
The writes are state-changing requests, so the cross-site guard
(src/http_safety.py) refuses another site's.
"""

import asyncio
from datetime import tzinfo
from typing import Annotated
from urllib.parse import urlsplit

from fastapi import APIRouter, Path, status
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse, RedirectResponse

from .. import board_data, work_items
from .. import work_item_branches as item_branches
from .deps import ApiUser, CurrentUser
from .models import (
    MAX_CUSTOMER_KEY,
    MAX_WORK_ITEM_ID,
    AddComment,
    ApiError,
    BoardParent,
    BranchCreated,
    CreateBranch,
    GitRepository,
    MovedCard,
    MoveWorkItem,
    UpdateWorkItem,
    WorkItemBranches,
    WorkItemComment,
    WorkItemDetail,
    WorkItemUpdated,
)
from .routes_board import _card as board_card
from .routes_board import _own_customers, _tracker_kinds
from .routes_tracker import _sync_state

NO_SUCH_CUSTOMER = "No such customer"
NO_SUCH_ITEM = "No such work item"

router = APIRouter(prefix="/work-items/{customer_id}/{item_id}", tags=["work items"])

CustomerId = Annotated[int, Path(gt=0, le=MAX_CUSTOMER_KEY, description="The customer's key")]
ItemId = Annotated[int, Path(gt=0, le=MAX_WORK_ITEM_ID,
                             description="The work item's id in the customer's tracker")]

_NOT_FOUND = {404: {"model": ApiError,
                    "description": "No such customer of the user's, or no such item in its "
                                   "cache"}}
_REFUSED = {409: {"model": ApiError,
                  "description": "The trackers are connecting (\"Connecting to <tracker>…\"), "
                                 "the customer's tracker is not connected (\"Not connected to "
                                 "<tracker>\"), or the tracker refused or failed, in its words"}}
_BAD_VALUE = {422: {"description": "A value that can't be sent: {\"detail\": \"…\"}, or "
                                   "FastAPI's list for a body that fails validation"}}
_NO_BRANCHES = {409: {"model": ApiError,
                      "description": "The trackers are connecting (\"Connecting to "
                                     "<tracker>…\"), the customer's tracker is not connected "
                                     "(\"Not connected to <tracker>\"), it has no git branches "
                                     "(\"<tracker> has no git branches\"), or it refused or "
                                     "failed, in its words; nothing was made"}}


class _Found:
    """The request's item: its customer and the user's ready engine."""

    def __init__(self, customer_id: int, customer: str, engine):
        self.customer_id = customer_id
        self.customer = customer
        self.engine = engine


@router.get("", response_model=WorkItemDetail, responses={**_NOT_FOUND, **_REFUSED})
async def work_item(user: CurrentUser, customer_id: CustomerId, item_id: ItemId) -> JSONResponse:
    """The work item for the update drawer: its tracker's live values (the
    cached ones, read-only, when it is not connected, with connected false),
    and what its fields offer."""
    found = await _find(user, customer_id, item_id)
    if isinstance(found, JSONResponse):
        return found
    detail = await work_items.load(found.engine, found.customer, item_id)
    if detail is None:
        return _not_found(NO_SUCH_ITEM)
    return _answer(await _detail(user, found, detail))


@router.patch(
    "", response_model=WorkItemUpdated, responses={**_NOT_FOUND, **_REFUSED, **_BAD_VALUE})
async def update_work_item(user: CurrentUser, customer_id: CustomerId, item_id: ItemId,
                           body: UpdateWorkItem) -> JSONResponse:
    """Save the keys present to the item's tracker, only those: the fields
    in one call, then the column as a move. "" unassigns or empties the
    description. 200 with the warning when Jira saved the fields but refused
    the transition; 409 when the tracker refused (nothing saved, or the
    fields saved and the column not, as its message says) or is not
    connected."""
    found = await _find(user, customer_id, item_id)
    if isinstance(found, JSONResponse):
        return found
    try:
        result = await work_items.update(found.engine, found.customer, item_id,
                                         body.model_dump(exclude_unset=True))
    except ValueError as e:
        return JSONResponse({"detail": str(e)}, status_code=422)
    if not result.ok:
        return _refused(result.message)
    detail = await work_items.load(found.engine, found.customer, item_id)
    if detail is None:
        return _not_found(NO_SUCH_ITEM)
    return _answer(WorkItemUpdated(sent=list(result.sent), warning=result.warning,
                                   message=result.message,
                                   item=await _detail(user, found, detail)))


@router.post("/move", response_model=MovedCard,
             responses={**_NOT_FOUND, **_REFUSED, **_BAD_VALUE})
async def move_work_item(user: CurrentUser, customer_id: CustomerId, item_id: ItemId,
                         body: MoveWorkItem) -> JSONResponse:
    """Move the card: to a tab's column, or on the combined board to a
    category's first state for its type. The tracker first, WorkTimer's copy
    only once it accepted; answers the card as the copy has it now, with a
    note (the move's message) when the copy did not take the whole move. 409
    with the tracker's message when it refused, or when it is not
    connected."""
    found = await _find(user, customer_id, item_id)
    if isinstance(found, JSONResponse):
        return found
    try:
        moved = await work_items.move(found.engine, found.customer, item_id,
                                      column=body.column, category=body.category)
    except ValueError as e:
        return JSONResponse({"detail": str(e)}, status_code=422)
    if not moved.ok:
        return _refused(moved.message)
    card = board_data.card(found.engine, found.customer, item_id, await _own_customers(user))
    if card is None:
        return _not_found(NO_SUCH_ITEM)
    note = moved.message if moved.copy_follows else None
    return _answer(MovedCard(**dict(board_card(card, await user.timezone())), note=note))


@router.get("/comments", response_model=list[WorkItemComment],
            responses={**_NOT_FOUND, **_REFUSED})
async def work_item_comments(user: CurrentUser, customer_id: CustomerId,
                             item_id: ItemId) -> JSONResponse:
    """The item's comments, newest first, from its tracker: who wrote each,
    when (in the user's zone) and its text as markdown. 409 when the tracker
    is not connected or could not be read, with why."""
    found = await _find(user, customer_id, item_id)
    if isinstance(found, JSONResponse):
        return found
    thread = await work_items.comments(found.engine, found.customer, item_id)
    if thread is None:
        return _not_found(NO_SUCH_ITEM)
    if not thread.ok:
        return _refused(thread.message)
    zone = await user.timezone()
    return _answer([_comment(c, zone) for c in thread.comments])


@router.post("/comments", response_model=WorkItemComment,
             status_code=status.HTTP_201_CREATED,
             responses={**_NOT_FOUND, **_REFUSED, **_BAD_VALUE})
async def add_work_item_comment(user: CurrentUser, customer_id: CustomerId, item_id: ItemId,
                                body: AddComment) -> JSONResponse:
    """Post a comment to the item on its tracker, at once, and answer it as
    the tracker then holds it. 409 with the tracker's message when it
    refused, or "Not connected to <tracker>"."""
    found = await _find(user, customer_id, item_id)
    if isinstance(found, JSONResponse):
        return found
    try:
        posted = await work_items.add_comment(found.engine, found.customer, item_id, body.text)
    except ValueError as e:
        return JSONResponse({"detail": str(e)}, status_code=422)
    if not posted.ok:
        return _refused(posted.message)
    zone = await user.timezone()
    return _answer(_comment(posted.comment, zone), status.HTTP_201_CREATED)


@router.get(
    "/open",
    response_class=RedirectResponse,
    status_code=status.HTTP_303_SEE_OTHER,
    responses={303: {"description": "The item's page in its tracker"},
               404: {"model": ApiError,
                     "description": "No such customer or item, or \"Could not build the "
                                    "<tracker> address for #<id>\" (not connected, or the "
                                    "tracker gave none)"},
               **_REFUSED},
)
async def open_work_item(user: CurrentUser, customer_id: CustomerId, item_id: ItemId):
    """Open in tracker: 303 to the item's page in its customer's tracker, a
    link the page opens in a new tab. 404 when its address can't be built,
    as without a connection."""
    found = await _find(user, customer_id, item_id)
    if isinstance(found, JSONResponse):
        return found
    engine, customer = found.engine, found.customer
    url = None
    if engine.manager is not None and engine.connected(customer):
        try:
            url = await asyncio.to_thread(engine.manager.get_work_item_url, customer, item_id)
        except Exception as e:
            engine.log.warning(f"[BOARD] No address for #{item_id} ({customer}) from "
                               f"{work_items.tracker_label(engine, customer)}: {e}")
    if not _web_address(url):
        name = work_items.tracker_label(engine, customer)
        return _not_found(f"Could not build the {name} address for #{item_id}")
    return RedirectResponse(url, status_code=status.HTTP_303_SEE_OTHER)


@router.get("/branches", response_model=WorkItemBranches,
            responses={**_NOT_FOUND, **_NO_BRANCHES})
async def work_item_branches(user: CurrentUser, customer_id: CustomerId,
                             item_id: ItemId) -> JSONResponse:
    """What a branch for the item can be made of: its project's
    repositories, each with its branches and default branch, and the
    suggested name. No repositories: an empty list and why. 409 for a
    tracker without branches, or one that is not connected."""
    found = await _find(user, customer_id, item_id)
    if isinstance(found, JSONResponse):
        return found
    listed = await item_branches.load(found.engine, found.customer, item_id,
                                      user.config_loader.user_folder)
    if listed is None:
        return _not_found(NO_SUCH_ITEM)
    if not listed.ok:
        return _refused(listed.message)
    return _answer(WorkItemBranches(
        repositories=[git_repository(r) for r in listed.repositories],
        suggested=listed.suggested, message=listed.message))


@router.post("/branches", response_model=BranchCreated, status_code=status.HTTP_201_CREATED,
             responses={**_NOT_FOUND, **_NO_BRANCHES, **_BAD_VALUE})
async def add_work_item_branch(user: CurrentUser, customer_id: CustomerId, item_id: ItemId,
                               body: CreateBranch) -> JSONResponse:
    """Make the branch in one of the item's project's repositories from the
    source branch's latest commit, and link it to the item. 201, with a
    warning when it was made but its link failed; 409 with the tracker's
    message when it refused, or for a tracker without branches; 422 for a
    repository that is not the item's project's."""
    found = await _find(user, customer_id, item_id)
    if isinstance(found, JSONResponse):
        return found
    try:
        made = await item_branches.create(found.engine, found.customer, item_id,
                                          body.repository, body.name, body.source)
    except ValueError as e:
        return JSONResponse({"detail": str(e)}, status_code=422)
    if made is None:
        return _not_found(NO_SUCH_ITEM)
    if not made.ok:
        return _refused(made.message)
    return _answer(BranchCreated(name=made.name, repository=made.repository,
                                 warning=made.warning, message=made.message),
                   status.HTTP_201_CREATED)


# ── internals ───────────────────────────────────────────────────────────────


async def _find(user: ApiUser, customer_id: int, item_id: int) -> _Found | JSONResponse:
    """The user's customer and their ready engine, when the customer's cache
    holds the item; else the answer: 404 for a customer that is not one of
    the user's enabled ones, or an item its cache doesn't hold; 409 while
    the user's trackers connect (started in the background, never waited
    for), and "Not connected to <tracker>" within the pause after a start
    that did not connect (not_connected; spec next-ui-build-7 D17's Q36)."""
    customer = next((c.customer_name for c in await user.call("get_customer_list")
                     if c.enabled and c.customer_id == customer_id), None)
    if customer is None:
        return _not_found(NO_SUCH_CUSTOMER)
    state, engine = await _sync_state(user)
    if engine is None:
        tracker = (await user.call("get_customer_tracker_names")).get(customer)
        if state == "connecting" and tracker:
            return _refused(f"Connecting to {tracker}…")
        if state == "not_connected" and tracker:
            return _refused(f"Not connected to {tracker}")
        return _not_found(NO_SUCH_ITEM)
    if board_data.cached_row(engine, customer, item_id) is None:
        return _not_found(NO_SUCH_ITEM)
    return _Found(customer_id, customer, engine)


async def _detail(user: ApiUser, found: _Found, detail: work_items.Detail) -> WorkItemDetail:
    engine = found.engine
    offered = await asyncio.to_thread(work_items.options, engine, user.config_loader, detail)
    tracker = engine.tracker_name(found.customer)
    kinds = _tracker_kinds(await user.call("get_tracker_types"))
    parent = detail.parent
    return WorkItemDetail(
        customer_id=found.customer_id, customer=detail.customer, project=detail.project,
        id=detail.id, type=detail.type, title=detail.title,
        parent=BoardParent(id=parent.id, type=parent.type, title=parent.title)
        if parent is not None else None,
        state=detail.state, column=detail.column, done_half=detail.done_half,
        assignee=detail.assignee, priority=detail.priority, description=detail.description,
        tracker=tracker, kind=kinds.get(tracker), connected=detail.connected,
        branches=bool(detail.connected and engine.capabilities(found.customer).branches),
        message=detail.message, state_options=list(offered.states),
        column_options=list(offered.columns), assignee_options=list(offered.assignees))


def git_repository(repo: item_branches.Repository) -> GitRepository:
    """A repository as the API answers it (here and in the add's choices)."""
    return GitRepository(id=repo.id, name=repo.name, default_branch=repo.default_branch,
                         branches=list(repo.branches))


def _comment(comment: work_items.Comment, zone: tzinfo) -> WorkItemComment:
    created = comment.created
    return WorkItemComment(
        author=comment.author,
        created=created.astimezone(zone).replace(microsecond=0) if created else None,
        text=comment.text)


def _web_address(url) -> bool:
    """An http(s) address with a host: the only kind the redirect goes to."""
    if not isinstance(url, str) or not url:
        return False
    parts = urlsplit(url)
    return parts.scheme in ("http", "https") and bool(parts.netloc)


def _answer(model, status_code: int = status.HTTP_200_OK) -> JSONResponse:
    return JSONResponse(jsonable_encoder(model), status_code=status_code)


def _refused(detail: str | None) -> JSONResponse:
    return JSONResponse({"detail": detail or "The tracker refused"}, status_code=409)


def _not_found(detail: str) -> JSONResponse:
    # Returned, not raised: NiceGUI turns a raised 404 into its HTML page.
    return JSONResponse({"detail": detail}, status_code=404)
