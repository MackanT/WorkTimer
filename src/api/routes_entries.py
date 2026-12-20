"""Time entries (spec next-ui-build-2): the Time Tracker's Add time entry and
Manage entries.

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

Manage entries (ticket 08, decision 34): GET /api/projects/{project_id}/entries
lists the project's finished entries dated in the toolbar's span (its first
and last day, as the browser has them from GET /api/time), newest first. PUT
/api/entries/{entry_id} changes a finished entry's start, end and comment, on
the user's clock (C4), its project and work item kept; it is re-priced as
NiceGUI's Manage entries re-prices (_edit_time_entry). POST
/api/entries/{entry_id}/delete deletes one. Both refuse a running timer's
entry with 409 (the stop dialog stops or discards it), an end before the
start is a 422, and both take request ids (C2). They go through new typed
data-layer methods (finished_entries, edit_finished_entry,
delete_finished_entry: C5), so NiceGUI keeps get_completed_entries,
update_time_entry and delete_time_entry as they are.

A project or entry the user does not have, a project that is disabled (or
whose customer is) for an add, and an entry deleted already, are a 404,
returned as JSON (spec B1): row-level security hides another user's, so it is
not found either.
"""

from datetime import date
from typing import Annotated

from fastapi import APIRouter, Path, Query, status
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from ..pg_database import EntryConflict, InvalidEntry, TimeEntryRow
from .deps import CurrentUser
from .models import (
    AddedEntry,
    AddEntry,
    ApiError,
    DeletedEntry,
    DeleteEntry,
    EditEntry,
    ProjectEntries,
    TimeEntry,
)
from .requests import Answer, RequestIds
from .routes_time import START_AFTER_END
from .routes_tracker import store_comment

NO_SUCH_PROJECT = "No such project"
NO_SUCH_ENTRY = "No such entry"

REQUESTS = RequestIds()
"""The entry requests' ids (add, edit, delete), each user's, kept for 24 hours."""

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
        entry = AddedEntry(**_entry(row).model_dump(), tracker=tracker)
        return Answer(201, jsonable_encoder(entry))

    answer = await REQUESTS.answer(user.key, body.request_id, add)
    # Returned, not raised: NiceGUI turns a raised 404 into its HTML page (spec B1).
    return JSONResponse(answer.body, status_code=answer.status)


@router.get(
    "/projects/{project_id}/entries",
    response_model=ProjectEntries,
    responses={404: {"model": ApiError, "description": "The user has no such project"}},
)
async def project_entries(
    user: CurrentUser,
    project_id: Annotated[int, Path(description="The project's key")],
    start: Annotated[date, Query(
        description="The range's first day on the user's calendar, YYYY-MM-DD: the span's")],
    end: Annotated[date, Query(
        description="The range's last day on the user's calendar, YYYY-MM-DD")],
) -> JSONResponse:
    """The project's finished entries dated in the range (the day each
    belongs to: its start's), newest first. A running timer's entry is not
    one of them. 422 {"detail": "start is after end"} for a range that ends
    before it starts."""
    if start > end:
        return JSONResponse({"detail": START_AFTER_END}, status_code=422)
    try:
        rows = await user.call("finished_entries", project_id, start, end)
    except LookupError:
        return JSONResponse({"detail": NO_SUCH_PROJECT}, status_code=404)
    return JSONResponse(jsonable_encoder(ProjectEntries(entries=[_entry(r) for r in rows])))


@router.put(
    "/entries/{entry_id}",
    response_model=TimeEntry,
    responses={
        404: {"model": ApiError, "description": "The user has no such entry"},
        409: {"model": ApiError, "description": "The entry is a running timer's"},
    },
)
async def edit_entry(
    user: CurrentUser,
    entry_id: Annotated[int, Path(description="The time entry's key")],
    body: EditEntry,
) -> JSONResponse:
    """Change the finished entry's start, end and comment (on the user's
    clock), and answer it as saved, re-priced from its new times: at the new
    day's rate and bonus when it starts on another day, which it then belongs
    to. Its project and work item stay. 422 {"detail": "The end is before the
    start"} for an end before the start; 409 for a running timer's entry. With
    a request id, a repeat within 24 hours gets the first answer and changes
    nothing."""

    async def edit() -> Answer:
        try:
            row = await user.call("edit_finished_entry", entry_id, body.start, body.end,
                                  body.comment)
        except LookupError:
            return Answer(404, {"detail": NO_SUCH_ENTRY})
        except EntryConflict as e:
            return Answer(409, {"detail": str(e)})
        except InvalidEntry as e:
            return Answer(422, {"detail": str(e)})
        return Answer(200, jsonable_encoder(_entry(row)))

    answer = await REQUESTS.answer(user.key, body.request_id, edit)
    return JSONResponse(answer.body, status_code=answer.status)


@router.post(
    "/entries/{entry_id}/delete",
    response_model=DeletedEntry,
    responses={
        404: {"model": ApiError,
              "description": "The user has no such entry, or it is deleted already"},
        409: {"model": ApiError, "description": "The entry is a running timer's"},
    },
)
async def delete_entry(
    user: CurrentUser,
    entry_id: Annotated[int, Path(description="The time entry's key")],
    body: DeleteEntry,
) -> JSONResponse:
    """Delete the finished entry. 409 for a running timer's entry: the stop
    dialog discards those. With a request id, a repeat within 24 hours gets
    the first answer and deletes nothing (without one, a repeat finds it
    deleted: 404)."""

    async def delete() -> Answer:
        try:
            row = await user.call("delete_finished_entry", entry_id)
        except LookupError:
            return Answer(404, {"detail": NO_SUCH_ENTRY})
        except EntryConflict as e:
            return Answer(409, {"detail": str(e)})
        return Answer(200, jsonable_encoder(DeletedEntry(id=row.time_id,
                                                         project_id=row.project_id)))

    answer = await REQUESTS.answer(user.key, body.request_id, delete)
    return JSONResponse(answer.body, status_code=answer.status)


def _entry(row: TimeEntryRow) -> TimeEntry:
    return TimeEntry(id=row.time_id, project_id=row.project_id, start_local=row.start_time,
                     end_local=row.end_time, hours=row.hours, comment=row.comment,
                     work_item_id=row.work_item_id)
