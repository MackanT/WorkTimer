"""Time entries (spec next-ui-build-2): the Time Tracker's Add time entry.

POST /api/entries (ticket 06, decision 34) adds a finished entry to an
enabled project. Its start and end are naive times on the user's clock (C4),
which the data layer reads in the user's zone; the entry belongs to the
start's date, also when it ends on a later day, as the NiceGUI dialog's does.
An end before the start is a 422; an entry may overlap others (parity). It
writes through a new typed data-layer method (add_time_entry, C5), so NiceGUI
keeps insert_manual_time_row as it is.

With a work_item_id the entry is for that work item, and with
store_to_tracker the comment is posted to it once the entry is saved
(routes_tracker.store_comment, the stop's: it uses only a ready tracker
engine and never starts one); the tracker's message comes back in the answer,
and a tracker that fails keeps the entry. A request id (C2) makes a repeat
within 24 hours get the first answer: it adds and posts nothing again.

A project the user does not have, or one that is disabled (or whose customer
is), is a 404, returned as JSON (spec B1): row-level security hides another
user's, so it is not found either.
"""

from fastapi import APIRouter, status
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from ..pg_database import InvalidEntry
from .deps import CurrentUser
from .models import AddedEntry, AddEntry, ApiError
from .requests import Answer, RequestIds
from .routes_tracker import store_comment

NO_SUCH_PROJECT = "No such project"

REQUESTS = RequestIds()
"""The entry requests' ids, each user's, kept for 24 hours."""

router = APIRouter(tags=["entries"])


@router.post(
    "/entries",
    response_model=AddedEntry,
    status_code=status.HTTP_201_CREATED,
    responses={404: {"model": ApiError,
                     "description": "The user has no such project, or it is disabled"}},
)
async def add_entry(user: CurrentUser, body: AddEntry) -> JSONResponse:
    """Add a finished entry to the project, from start to end on the user's
    clock, with the comment, and answer it. 422 {"detail": "The end is
    before the start"} for an end before the start. With work_item_id the
    entry is for that work item; with store_to_tracker too, the comment is
    posted to it and `tracker` says what the tracker answered ("Tracker not
    connected yet" while the user's tracker has not connected: the add never
    starts it). With a request id, a repeat within 24 hours gets the first
    answer and adds nothing."""

    async def add() -> Answer:
        try:
            row = await user.call("add_time_entry", body.project_id, body.start, body.end,
                                  body.comment, body.work_item_id)
        except LookupError:
            return Answer(404, {"detail": NO_SUCH_PROJECT})
        except InvalidEntry as e:
            return Answer(422, {"detail": str(e)})
        tracker = None
        if body.store_to_tracker and body.work_item_id is not None:
            tracker = await store_comment(user, row.project_id, body.work_item_id,
                                          body.comment)
        entry = AddedEntry(id=row.time_id, project_id=row.project_id,
                           start_local=row.start_time, end_local=row.end_time,
                           hours=row.hours, comment=row.comment,
                           work_item_id=row.work_item_id, tracker=tracker)
        return Answer(201, jsonable_encoder(entry))

    answer = await REQUESTS.answer(user.key, body.request_id, add)
    # Returned, not raised: NiceGUI turns a raised 404 into its HTML page (spec B1).
    return JSONResponse(answer.body, status_code=answer.status)
