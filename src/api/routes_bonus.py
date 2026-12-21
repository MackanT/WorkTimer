"""The bonus (spec next-ui-build-3, ticket 08; decision 42): the Bonus drawer
beside the Time Tracker's Bonus switch.

GET /api/bonus answers the user's current bonus, the period that covers
today on the user's calendar (null without one: no bonus yet, the last period
has ended, or the first starts later), and every period, newest first, a later
one than today's first. The data layer decides today, in the user's zone
(get_bonus), so the Bonus button shows what a timer started today gets. POST
/api/bonus/preview tells
what a bonus from a day would re-price, and changes nothing. POST /api/bonus
saves it: the open period ends the day before, and each finished entry dated
from then whose bonus it changes gets the new bonus_pct_snapshot and a
user_bonus from its own wage snapshot; a running timer gets the snapshot and
is priced when it stops, so it is not counted (build 2's C17). POST
/api/bonus/remove removes a change: the period before it takes its days, and
their entries are re-priced back; only those days change, so a gap before the
removed change (imported 5.x data) keeps no bonus. A start or a stop at the
same time as a change or a removal takes turns with it in the data layer,
and is priced at the new bonus either way. The amounts are per currency, the
entries' customers': money is never totalled across currencies. They write through new
typed data-layer methods (preview_bonus_change, change_bonus,
remove_bonus_change: C4), so NiceGUI keeps its insert_bonus, which re-prices
nothing, as it is.

A date on or before the latest period's start is a 409 ("Pick a date after
<date>, when <percent> % started.", or "starts." when that period begins
after today on the user's calendar), as is the percent the open period
already has, the first period's removal and a day no period starts on; a
percent outside 0 to 100 is a 422 (C2). With no bonus yet any date starts
the first period. The preview refuses what a save would, with the same
message, so the drawer can say it as you type. The writes take a request id:
a repeat within 24 hours gets the first answer and changes nothing.

Each user's bonus is their own: row-level security scopes every read and
write to the signed-in user.
"""

from fastapi import APIRouter
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from ..pg_database import (
    BonusConflict,
    BonusHistory,
    BonusPeriod as BonusPeriodRow,
    BonusPlan as BonusPlanRow,
    InvalidBonus,
)
from .deps import CurrentUser
from .models import (
    ApiError,
    Bonus,
    BonusAmount,
    BonusChange,
    BonusPeriod,
    BonusPlan,
    CurrentBonus,
    RemoveBonus,
    SaveBonus,
)
from .requests import Answer, RequestIds

REQUESTS = RequestIds()
"""The bonus writes' ids (a change, a removal), each user's, kept for 24 hours."""

router = APIRouter(tags=["bonus"])

_REFUSED = {
    409: {"model": ApiError,
          "description": "A date on or before the latest period's start, or the percent the "
                         "bonus already is"},
    422: {"description": "A bad value: a percent outside 0 to 100, not a date"},
}


@router.get("/bonus", response_model=Bonus)
async def bonus(user: CurrentUser) -> JSONResponse:
    """The user's current bonus, the period that covers today on their
    calendar (null when none does), and every period, newest first."""
    history: BonusHistory = await user.call("get_bonus")
    current = history.current
    return JSONResponse(jsonable_encoder(Bonus(
        current=CurrentBonus(percent=float(current.percent), valid_from=current.valid_from)
        if current else None,
        periods=_periods(history.periods))))


@router.post("/bonus/preview", response_model=BonusPlan, responses=_REFUSED)
async def bonus_preview(user: CurrentUser, body: BonusChange) -> JSONResponse:
    """What the bonus from its day would re-price, as the Bonus drawer tells
    it before saving: the periods before and after, and the finished entries
    re-priced with their bonus before and after, per currency. Refused as a
    save would be. Nothing changes."""
    try:
        plan = await user.call("preview_bonus_change", body.percent, body.valid_from)
    except BonusConflict as e:
        return JSONResponse({"detail": str(e)}, status_code=409)
    except InvalidBonus as e:
        return JSONResponse({"detail": str(e)}, status_code=422)
    return JSONResponse(jsonable_encoder(_plan(plan)))


@router.post("/bonus", response_model=BonusPlan, responses=_REFUSED)
async def change_bonus(user: CurrentUser, body: SaveBonus) -> JSONResponse:
    """Make the percent the user's bonus from its day on, and answer what
    that did: the open period ends the day before, and the finished entries
    dated from then whose bonus it changes are re-priced; a running timer
    takes the new bonus when it stops. 409 for a day on or before the latest
    period's start, and for the percent the bonus already is. With a request
    id, a repeat within 24 hours gets the first answer and changes nothing."""

    async def change() -> Answer:
        try:
            plan = await user.call("change_bonus", body.percent, body.valid_from)
        except BonusConflict as e:
            return Answer(409, {"detail": str(e)})
        except InvalidBonus as e:
            return Answer(422, {"detail": str(e)})
        return Answer(200, jsonable_encoder(_plan(plan)))

    answer = await REQUESTS.answer(user.key, body.request_id, change)
    return JSONResponse(answer.body, status_code=answer.status)


@router.post(
    "/bonus/remove",
    response_model=BonusPlan,
    responses={409: {"model": ApiError,
                     "description": "The first period, or a day no period starts on"}},
)
async def remove_bonus(user: CurrentUser, body: RemoveBonus) -> JSONResponse:
    """Remove the bonus change on its day, and answer what that did: the
    period before it takes its days, the entries dated there re-priced. 409
    for the first period, which has no earlier bonus, and for a day no period
    starts on. With a request id, a repeat within 24 hours gets the first
    answer and changes nothing."""

    async def remove() -> Answer:
        try:
            plan = await user.call("remove_bonus_change", body.valid_from)
        except BonusConflict as e:
            return Answer(409, {"detail": str(e)})
        return Answer(200, jsonable_encoder(_plan(plan)))

    answer = await REQUESTS.answer(user.key, body.request_id, remove)
    return JSONResponse(answer.body, status_code=answer.status)


def _periods(periods: tuple[BonusPeriodRow, ...]) -> list[BonusPeriod]:
    return [BonusPeriod(valid_from=p.valid_from, valid_to=p.valid_to, percent=float(p.percent))
            for p in periods]


def _plan(row: BonusPlanRow) -> BonusPlan:
    return BonusPlan(
        percent=float(row.percent), valid_from=row.valid_from,
        before=_periods(row.before), after=_periods(row.after), entries=row.entries,
        first_day=row.first_day, last_day=row.last_day,
        amounts=[BonusAmount(currency=a.currency, entries=a.entries,
                             before=round(float(a.before), 2), after=round(float(a.after), 2))
                 for a in row.amounts])
