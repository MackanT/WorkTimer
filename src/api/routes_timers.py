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
2 minutes in the future, else 422). A request id makes a repeat count once
(src/api/requests.py).
"""

from dataclasses import asdict
from datetime import timedelta
from zoneinfo import ZoneInfo

from fastapi import APIRouter, status
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from .. import clock, timers
from ..pg_database import RunningTimerRow, TimerConflict
from .deps import ApiUser, CurrentUser
from .models import ApiError, RunningTimer, RunningTimers, StartTimer, TimerWarning
from .requests import Answer, RequestIds

NO_SUCH_PROJECT = "No such project"
IN_THE_FUTURE = "device_time is in the future"
DEVICE_CLOCK_AHEAD = timedelta(minutes=2)
"""How far ahead of the server a device's clock may be (spec B6)."""

REQUESTS = RequestIds()
"""The start requests' ids, each user's, kept for 24 hours."""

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
    """Start the project's timer, now or at the device's time, and answer it
    with its state. 422 {"detail": "device_time is in the future"} when the
    device's time is more than 2 minutes ahead. With a request id, a repeat
    within 24 hours gets the first answer and starts nothing."""

    async def start() -> Answer:
        started_at = body.device_time
        if started_at is not None and started_at - clock.now_utc() > DEVICE_CLOCK_AHEAD:
            return Answer(422, {"detail": IN_THE_FUTURE})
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
