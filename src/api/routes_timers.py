"""Running timers (spec next-ui-build-1, ticket 06).

GET /api/timers lists the user's running timers, each with its start as an
instant (epoch seconds, which the front end ticks from) and on the user's
clock, and its state from timers.check_running_timers for the user's limit
and zone: past the limit (red), running since yesterday, and every warning due
(spec B5). The server keeps no record of the warnings shown: the browser
remembers them, as NiceGUI does.

POST /api/timers/start starts a project's timer through the data layer's
start_timer, which starts only: a project whose timer runs gets 409. It
starts now, or at the device's time when one is given (spec B6: not more than
2 minutes in the future, else 422). Start from past time (spec next-ui-build-2,
ticket 07; decision 34) sends start_time, on the user's clock (C4): it sets
the start, the timer starts then and not at device_time (as end_time sets a
stop's end), and a start_time more than 2 minutes ahead of now is a 422 too.
In the hour the autumn change repeats, start_time is the later of its two
times that is not more than 2 minutes ahead of now, else the first
(clock.start_instant, decision 47), and the 2-minute check judges that.
A device_time sent with it is still checked, as for a stop: more than 2
minutes ahead of the server is a 422. A request id makes a repeat count once
(src/api/requests.py).

The stop dialog (ticket 07): GET /api/timers/projects lists the projects a
timer can be logged under when it stops (its customer's), POST
/api/timers/stop stops it through the data layer's stop_timer, which stops
only: 409 when no timer runs. It stops now, at the dialog's stop time on the
user's clock (which may lie in the future, spec B17; in the hour the autumn
change repeats, read after the timer's start by the data layer, decision 45),
or at the device's time (spec B6: not ahead, else 422); never before the
timer's start (422). With a comment, and moved to another of the customer's
projects if asked (any other project: 422). POST
/api/timers/discard is the dialog's Delete: delete_time_row. Stops and
discards take request ids as starts do, from the same store.

The tracker section (ticket 08): a stop with a work_item_id logs the entry
for that work item, stored by stop_timer in the stop's own transaction (spec
B15, ticket 13), and with store_to_tracker the comment is posted to it
(routes_tracker.store_comment) once the entry is saved; the tracker's message
comes back in the answer, and a tracker that fails keeps the entry. A
repeated stop gets the first answer and posts nothing again.
"""

from dataclasses import asdict
from typing import Annotated
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Query, status
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from .. import clock, timers
from ..pg_database import START_IN_THE_FUTURE, InvalidStop, RunningTimerRow, TimerConflict
from .deps import ApiUser, CurrentUser
from .models import (
    ApiError,
    DiscardedTimer,
    DiscardTimer,
    ProjectOption,
    RunningTimer,
    RunningTimers,
    StartTimer,
    StopProjects,
    StoppedEntry,
    StopTimer,
    TimerWarning,
)
from .requests import Answer, RequestIds
from .routes_tracker import store_comment

NO_SUCH_PROJECT = "No such project"
NOT_RUNNING = "No timer is running on this project"
IN_THE_FUTURE = "device_time is in the future"
# START_IN_THE_FUTURE ("The start is in the future") is the data layer's, which
# NiceGUI's start refuses with too (decision 48).
DEVICE_CLOCK_AHEAD = clock.AHEAD_LIMIT
"""How far ahead of the server a device's clock may be (spec B6), and a start
from past time (decision 34)."""

REQUESTS = RequestIds()
"""The timer requests' ids (start, stop, discard), each user's, kept for 24 hours."""

router = APIRouter(tags=["timers"])


@router.get("/timers", response_model=RunningTimers)
async def running_timers(user: CurrentUser) -> RunningTimers:
    """The user's running timers by customer and project, each with its
    state for the user's limit and zone."""
    rows = await user.call("get_running_timer_rows")
    return RunningTimers(timers=_with_state(rows, user.long_timer_hours(),
                                            await user.timezone()))


@router.post(
    "/timers/start",
    response_model=RunningTimer,
    status_code=status.HTTP_201_CREATED,
    responses={
        404: {"model": ApiError, "description": "The user has no such project"},
        409: {"model": ApiError,
              "description": "A timer already runs on the project, or it is disabled"},
    },
)
async def start_timer(user: CurrentUser, body: StartTimer) -> JSONResponse:
    """Start the project's timer, now, at start_time (the user's clock) or at
    the device's time, and answer it with its state. start_time sets the
    start when it is given; device_time is checked all the same, as for a
    stop. 422 {"detail": ...} when the device's time is more than 2 minutes
    ahead ("device_time is in the future"), with or without start_time, and
    when start_time is ("The start is in the future"). With a request id, a
    repeat within 24 hours gets the first answer and starts nothing."""

    async def start() -> Answer:
        if body.device_time is not None and \
                body.device_time - clock.now_utc() > DEVICE_CLOCK_AHEAD:
            return Answer(422, {"detail": IN_THE_FUTURE})
        started_at = body.device_time
        if body.start_time is not None:  # Start from past time, on the user's clock
            # In the autumn's repeated hour, the later pass up to now (decision 47).
            now = clock.now_utc()
            started_at = clock.start_instant(body.start_time, await user.timezone(), now)
            if started_at - now > DEVICE_CLOCK_AHEAD:
                return Answer(422, {"detail": START_IN_THE_FUTURE})
        try:
            row = await user.call("start_timer", body.project_id, started_at)
        except LookupError:
            return Answer(404, {"detail": NO_SUCH_PROJECT})
        except TimerConflict as e:
            return Answer(409, {"detail": str(e)})
        timer = _with_state([row], user.long_timer_hours(), await user.timezone())[0]
        return Answer(201, jsonable_encoder(timer))

    answer = await REQUESTS.answer(user.key, body.request_id, start)
    # Returned, not raised: NiceGUI turns a raised 404 into its HTML page (spec B1).
    return JSONResponse(answer.body, status_code=answer.status)


