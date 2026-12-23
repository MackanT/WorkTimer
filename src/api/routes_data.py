"""The new Settings page's Data section (spec next-ui-build-6 D1, D2; tickets
01, 02): the user's backups, and restoring one.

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

GET /api/data/backups/{name}/restore previews restoring a listed backup
(D2): the account now and the backup, by the five rows the dialog compares
(PgDatabase.account_counts, importer.export_counts), the backup's timers with
no end, and importer.prepare's notes and problems. Nothing is written.

POST /api/data/backups/{name}/restore restores it: a before-restore backup
of what the account holds first, then importer.load(replace=True) in one
transaction, then the user's tracker engine is restarted in the background
(core.app.restart_tracker_engine_in_background), as NiceGUI's import does with
force_tracker_reinit; it answers the account's counts and the before-restore
backup's entry. The backup is read before that backup is taken, which may
prune it. Only the database is restored, as a backup holds it: notes,
settings files and the user's time zone (users.timezone) stay as they are.
A timer running in the backup runs again from its start. A backup that
cannot be read, or has problems, is refused with 409 and nothing is written;
so is a second import or restore of the user's while one runs (one_replace,
which the account import shares).

Each user's backups are their own folder (user_paths.user_dir), and a name
is only looked up among the user's listed ones, for the restore too. The
cross-site guard (src/http_safety.py) refuses Back up now and Restore from
another site.
"""

import asyncio
import logging
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path as FilePath
from typing import Annotated
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Path, status
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse, Response

from .. import importer
from ..core import app as core_app
from ..core.events import user_logger
from ..http_safety import FILE_HEADERS
from ..services import backups
from ..services.backups import BackupTag
from .deps import ApiUser, CurrentUser
from .models import ApiError, Backup, DataCounts, RestorePreview, Restored, RestoreRefused
from .routes_exports import attachment

NO_BACKUP = "No such backup"
NOT_BACKED_UP = "Backup failed"
NOT_RESTORED = "Restore failed"
REPLACE_RUNNING = "An import or restore is already running"
UNREADABLE = "This backup can't be read"
HAS_PROBLEMS = "This backup can't be restored"
GZIP = "application/gzip"

logger = logging.getLogger(__name__)

router = APIRouter(tags=["data"])

_NOT_FOUND = {404: {"model": ApiError,
                    "description": "Not one of the user's listed backups: \"No such backup\""}}

# The users with an import or restore running (one_replace).
_replacing: set[int] = set()
_replacing_lock = threading.Lock()


@contextmanager
def one_replace(user_key: int) -> Iterator[bool]:
    """The user's one import or restore at a time (spec next-ui-build-6 D2;
    the account import shares it): True when this request holds it until the
    block ends, False while another of the user's holds it, when the route
    answers 409 REPLACE_RUNNING and runs nothing."""
    with _replacing_lock:
        mine = user_key not in _replacing
        _replacing.add(user_key)
    try:
        yield mine
    finally:
        if mine:
            with _replacing_lock:
                _replacing.discard(user_key)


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


@router.get(
    "/data/backups/{name}/restore",
    response_model=RestorePreview,
    responses={**_NOT_FOUND,
               409: {"model": ApiError,
                     "description": f"The backup cannot be read: \"{UNREADABLE}: <error>\""}},
)
async def restore_preview(
    user: CurrentUser,
    name: Annotated[str, Path(description="The backup's name, as the list gives it")],
) -> RestorePreview | JSONResponse:
    """What restoring the backup would do: the account now beside the backup,
    its running timers, notes and problems. Nothing is written."""
    prepared = await _prepared(user, name)
    if isinstance(prepared, JSONResponse):
        return prepared
    now = await user.call("account_counts")
    return RestorePreview(now=DataCounts(**now), backup=DataCounts(**prepared.account_counts),
                          running=prepared.running, notes=prepared.notes,
                          problems=prepared.problems)


@router.post(
    "/data/backups/{name}/restore",
    response_model=Restored,
    responses={
        **_NOT_FOUND,
        409: {"model": RestoreRefused,
              "description": "Nothing was written: another import or restore of the user's is "
                             f"running (\"{REPLACE_RUNNING}\"), the backup cannot be read "
                             f"(\"{UNREADABLE}: <error>\"), or it has problems "
                             f"(\"{HAS_PROBLEMS}: <problems>\", with `problems`)"},
        500: {"model": ApiError,
              "description": f"The before-restore backup could not be written (\"{NOT_BACKED_UP}: "
                             f"<error>\") and nothing was restored, or the restore failed "
                             f"(\"{NOT_RESTORED}: <error>\") and the account is as it was"},
    },
)
async def restore_backup(
    user: CurrentUser,
    name: Annotated[str, Path(description="The backup's name, as the list gives it")],
) -> Restored | JSONResponse:
    """Restore the backup: a before-restore backup of the account first, then
    the backup replaces the account's data and the tracker engine restarts.
    Notes, settings files and the time zone stay as they are."""
    with one_replace(user.key) as mine:
        if not mine:
            return JSONResponse({"detail": REPLACE_RUNNING}, status_code=409)
        # Read before the before-restore backup is taken, which may prune it.
        prepared = await _prepared(user, name)
        if isinstance(prepared, JSONResponse):
            return prepared
        if prepared.problems:
            return JSONResponse({"detail": f"{HAS_PROBLEMS}: {'; '.join(prepared.problems)}",
                                 "problems": prepared.problems}, status_code=409)
        zone = await user.timezone()
        try:
            saved = await asyncio.to_thread(_back_up, user, zone, "before-restore")
        except Exception as e:
            logger.exception(NOT_BACKED_UP)
            return JSONResponse({"detail": f"{NOT_BACKED_UP}: {str(e) or type(e).__name__}"},
                                status_code=500)
        try:
            await asyncio.to_thread(importer.load, prepared, user.query_engine.db, True)
        except Exception as e:
            logger.exception(NOT_RESTORED)
            return JSONResponse({"detail": f"{NOT_RESTORED}: {str(e) or type(e).__name__}"},
                                status_code=500)
        user_logger("Data", user.key).info(
            f"Restored the backup {name}; what the account held is saved as {saved.name}")
        core_app.restart_tracker_engine_in_background(user.key, user.query_engine)
        counts = await user.call("account_counts")
    return Restored(counts=DataCounts(**counts), before_restore=saved)


async def _prepared(user: ApiUser, name: str) -> importer.Prepared | JSONResponse:
    """The user's listed backup of that name, read and checked by
    importer.prepare (nothing is written); a 404 for any other name, a 409
    for a backup that cannot be read."""
    path = await asyncio.to_thread(listed_backup, user, name)
    if path is None:
        return JSONResponse({"detail": NO_BACKUP}, status_code=404)
    try:
        return await asyncio.to_thread(importer.prepare, path, user.query_engine.db)
    except FileNotFoundError:  # pruned since it was looked up
        return JSONResponse({"detail": NO_BACKUP}, status_code=404)
    except Exception as e:
        logger.warning(f"{UNREADABLE}: {name}: {e}")
        return JSONResponse({"detail": f"{UNREADABLE}: {str(e) or type(e).__name__}"},
                            status_code=409)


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


def _back_up(user: ApiUser, zone: ZoneInfo, tag: BackupTag | None = None) -> Backup:
    """A new backup of the user's data, tagged when it is taken before a
    replace, and its entry. Blocking."""
    dest = backups.create_backup(user.query_engine.db, user.query_engine.file_name, tag)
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
