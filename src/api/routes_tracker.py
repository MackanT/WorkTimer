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

The Trackers drawer (spec next-ui-build-3, ticket 05; decisions 39, 40):
GET /api/trackers also says each tracker's address, whether a token the
server can read is stored (a backup restored without its `.pat_key` holds
one it can't: has_token false, no Jira email, one WARNING per process;
ticket 14), its expiry, its enabled customers, its disabled ones (a delete
takes it off them too: decision 49, Q21) and, for Jira, the account email
(C9: read from the decrypted credentials here, the part before the ":"
only). POST /api/trackers adds one, PUT /api/trackers/{name} changes one (an
empty token or Jira email keeps the stored one, a null expiry clears it, the
type stays; keeping a stored token the server can't read is a 422 asking
for it again) and POST /api/trackers/{name}/delete deletes one, its
customers detached; they write through the typed add_tracker, change_tracker
and remove_tracker (C4), so NiceGUI keeps insert_tracker, update_tracker and
delete_tracker as they are. A name the user has is a 409, a value a tracker
needs and lacks a 422, a tracker the user does not have a 404 (row-level
security hides another user's), and a token the server can't encrypt (its
setup, not the input) a 503 that saves nothing. A rename carries the
tracker's form defaults to the new name in the user's tracker_defaults.yml
(spec next-ui-build-8 D3, work_item_settings.rename_tracker), as NiceGUI's
entity form does; a new name with form defaults of its own keeps them, with
a warning in the user's log, and the rename is answered as done. A refused
rename moves nothing. Each write restarts the user's tracker connection in
the background (C5, core.app.restart_tracker_engine_in_background) and takes
a request id: a repeat within 24 hours gets the first answer and changes
nothing, the restart included; a 503 is not kept, so its repeat runs again.

POST /api/trackers/test is Test connection (C6), as NiceGUI's tracker form
has it: the form's values, the stored token, Jira email and address of
`stored` filling those left empty (only for the same type and place: a
stored token is only sent where it came from), the provider's connect() for
TEST_SECONDS at most, and {ok, message}; nothing is saved. The Demo tracker
answers it without a network, in demo mode only (C7). It never ties up the
threads the other routes share (ticket 14): connect() runs on TEST_POOL,
TEST_WORKERS threads of its own, and each user has one test at a time
(TEST_SLOTS: a second while theirs runs is a 409), held until its thread
ends, also after the answer said it timed out. Jira's REST calls wait
TEST_SECONDS at most (the provider's own timeout); the Azure DevOps SDK
takes none, so the pool and the slot are its bound.

A token goes in only to be encrypted and stored (C3): no answer holds one,
and Test connection's message and the provider's log lines while it
connects have the tokens it used taken out (_Redacting).

Settings → Trackers' sync card (spec next-ui-build-5 D7, ticket 03): GET
/api/tracker/sync says where the user's trackers are (`none` when no
customer of theirs uses one; `connecting` while their engine starts, the
start made in the background as the options make it; `not_connected`
within the pause after a start that did not connect (spec next-ui-build-7
D17's Q31), when nothing starts, and the next answer after it starts them
again; else `ready`), whether a sync of their engine runs, whoever started it
(TrackerEngine.sync_running), when its last incremental and full syncs
ended (the engine's server-local stamps, answered in the user's zone), and
how their last Sync now or Full sync ended (SYNCS, in memory since the
server started). POST /api/tracker/sync starts refresh_tracker_data in the
background and answers 202 at once, with the status and the id its result
will get; 409 while a sync runs or while the state is not `ready`
(STILL_CONNECTING, or COULD_NOT_CONNECT when `not_connected`). Each
result the route records carries an id one above the user's last (ticket
17): the page tells its own result by it, as two results can end in the
same second, which their finished_at cannot tell apart. Nothing waits for
a sync: the page polls the status while it runs. refresh_tracker_data
answers nothing, so a sync that set neither stamp ended without a status
(no connection, or the tracker's fetch failed): not ok, "see the Log",
where the engine wrote why.

POST /api/tracker/connect is Try again, on the Board and in Settings ›
Trackers (spec next-ui-build-7 D17's Q35, ticket 32): in `not_connected` it
ends the user's pause and starts their trackers again at once, in the
background, as a tracker write restarts them
(core.app.restart_tracker_engine_in_background), so a token fixed or a
network back is tried without waiting for the minute to end; it answers the
status then (`connecting`). In any other state it starts nothing GET
/api/tracker/sync would not: a ready engine is never restarted, nor a start
under way replaced. It takes no request id: a repeat finds the start under
way, and a start that did not connect again is one more try.
"""

import asyncio
import logging
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, tzinfo
from typing import Annotated

import pandas as pd
from fastapi import APIRouter, Path, Query, status
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from .. import clock, work_item_settings
from ..tracker_options import default_item, tracker_choices
from ..core import app as core_app
from ..core.events import user_logger
from ..pg_database import (
    InvalidTracker,
    TokenNotEncrypted,
    TrackerConflict,
    TrackerInfo,
    jira_parts,
)
from ..trackers import registry
from ..trackers.jira import JiraProvider
from .deps import ApiUser, CurrentUser
from .models import (
    AddTracker,
    ApiError,
    ConnectionResult,
    ConnectionTest,
    DeletedTracker,
    DeleteTracker,
    StartSync,
    SyncResult,
    SyncStarted,
    SyncState,
    SyncStatus,
    Tracker,
    TrackerItem,
    TrackerOptions,
    TrackerProjects,
    Trackers,
    TrackerStored,
    UpdateTracker,
)
from .requests import Answer, RequestIds

NO_SUCH_PROJECT = "No such project"
NO_SUCH_TRACKER = "No such tracker"
NOT_CONNECTED_YET = "Tracker not connected yet"
FILL_IN_FIRST = "Fill in the connection fields first"
DEMO_ONLY = "The Demo tracker works in demo mode only (WORKTIMER_DEMO=1)"
TEST_RUNNING = "A connection test is still running. Try again when it has finished."
TEST_SECONDS = 15.0
"""How long Test connection waits for the tracker to answer, and each of
Jira's REST calls in it."""
TEST_WORKERS = 2
"""The threads Test connection has, across users: its own, never the ones
the other routes share."""
REDACTED = "[token]"
"""What stands where a token was, in Test connection's message and log lines."""

REQUESTS = RequestIds()
"""The tracker writes' ids (add, update, delete), each user's, kept for 24 hours."""

SYNC_RUNNING = "A sync is already running"
STILL_CONNECTING = "Your trackers are still connecting"
COULD_NOT_CONNECT = ("Could not connect to your trackers. "
                     "Check their tokens under Settings › Trackers.")
SYNC_DONE = "Sync done"
FULL_SYNC_DONE = "Full sync done"
SYNC_DID_NOT_FINISH = "The sync did not finish: see the Log"


class UserSyncs:
    """Each user's Sync now or Full sync started here: the one running (its
    task, held so it is not collected), how the last one ended and the id
    the last one started got, since the server started. In memory, by user
    key; on the event loop only."""

    def __init__(self):
        self.tasks: dict[int, asyncio.Task] = {}
        self.results: dict[int, SyncResult] = {}
        self.last_ids: dict[int, int] = {}

    def running(self, user_key: int) -> bool:
        task = self.tasks.get(user_key)
        return task is not None and not task.done()

    def next_id(self, user_key: int) -> int:
        """The id of a sync the user starts now, its result's: one above
        their last (1 for their first)."""
        self.last_ids[user_key] = self.last_ids.get(user_key, 0) + 1
        return self.last_ids[user_key]


SYNCS = UserSyncs()


def new_test_pool() -> ThreadPoolExecutor:
    """Test connection's own threads, TEST_WORKERS of them."""
    return ThreadPoolExecutor(max_workers=TEST_WORKERS, thread_name_prefix="tracker-test")


class ConnectionTestSlots:
    """The users with a Test connection running: one each, taken before its
    thread is asked for and given back when the thread ends. Thread-safe:
    the thread gives it back."""

    def __init__(self):
        self._lock = threading.Lock()
        self._users: set[int] = set()

    def take(self, user_key: int) -> bool:
        """The user's slot, False while their last test runs."""
        with self._lock:
            if user_key in self._users:
                return False
            self._users.add(user_key)
            return True

    def give_back(self, user_key: int) -> None:
        with self._lock:
            self._users.discard(user_key)


TEST_POOL = new_test_pool()
TEST_SLOTS = ConnectionTestSlots()

logger = logging.getLogger(__name__)

router = APIRouter(tags=["tracker"])

_NOT_FOUND = {404: {"model": ApiError, "description": "The user has no such tracker"}}
_NOT_ENCRYPTED = {503: {"model": ApiError,
                        "description": "The server can't encrypt the token (its setup): "
                                       "nothing was saved"}}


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


@router.get("/tracker/sync", response_model=SyncStatus)
async def sync_status(user: CurrentUser) -> JSONResponse:
    """The user's tracker sync: whether their trackers are ready, whether a
    sync runs (whoever started it), when the last incremental and full
    syncs ended and how their last Sync now or Full sync ended, the times
    in the user's zone. Never waits: while the trackers are not connected
    the answer is connecting, and they are started in the background; within
    a minute after a start that did not connect it is not_connected, and
    nothing is started (POST /api/tracker/connect tries again at once)."""
    state, engine = await _sync_state(user)
    return JSONResponse(jsonable_encoder(await _sync_status(user, state, engine)))


@router.post(
    "/tracker/sync",
    response_model=SyncStarted,
    status_code=status.HTTP_202_ACCEPTED,
    responses={409: {"model": ApiError,
                     "description": "A sync runs already, or the trackers are not ready"}},
)
async def start_sync(user: CurrentUser, body: StartSync) -> JSONResponse:
    """Start a sync of the user's trackers in the background, the latest
    changes only or (full) every work item again, and answer the status at
    once, running, with the id its result will get (result_id): a full sync
    can take minutes. Poll GET /api/tracker/sync while it runs; once it has
    ended, the last_result with that id says how. 409 "A sync is already
    running" while one runs, "Your trackers are still connecting" while
    they connect, and "Could not connect to your trackers. …" within the
    pause after a start that did not connect (not_connected)."""
    state, engine = await _sync_state(user)
    # No await from here to the task's start: two requests never start two.
    if _sync_running(user.key, engine):
        return JSONResponse({"detail": SYNC_RUNNING}, status_code=409)
    if state != "ready":
        refusal = COULD_NOT_CONNECT if state == "not_connected" else STILL_CONNECTING
        return JSONResponse({"detail": refusal}, status_code=409)
    result_id = SYNCS.next_id(user.key)
    SYNCS.tasks[user.key] = asyncio.create_task(_sync(user.key, engine, body.full, result_id))
    started = SyncStarted(**dict(await _sync_status(user, state, engine)), result_id=result_id)
    return JSONResponse(jsonable_encoder(started), status_code=202)


@router.post("/tracker/connect", response_model=SyncStatus)
async def connect_trackers(user: CurrentUser) -> JSONResponse:
    """Try again: when the user's trackers could not connect (not_connected,
    the minute after a start that did not connect), end that pause and start
    them again at once, in the background, and answer the status then,
    connecting; poll GET /api/tracker/sync from there, as while they connect.
    In any other state nothing more is started than GET /api/tracker/sync
    starts, and the answer is its status: a ready engine is never restarted,
    and a start under way is not replaced."""
    state, engine = await _sync_state(user)
    # No await from the state to the restart: two requests never restart twice.
    if state == "not_connected":
        core_app.restart_tracker_engine_in_background(user.key, user.query_engine)
        state, engine = await _sync_state(user)
    return JSONResponse(jsonable_encoder(await _sync_status(user, state, engine)))


async def _sync_state(user: ApiUser) -> tuple[SyncState, object | None]:
    """The user's sync state, and their engine when it is ready: none
    without a tracker connection; else ready with an engine; else
    not_connected within the pause after their last start did not connect
    (core.app.tracker_paused with API_PAUSE; spec next-ui-build-7 D17's Q31,
    Q35): NOT_CONNECTED (a timeout or an error) or NO_CUSTOMERS (every
    tracker refused, as an expired token is), when nothing is started; else
    connecting, which starts it in the background, as the options do: never
    twice. Once the pause is over, or ended by POST /api/tracker/connect,
    the next call connects again."""
    connections = await user.call("get_tracker_connections")
    if connections.empty:
        return "none", None
    engine = core_app.get_tracker_engine(user.key)
    if engine is not None:
        return "ready", engine
    if core_app.tracker_paused(user.key, core_app.API_PAUSE) > 0:
        return "not_connected", None
    core_app.start_tracker_engine_in_background(user.key, user.query_engine)
    return "connecting", None


def _sync_running(user_key: int, engine) -> bool:
    """A sync of the user's runs: one of their ready engine's, or the Sync
    now or Full sync started here (still running on an engine a restart
    has replaced since)."""
    return SYNCS.running(user_key) or (engine is not None and engine.sync_running)


async def _sync_status(user: ApiUser, state: SyncState, engine) -> SyncStatus:
    zone = await user.timezone()
    result = SYNCS.results.get(user.key)
    if result is not None:
        result = result.model_copy(update={"finished_at": _in_zone(result.finished_at, zone)})
    return SyncStatus(
        state=state, running=_sync_running(user.key, engine),
        last_sync=_in_zone(engine.last_incremental_sync if engine else None, zone),
        last_full_sync=_in_zone(engine.last_full_sync if engine else None, zone),
        last_result=result)


def _in_zone(moment: datetime | None, zone: tzinfo) -> datetime | None:
    """`moment` in `zone`, to the second: a naive one is on the server's
    clock (the engine's sync stamps)."""
    return None if moment is None else moment.astimezone(zone).replace(microsecond=0)


async def _sync(user_key: int, engine, full: bool, result_id: int) -> None:
    """Run the sync on `engine` and keep how it ended for the user, as the
    result `result_id`."""
    stamps = (engine.last_incremental_sync, engine.last_full_sync)
    try:
        await engine.refresh_tracker_data(incremental=not full)
    except Exception as e:
        engine.log.error(f"{'Full sync' if full else 'Sync now'} failed: {e}")
        ok, message = False, str(e) or type(e).__name__
    else:
        # A sync with a status sets its stamp, a new datetime each time (an
        # incremental one with nothing cached runs in full: either stamp).
        ok = any(new is not old for new, old in
                 zip((engine.last_incremental_sync, engine.last_full_sync), stamps))
        message = (FULL_SYNC_DONE if full else SYNC_DONE) if ok else SYNC_DID_NOT_FINISH
    SYNCS.results[user_key] = SyncResult(id=result_id, full=full, ok=ok, message=message,
                                         finished_at=clock.now_utc())


@router.get("/trackers", response_model=Trackers)
async def trackers(user: CurrentUser) -> JSONResponse:
    """The user's trackers by name, each with its type, address, whether a
    token is stored and its expiry, its enabled customers and, for Jira, the
    account email: the customer form's Tracker choices and the Trackers
    drawer's list. Never a token."""
    rows = await user.call("get_tracker_list")
    return JSONResponse(jsonable_encoder(Trackers(trackers=[_tracker(r) for r in rows])))


@router.post(
    "/trackers",
    response_model=Tracker,
    status_code=status.HTTP_201_CREATED,
    responses={
        409: {"model": ApiError, "description": "The user has a tracker of that name"},
        422: {"description": "A value the tracker needs is missing or bad"},
        **_NOT_ENCRYPTED,
    },
)
async def add_tracker(user: CurrentUser, body: AddTracker) -> JSONResponse:
    """Add a tracker, its token stored encrypted, and answer it as it is
    then (without the token). Azure DevOps needs its organisation and
    personal access token, Jira its site, account email and API token. The
    user's tracker connection restarts in the background. With a request id,
    a repeat within 24 hours gets the first answer and adds nothing. 503,
    adding nothing, when the server can't encrypt the token: its repeat runs
    again."""

    async def add() -> Answer:
        try:
            row = await user.call("add_tracker", body.name, body.type, body.address,
                                  body.token, email=body.email,
                                  token_expires=body.token_expires)
        except TrackerConflict as e:
            return Answer(409, {"detail": str(e)})
        except InvalidTracker as e:
            return Answer(422, {"detail": str(e)})
        core_app.restart_tracker_engine_in_background(user.key, user.query_engine)
        return Answer(201, jsonable_encoder(_tracker(row)))

    return await _written(user, body.request_id, add)


@router.post(
    "/trackers/test",
    response_model=ConnectionResult,
    responses={
        **_NOT_FOUND,
        409: {"model": ApiError, "description": "The user's last connection test still runs"},
    },
)
async def test_connection(user: CurrentUser, body: ConnectionTest) -> JSONResponse:
    """Try the tracker form's values without saving anything: the provider
    connects in a thread of Test connection's own, for 15 seconds at most,
    and the answer says whether it did and what it lists, or the tracker's
    message why not (the tokens taken out). With `stored`, that tracker's
    stored token, Jira email and address fill the fields left empty, when it
    is of the same type and the address is its own or empty. One test per
    user at a time: 409 while theirs still runs, also one whose answer said
    it timed out. The Demo tracker answers in demo mode only."""
    kind, address = body.type, body.address or ""
    email, token = body.email or "", body.token or ""
    secrets = [token]
    if body.stored is not None:
        stored = await user.call("get_tracker_credentials", body.stored)
        if stored is None:
            return JSONResponse({"detail": NO_SUCH_TRACKER}, status_code=404)
        stored_kind, stored_address, credentials = stored
        secrets.append(credentials)
        if stored_kind == kind and (not address or _same_place(address, stored_address)):
            address = address or stored_address
            if kind == "jira":
                stored_email, stored_token = jira_parts(credentials)
                secrets.append(stored_token)
                email, token = email or stored_email, token or stored_token
            else:
                token = token or credentials
    try:
        result = await _connect(user.key, kind, address, email, token, body.stored, secrets)
    except _TestRunning:
        return JSONResponse({"detail": TEST_RUNNING}, status_code=409)
    return JSONResponse(jsonable_encoder(result))


# {tracker_name:path}: a tracker's name may hold a "/", which the browser sends as %2F.
@router.put(
    "/trackers/{tracker_name:path}",
    response_model=Tracker,
    responses={
        **_NOT_FOUND,
        409: {"model": ApiError, "description": "Another tracker of the user's has the name"},
        422: {"description": "A value the tracker needs is missing or bad, or the stored "
                             "token kept can't be read here"},
        **_NOT_ENCRYPTED,
    },
)
async def update_tracker(
    user: CurrentUser,
    tracker_name: Annotated[str, Path(description="The tracker's name, as saved")],
    body: UpdateTracker,
) -> JSONResponse:
    """Rename the tracker and set its address, token and expiry, and answer
    it as it is then (without the token). An empty or missing token keeps
    the stored one, and so does an empty Jira email; a null expiry clears
    it; the type stays, and the Demo tracker changes its name and expiry
    only. Its customers keep it. The user's tracker connection restarts in
    the background. With a request id, a repeat within 24 hours gets the
    first answer and changes nothing. 422 "Paste the token again: …" when
    the stored token kept is one the server can't read; 503, changing
    nothing, when it can't encrypt the new one: its repeat runs again."""

    async def update() -> Answer:
        try:
            row = await user.call("change_tracker", tracker_name, body.name,
                                  address=body.address, token=body.token, email=body.email,
                                  token_expires=body.token_expires)
        except LookupError:
            return Answer(404, {"detail": NO_SUCH_TRACKER})
        except TrackerConflict as e:
            return Answer(409, {"detail": str(e)})
        except InvalidTracker as e:
            return Answer(422, {"detail": str(e)})
        if row.tracker_name != tracker_name:
            # Its form defaults follow it, in the user's own file (D3).
            await asyncio.to_thread(work_item_settings.rename_tracker, user.config_loader,
                                    tracker_name, row.tracker_name,
                                    user_logger("Settings", user.key))
        core_app.restart_tracker_engine_in_background(user.key, user.query_engine)
        return Answer(200, jsonable_encoder(_tracker(row)))

    return await _written(user, body.request_id, update)


@router.post("/trackers/{tracker_name:path}/delete", response_model=DeletedTracker,
             responses=_NOT_FOUND)
async def delete_tracker(
    user: CurrentUser,
    tracker_name: Annotated[str, Path(description="The tracker's name")],
    body: DeleteTracker,
) -> JSONResponse:
    """Delete the tracker, and answer the customers it was taken off: they
    keep their projects and time, without a tracker. The user's tracker
    connection restarts in the background. With a request id, a repeat
    within 24 hours gets the first answer and changes nothing."""

    async def delete() -> Answer:
        try:
            removed = await user.call("remove_tracker", tracker_name)
        except LookupError:
            return Answer(404, {"detail": NO_SUCH_TRACKER})
        core_app.restart_tracker_engine_in_background(user.key, user.query_engine)
        return Answer(200, jsonable_encoder(DeletedTracker(
            name=removed.tracker_name, customers=list(removed.customers))))

    answer = await REQUESTS.answer(user.key, body.request_id, delete)
    return JSONResponse(answer.body, status_code=answer.status)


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


async def _written(user: ApiUser, request_id: str | None, write) -> JSONResponse:
    """An add's or a change's answer, the request id's kept one for a
    repeat. A token the server can't encrypt is a 503 that is not kept: it
    changed nothing, so a repeat (the setup fixed) runs again."""
    try:
        answer = await REQUESTS.answer(user.key, request_id, write)
    except TokenNotEncrypted as e:
        return JSONResponse({"detail": str(e)}, status_code=503)
    return JSONResponse(answer.body, status_code=answer.status)


def _tracker(row: TrackerInfo) -> Tracker:
    return Tracker(name=row.tracker_name, type=row.integration_type, address=row.address,
                   has_token=row.has_token, token_expires=row.token_expires,
                   customers=list(row.customers),
                   disabled_customers=list(row.disabled_customers), email=row.email)


def _same_place(a: str, b: str) -> bool:
    """The same tracker site or organisation, however it was typed (as
    NiceGUI's Test connection compares them, src/pages/add_data.py)."""
    def norm(value):
        value = str(value or "").strip().rstrip("/").lower()
        return value if value.startswith("http") else f"https://{value}"
    return norm(a) == norm(b)


def _redact(text: str, secrets) -> str:
    """`text` with every one of `secrets` taken out, the longest first."""
    for secret in sorted({s for s in secrets if s}, key=len, reverse=True):
        text = text.replace(secret, REDACTED)
    return text


class _Redacting(logging.LoggerAdapter):
    """A provider's log while Test connection connects: each line formatted
    first, so no argument carries a token, then the tokens taken out; no
    traceback, whose text could hold one."""

    def __init__(self, log: logging.Logger, secrets):
        super().__init__(log, {})
        self.secrets = list(secrets)

    def log(self, level, msg, *args, **kwargs):
        if not self.isEnabledFor(level):
            return
        text = str(msg) % args if args else str(msg)
        kwargs.pop("exc_info", None)
        kwargs.pop("stack_info", None)
        self.logger.log(level, _redact(text, self.secrets), **kwargs)


class _TestRunning(Exception):
    """The user's last Test connection still runs: TEST_RUNNING, a 409."""


async def _connect(user_key: int, kind: str, address: str, email: str, token: str,
                   name: str | None, secrets: list[str]) -> ConnectionResult:
    """Connect a provider of `kind` with these credentials, as the tracker
    engine would (create_provider_for_row, connect()), on TEST_POOL for
    TEST_SECONDS at most, and say what came of it. _TestRunning while the
    user's last test still runs: their slot is held until its thread
    ends."""
    if registry.get_provider_class(kind) is None:
        return ConnectionResult(ok=False, message=DEMO_ONLY if kind == registry.DEMO_PROVIDER_KEY
                                else f"No {kind} trackers here")
    if kind == "jira":
        credentials = f"{email}:{token}" if email and token else ""
    else:
        credentials = token
    secrets = [*secrets, credentials]
    if kind != registry.DEMO_PROVIDER_KEY and not (address and credentials):
        return ConnectionResult(ok=False, message=FILL_IN_FIRST)
    row = {"customer_name": name or "connection test", "integration_type": kind,
           "org_url": address, "pat_token": credentials, "tracker_project": None}
    log = _Redacting(logger, secrets)

    def connect() -> list[str]:
        provider = registry.create_provider_for_row(row, log)
        if provider is None:
            raise ValueError("the credentials look incomplete")
        if isinstance(provider, JiraProvider):
            # Jira's REST calls take a timeout; the Azure DevOps SDK's take none.
            provider.timeout = TEST_SECONDS
        provider.connect()
        return [str(p) for p in provider.available_projects]

    slots = TEST_SLOTS
    if not slots.take(user_key):
        raise _TestRunning
    try:
        running = TEST_POOL.submit(connect)
    except BaseException:
        slots.give_back(user_key)
        raise
    running.add_done_callback(lambda _: slots.give_back(user_key))
    try:
        projects = await asyncio.wait_for(asyncio.wrap_future(running), TEST_SECONDS)
    except TimeoutError:
        return ConnectionResult(
            ok=False, message=f"The tracker did not answer within {TEST_SECONDS:g} seconds")
    except Exception as e:
        return ConnectionResult(ok=False, message=_redact(f"Connection failed: {e}", secrets))
    if not projects:
        return ConnectionResult(ok=True, message="Connected")
    shown = ", ".join(projects[:5])
    if len(projects) > 5:
        shown += f" … (+{len(projects) - 5})"
    return ConnectionResult(ok=True, message=_redact(f"Connected — projects: {shown}", secrets))