@router.get(
    "/timers/projects",
    response_model=StopProjects,
    responses={404: {"model": ApiError, "description": "The user has no such project"}},
)
async def stop_projects(
    user: CurrentUser,
    project_id: Annotated[int, Query(description="The project the timer runs on")],
) -> JSONResponse:
    """The projects a timer on the project can be logged under when it
    stops: its customer's enabled projects in the user's order, and the
    project itself."""
    try:
        rows = await user.call("get_stop_projects", project_id)
    except LookupError:
        return JSONResponse({"detail": NO_SUCH_PROJECT}, status_code=404)
    projects = StopProjects(projects=[ProjectOption(id=row.project_id, name=row.project_name)
                                      for row in rows])
    return JSONResponse(jsonable_encoder(projects))


@router.post(
    "/timers/stop",
    response_model=StoppedEntry,
    responses={
        404: {"model": ApiError, "description": "The user has no such project"},
        409: {"model": ApiError, "description": "No timer runs on the project"},
    },
)
async def stop_timer(user: CurrentUser, body: StopTimer) -> JSONResponse:
    """Stop the project's running timer at now, at end_time (the user's
    clock) or at the device's time, with the comment, and logged under
    new_project_id when given, and answer the entry. end_time may lie in the
    future: the timer then ends that much later (spec B17); only device_time,
    a replayed stop, is held to 2 minutes ahead of the server. 422 {"detail":
    ...} when device_time is more than 2 minutes ahead, when the stop is
    before the timer's start, and when new_project_id is not one of the same
    customer's projects. With work_item_id the entry is for that work item;
    with store_to_tracker too, the comment is posted to it and `tracker` says
    what the tracker answered ("Tracker not connected yet" while the user's
    tracker has not connected: the stop never starts it). With a request id,
    a repeat within 24 hours gets the first answer and stops nothing."""

    async def stop() -> Answer:
        if body.device_time is not None and \
                body.device_time - clock.now_utc() > DEVICE_CLOCK_AHEAD:
            return Answer(422, {"detail": IN_THE_FUTURE})
        try:
            # The work item is stored with the stop, in one transaction (spec B15).
            # The dialog's time (on the user's clock) wins over device_time, and
            # the data layer reads it after the timer's start (decision 45).
            row = await user.call("stop_timer", body.project_id, body.device_time, body.comment,
                                  body.new_project_id, body.work_item_id,
                                  end_time=body.end_time)
        except LookupError:
            return Answer(404, {"detail": NO_SUCH_PROJECT})
        except TimerConflict as e:
            return Answer(409, {"detail": str(e)})
        except InvalidStop as e:
            return Answer(422, {"detail": str(e)})
        tracker = None
        if body.store_to_tracker and body.work_item_id is not None:
            tracker = await store_comment(user, body.project_id, body.work_item_id,
                                          body.comment)
        entry = StoppedEntry(id=row.time_id, project_id=row.project_id,
                             start_local=row.start_time, end_local=row.end_time,
                             hours=row.hours, tracker=tracker)
        # `tracker` only when storing was asked for: every other stop answers as before.
        return Answer(200, jsonable_encoder(entry, exclude_none=True))

    answer = await REQUESTS.answer(user.key, body.request_id, stop)
    return JSONResponse(answer.body, status_code=answer.status)


@router.post(
    "/timers/discard",
    response_model=DiscardedTimer,
    responses={409: {"model": ApiError, "description": "No timer runs on the project"}},
)
async def discard_timer(user: CurrentUser, body: DiscardTimer) -> JSONResponse:
    """Delete the project's running timer (the stop dialog's Delete) and
    answer which entry went. With a request id, a repeat within 24 hours gets
    the first answer and deletes nothing."""

    async def discard() -> Answer:
        # delete_time_row's customer is not read: the project names the timer.
        key = await user.call("delete_time_row", None, body.project_id)
        if key is None:
            return Answer(409, {"detail": NOT_RUNNING})
        return Answer(200, jsonable_encoder(DiscardedTimer(id=key, project_id=body.project_id)))

    answer = await REQUESTS.answer(user.key, body.request_id, discard)
    return JSONResponse(answer.body, status_code=answer.status)


def _with_state(rows: list[RunningTimerRow], limit_hours: float,
                zone: ZoneInfo) -> list[RunningTimer]:
    """The rows as the API's timers, with check_running_timers' decision at
    this instant: every warning due, none taken as shown (the browser knows)."""
    check = timers.check_running_timers([asdict(row) for row in rows], limit_hours,
                                         clock.now_utc(), zone)
    due: dict[int, list[TimerWarning]] = {}
    for warning_id, message in check.warnings:
        key = int(warning_id.rsplit(":", 1)[-1])
        due.setdefault(key, []).append(TimerWarning(id=warning_id, message=message))
    return [
        RunningTimer(
            id=row.time_id, customer_id=row.customer_id, customer_name=row.customer_name,
            project_id=row.project_id, project_name=row.project_name,
            start_epoch=row.start_epoch, start_local=row.start_time,
            long=row.time_id in check.long,
            since_yesterday=any(w.id == f"yesterday:{row.time_id}"
                                for w in due.get(row.time_id, ())),
            warnings=due.get(row.time_id, []),
        )
        for row in rows
    ]
