"""The new Settings page's Data section (spec next-ui-build-6 D1; ticket 01):
the user's backups.

GET /api/data/backups lists the backups in the user's own backups folder
(services/backups.py, the one NiceGUI's Backup now and the command palette
write into), newest first and at most KEEP (10): each file's name, when it
was written (its file time, in the user's zone), its tag from the name
(before-import, before-restore or null) and its size.

POST /api/data/backups is Back up now: create_backup exports the user's data
into that folder, prunes it to the newest KEEP and answers the new backup's
entry (201). A backup that cannot be written is logged with its traceback and
answers 500 {"detail": "Backup failed: <error>"}.

GET /api/data/backups/{name} downloads one of the listed backups as
application/gzip, named in Content-Disposition. The name is looked up among
the ones the listing gives this user and never read as a path, so any other
name gets 404: one with `/` or `..`, an old or unlisted file, and another
user's backup, which lives in that user's folder.

Each user's backups are their own folder (user_paths.user_dir). The
cross-site guard (src/http_safety.py) refuses Back up now from another site.
"""

import asyncio
import logging
from datetime import datetime
from pathlib import Path as FilePath
from typing import Annotated
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Path, status
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse, Response

from ..http_safety import FILE_HEADERS
from ..services import backups
from .deps import ApiUser, CurrentUser
from .models import ApiError, Backup
from .routes_exports import attachment

NO_BACKUP = "No such backup"
NOT_BACKED_UP = "Backup failed"
GZIP = "application/gzip"

logger = logging.getLogger(__name__)

router = APIRouter(tags=["data"])

_NOT_FOUND = {404: {"model": ApiError,
                    "description": "Not one of the user's listed backups: \"No such backup\""}}


@router.get("/data/backups", response_model=list[Backup])
async def list_backups(user: CurrentUser) -> list[Backup]:
    """The user's backups, newest first, at most KEEP (10)."""
    zone = await user.timezone()
    return await asyncio.to_thread(_entries, user, zone)


@router.post(
    "/data/backups",
    response_model=Backup,
    status_code=status.HTTP_201_CREATED,
    responses={500: {"model": ApiError,
                     "description": "The backup could not be written: \"Backup failed: "
                                    "<error>\""}},
)
async def back_up_now(user: CurrentUser) -> JSONResponse:
    """Back up now: export the user's data into their backups folder, keep the
    newest KEEP, and answer the new backup's entry."""
    zone = await user.timezone()
    try:
        backup = await asyncio.to_thread(_back_up, user, zone)
    except Exception as e:
        logger.exception(NOT_BACKED_UP)
        return JSONResponse({"detail": f"{NOT_BACKED_UP}: {str(e) or type(e).__name__}"},
                            status_code=500)
    return JSONResponse(jsonable_encoder(backup), status_code=status.HTTP_201_CREATED)


@router.get(
    "/data/backups/{name}",
    response_class=Response,
    responses={
        200: {"content": {GZIP: {"schema": {"type": "string", "format": "binary"}}},
              "description": "The backup's file, named in Content-Disposition"},
        **_NOT_FOUND,
    },
)
async def download_backup(
    user: CurrentUser,
    name: Annotated[str, Path(description="The backup's name, as the list gives it")],
) -> Response:
    """One of the user's listed backups, as a download."""
    data = await asyncio.to_thread(_read, user, name)
    if data is None:
        return JSONResponse({"detail": NO_BACKUP}, status_code=404)
    return Response(content=data, media_type=GZIP,
                    headers={**FILE_HEADERS, "Content-Disposition": attachment(name)})


def _listed(user: ApiUser) -> list[FilePath]:
    """The user's backups the list shows: newest first, at most KEEP."""
    return backups.list_backups(user.query_engine.file_name, user.key)[:backups.KEEP]


def listed_backup(user: ApiUser, name: str) -> FilePath | None:
    """The user's listed backup of that name; None for any other name. The
    name is only ever compared with the listed files' names, never read as a
    path."""
    return next((path for path in _listed(user) if path.name == name), None)


def _entry(path: FilePath, zone: ZoneInfo) -> Backup | None:
    """A backup's entry, its file time in the user's zone; None for a file
    gone since it was listed (pruned meanwhile)."""
    try:
        stat = path.stat()
    except FileNotFoundError:
        return None
    return Backup(name=path.name, created=datetime.fromtimestamp(stat.st_mtime, tz=zone),
                  tag=backups.backup_tag(path.name), size=stat.st_size)


def _entries(user: ApiUser, zone: ZoneInfo) -> list[Backup]:
    """The entries of the user's listed backups."""
    return [entry for path in _listed(user) if (entry := _entry(path, zone))]


def _back_up(user: ApiUser, zone: ZoneInfo) -> Backup:
    """A new backup of the user's data, and its entry. Blocking."""
    dest = backups.create_backup(user.query_engine.db, user.query_engine.file_name)
    entry = _entry(dest, zone)
    if entry is None:
        raise FileNotFoundError(f"{dest.name} was not written")
    return entry


def _read(user: ApiUser, name: str) -> bytes | None:
    """The bytes of the user's listed backup of that name; None for any other
    name, and for one pruned since it was looked up. Blocking."""
    path = listed_backup(user, name)
    if path is None:
        return None
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return None
