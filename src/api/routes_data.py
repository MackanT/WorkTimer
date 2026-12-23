"""The new Settings page's Data section (spec next-ui-build-6 D1–D3; tickets
01–03): the user's backups, restoring one, and the account import.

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

POST /api/data/import takes the file to import an account from (D3): one
multipart file, in the field `file`, of at most importer.UPLOAD_MAX_BYTES
(95 MB). It is streamed into the user's upload slot as it arrives, and a
bigger one gets 413 (importer.TOO_LARGE) once it passes the limit, or at
once when its Content-Length says so: never more than the limit is stored.
The slot is one file per user in UPLOAD_ROOT/<key>/, in the system's temp
folder: outside the data folder, so neither the backups folder, the daily
archive nor the test copy ever holds it. A new upload replaces the old one.
It answers the preview: importer.prepare's kind, notes and problems, the
file and the account by D2's five rows, the zip's notes and settings files,
whether the account is empty and when the file expires. A file prepare
cannot read is refused with 409 and not kept.

POST /api/data/import/confirm imports the waiting file, read and checked
again: importer.load_with_backup, which NiceGUI's import shares (into an
account with data only with `replace`, after a before-import backup; an
empty account takes none), then a zip's notes and settings files as NiceGUI
writes them (import_bundle.place_files), then the tracker engine restarts in
the background. It answers importer.report's rows, the account's counts,
the files written and the backup's entry, and empties the slot; it shares
one_replace with the restore. DELETE /api/data/import (Cancel) empties the
slot.

A file waits UPLOAD_EXPIRY_SECONDS (30 minutes) from its upload, timed by
the server's clock (the file's own time: technical timing). After that it is
deleted, by the next import request of anyone's or a sweep the upload
schedules, and confirm answers 410 (EXPIRED) until the user uploads again or
cancels. Problems block confirm with 409.

Each user's backups are their own folder (user_paths.user_dir), and a name
is only looked up among the user's listed ones, for the restore too; each
user's upload is their own slot, only ever reached by their key. The
cross-site guard (src/http_safety.py) refuses Back up now, Restore and every
import write from another site.
"""

import asyncio
import logging
import os
import secrets
import tempfile
import threading
import time
from collections.abc import AsyncIterator, Iterator
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path as FilePath
from typing import Annotated
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Path, Request, status
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse, Response
from python_multipart.exceptions import MultipartParseError
from python_multipart.multipart import MultipartParser, parse_options_header
from starlette.requests import ClientDisconnect

from .. import import_bundle, importer
from ..core import app as core_app
from ..core.events import user_logger
from ..http_safety import FILE_HEADERS
from ..services import backups
from ..services.backups import BackupTag
from .deps import ApiUser, CurrentUser
from .models import (AccountImported, ApiError, Backup, ConfirmImport, DataCounts,
                     ImportedCustomer, ImportPreview, RestorePreview, Restored, RestoreRefused)
from .routes_exports import attachment

NO_BACKUP = "No such backup"
NOT_BACKED_UP = "Backup failed"
NOT_RESTORED = "Restore failed"
REPLACE_RUNNING = "An import or restore is already running"
UNREADABLE = "This backup can't be read"
HAS_PROBLEMS = "This backup can't be restored"
GZIP = "application/gzip"

NO_FILE = "No file is waiting: choose one first"
EXPIRED = "The file has expired: choose it again."
BAD_UPLOAD = "Send one file as multipart/form-data, in the field file"
FILE_UNREADABLE = "This file can't be read"
FILE_HAS_PROBLEMS = "This file can't be imported"
NOT_IMPORTED = "Import failed"

UPLOAD_ROOT = FilePath(tempfile.gettempdir()) / "worktimer-imports"
"""The users' upload slots: UPLOAD_ROOT/<key>/upload."""
UPLOAD_EXPIRY_SECONDS = 30 * 60
_SLOT = "upload"
# Room for the multipart envelope around the file, for the Content-Length check.
_ENVELOPE_BYTES = 64 * 1024
# The file is written in pieces of about this size, in a worker thread.
_WRITE_BYTES = 1024 * 1024
# After a 413, the rest of a request up to this size is read and dropped, so
# the browser, still sending, gets the answer rather than a reset connection.
_DRAIN_BYTES = 128 * 1024 * 1024

logger = logging.getLogger(__name__)

router = APIRouter(tags=["data"])

_NOT_FOUND = {404: {"model": ApiError,
                    "description": "Not one of the user's listed backups: \"No such backup\""}}

# The users with an import or restore running (one_replace).
_replacing: set[int] = set()
_replacing_lock = threading.Lock()

# The users whose waiting file expired, until they upload again or cancel.
_expired: set[int] = set()
_expired_lock = threading.Lock()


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


# ── The account import (D3) ─────────────────────────────────────────────────

_UPLOAD_BODY = {"requestBody": {"required": True, "content": {"multipart/form-data": {"schema": {
    "type": "object",
    "required": ["file"],
    "properties": {"file": {
        "type": "string", "format": "binary",
        "description": "The file: a WorkTimer backup (.json.gz), a 5.x database (.db) or a zip "
                       "of a 5.x install's data folder; at most 95 MB"}},
}}}}}

_NOT_KEPT = {
    400: {"model": ApiError,
          "description": f"Not one file as multipart/form-data: \"{BAD_UPLOAD}\""},
    409: {"model": ApiError,
          "description": f"The file cannot be read and is not kept: \"{FILE_UNREADABLE}: "
                         "<error>\""},
    413: {"model": ApiError,
          "description": f"The file is over 95 MB and is not kept: \"{importer.TOO_LARGE}\""},
}


@router.post("/data/import", response_model=ImportPreview, openapi_extra=_UPLOAD_BODY,
             responses=_NOT_KEPT)
async def upload_import(user: CurrentUser, request: Request) -> ImportPreview | JSONResponse:
    """Choose a file to import: it waits in the user's upload slot, in place
    of any earlier one, and is checked. Nothing is imported until confirm."""
    partial = await asyncio.to_thread(_new_upload, user.key)
    try:
        await _receive(request, partial)
        path, stat = await asyncio.to_thread(_keep_upload, user.key, partial)
    except _TooLarge:
        return JSONResponse({"detail": importer.TOO_LARGE}, status_code=413)
    except (_BadUpload, MultipartParseError, ClientDisconnect):
        return JSONResponse({"detail": BAD_UPLOAD}, status_code=400)
    finally:
        partial.unlink(missing_ok=True)
    try:
        prepared = await asyncio.to_thread(importer.prepare, path, user.query_engine.db)
    except Exception as e:
        await asyncio.to_thread(_empty_slot, user.key, stat)
        if isinstance(e, FileNotFoundError):  # cancelled meanwhile, in another tab
            return JSONResponse({"detail": NO_FILE}, status_code=404)
        logger.warning(f"{FILE_UNREADABLE}: {e}")
        return JSONResponse({"detail": f"{FILE_UNREADABLE}: {str(e) or type(e).__name__}"},
                            status_code=409)
    now = await user.call("account_counts")
    empty = await user.call("account_is_empty")
    zone = await user.timezone()
    _sweep_later()
    counts = prepared.counts
    return ImportPreview(
        kind=prepared.kind, file=DataCounts(**prepared.account_counts), now=DataCounts(**now),
        note_files=counts.get("notes", 0), settings_files=counts.get("settings_files", 0),
        notes=prepared.notes, problems=prepared.problems, account_empty=empty,
        expires=datetime.fromtimestamp(stat.st_mtime + UPLOAD_EXPIRY_SECONDS, tz=zone))


@router.post(
    "/data/import/confirm",
    response_model=AccountImported,
    responses={
        404: {"model": ApiError,
              "description": "No file is waiting: none was chosen, or it was imported or "
                             f"cancelled (\"{NO_FILE}\")"},
        409: {"model": RestoreRefused,
              "description": "Nothing was written: another import or restore of the user's is "
                             f"running (\"{REPLACE_RUNNING}\"), the account has data and "
                             f"`replace` is not true (\"{importer.HAS_DATA}\"), the file cannot "
                             f"be read (\"{FILE_UNREADABLE}: <error>\") or it has problems "
                             f"(\"{FILE_HAS_PROBLEMS}: <problems>\", with `problems`)"},
        410: {"model": ApiError,
              "description": f"The file waited 30 minutes and is gone: \"{EXPIRED}\""},
        500: {"model": ApiError,
              "description": "The before-import backup could not be written (\"Backup failed: "
                             "<error>\") and nothing was imported, or the import failed "
                             f"(\"{NOT_IMPORTED}: <error>\") and the account is as it was; the "
                             "file still waits"},
    },
)
async def confirm_import(user: CurrentUser, body: ConfirmImport) -> AccountImported | JSONResponse:
    """Import the waiting file: into an account with data only with
    `replace`, after a before-import backup of it; then a zip's notes and
    settings files, and the tracker engine restarts. The slot is emptied."""
    with one_replace(user.key) as mine:
        if not mine:
            return JSONResponse({"detail": REPLACE_RUNNING}, status_code=409)
        waiting = await asyncio.to_thread(_waiting, user.key)
        if waiting is None:
            return JSONResponse({"detail": NO_FILE}, status_code=404)
        if waiting == _EXPIRED:
            return JSONResponse({"detail": EXPIRED}, status_code=410)
        path, stat = waiting
        db = user.query_engine.db
        try:  # read and checked again: the server never keeps a file's contents
            prepared = await asyncio.to_thread(importer.prepare, path, db)
        except Exception as e:
            await asyncio.to_thread(_empty_slot, user.key, stat)
            if isinstance(e, FileNotFoundError):  # cancelled meanwhile, in another tab
                return JSONResponse({"detail": NO_FILE}, status_code=404)
            logger.warning(f"{FILE_UNREADABLE}: {e}")
            return JSONResponse({"detail": f"{FILE_UNREADABLE}: {str(e) or type(e).__name__}"},
                                status_code=409)
        if prepared.problems:
            return JSONResponse({"detail": f"{FILE_HAS_PROBLEMS}: {'; '.join(prepared.problems)}",
                                 "problems": prepared.problems}, status_code=409)
        zone = await user.timezone()
        try:
            loaded = await asyncio.to_thread(importer.load_with_backup, prepared, db,
                                             user.query_engine.file_name, body.replace)
        except importer.NeedsReplace as e:
            return JSONResponse({"detail": str(e)}, status_code=409)
        except importer.BackupFailed as e:
            logger.exception(NOT_BACKED_UP)
            return JSONResponse({"detail": str(e)}, status_code=500)
        except Exception as e:
            logger.exception(NOT_IMPORTED)
            return JSONResponse({"detail": f"{NOT_IMPORTED}: {str(e) or type(e).__name__}"},
                                status_code=500)
        files = await asyncio.to_thread(_place, user, prepared)
        await asyncio.to_thread(_empty_slot, user.key, stat)
        log = user_logger("Data", user.key)
        log.info(f"Imported a {prepared.kind}"
                 + (f"; what the account held is saved as {loaded.backup.name}"
                    if loaded.backup else ""))
        warning = None
        if files.error is not None:
            warning = f"{import_bundle.PLACING_FAILED}: {files.error}"
            log.warning(warning)
        core_app.restart_tracker_engine_in_background(user.key, user.query_engine)
        counts = await user.call("account_counts")
        before = await asyncio.to_thread(_entry, loaded.backup, zone) if loaded.backup else None
    result = loaded.result
    return AccountImported(
        customers=_customers(result), matched=bool(result["match"].all()),
        counts=DataCounts(**counts), note_files=files.notes or 0,
        settings_files=len(files.settings or []), before_import=before, warning=warning)


@router.delete("/data/import", status_code=status.HTTP_204_NO_CONTENT, response_class=Response,
               responses={204: {"description": "The slot is empty: a waiting file is deleted"}})
async def cancel_import(user: CurrentUser) -> Response:
    """Cancel: the waiting file, if any, is deleted."""
    await asyncio.to_thread(_empty_slot, user.key)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


def _customers(result) -> list[ImportedCustomer]:
    """importer.report's rows (pandas stays here)."""
    return [ImportedCustomer(
        customer=row.customer if isinstance(row.customer, str) else None,
        entries_before=int(row.entries_before), entries_after=int(row.entries_after),
        hours_before=round(float(row.hours_before), 4),
        hours_after=round(float(row.hours_after), 4),
        cost_before=round(float(row.cost_before), 2), cost_after=round(float(row.cost_after), 2),
        match=bool(row.match)) for row in result.itertuples(index=False)]


def _place(user: ApiUser, prepared: importer.Prepared) -> import_bundle.Placed:
    """A zip's notes and settings files, written as NiceGUI's import writes
    them: the notes into the folder NiceGUI's Notes reads. Blocking."""
    if not (prepared.note_files or prepared.setting_files):
        return import_bundle.Placed()
    from ..pages.notepad import get_notes_dir

    return import_bundle.place_files(prepared.note_files, prepared.setting_files,
                                     lambda: get_notes_dir(user.key), user.config_loader)


# ── The upload slot ─────────────────────────────────────────────────────────

_EXPIRED = "expired"


class _TooLarge(Exception):
    """The upload passed importer.UPLOAD_MAX_BYTES."""


class _BadUpload(Exception):
    """Not one file as multipart/form-data, in the field `file`."""


class _FilePart:
    """python-multipart's callbacks for an upload: the data of the one part in
    the field `file` with a file name is collected for writing, at most
    `limit` bytes (_TooLarge past it); any other part is read past, never
    kept. A second file is _BadUpload."""

    MAX_HEADER_BYTES = 8 * 1024

    def __init__(self, limit: int):
        self.limit, self.size = limit, 0
        self.data = bytearray()
        self.found = self.ended = self._keep = False
        self._name = self._value = self._disposition = b""
        self.callbacks = {
            "on_part_begin": self._part_begin, "on_header_field": self._header_field,
            "on_header_value": self._header_value, "on_header_end": self._header_end,
            "on_headers_finished": self._headers_finished, "on_part_data": self._part_data,
            "on_end": self._end,
        }

    def take(self) -> bytes:
        """The data collected since the last take."""
        data, self.data = bytes(self.data), bytearray()
        return data

    def _part_begin(self):
        self._keep, self._disposition = False, b""

    def _header_field(self, data, start, end):
        self._name += data[start:end]
        self._check_header()

    def _header_value(self, data, start, end):
        self._value += data[start:end]
        self._check_header()

    def _check_header(self):
        if len(self._name) + len(self._value) > self.MAX_HEADER_BYTES:
            raise _BadUpload

    def _header_end(self):
        if self._name.lower() == b"content-disposition":
            self._disposition = self._value
        self._name = self._value = b""

    def _headers_finished(self):
        _, options = parse_options_header(self._disposition)
        if options.get(b"name") == b"file" and b"filename" in options:
            if self.found:
                raise _BadUpload
            self.found = self._keep = True

    def _part_data(self, data, start, end):
        if not self._keep:
            return
        self.size += end - start
        if self.size > self.limit:
            raise _TooLarge
        self.data += data[start:end]

    def _end(self):
        self.ended = True


async def _receive(request: Request, dest: FilePath) -> None:
    """The request's one file, streamed into `dest` as it arrives and written
    in a worker thread: _TooLarge once it passes UPLOAD_MAX_BYTES, or at once
    when the request's Content-Length says it will, with never more than the
    limit written; _BadUpload (or python-multipart's MultipartParseError) for
    anything but one file in the field `file`."""
    limit = importer.UPLOAD_MAX_BYTES
    kind, options = parse_options_header(request.headers.get("content-type"))
    boundary = options.get(b"boundary")
    if kind != b"multipart/form-data" or not boundary:
        raise _BadUpload
    stream = request.stream()
    length = request.headers.get("content-length", "")
    if length.isdigit() and int(length) > limit + _ENVELOPE_BYTES:
        await _drain(stream, int(length))
        raise _TooLarge
    part = _FilePart(limit)
    parser = MultipartParser(boundary, part.callbacks)
    read = 0
    try:
        with open(dest, "wb") as out:
            async for chunk in stream:
                read += len(chunk)
                if read > limit + _ENVELOPE_BYTES:
                    raise _TooLarge
                parser.write(chunk)
                if len(part.data) >= _WRITE_BYTES:
                    await asyncio.to_thread(out.write, part.take())
            parser.finalize()
            await asyncio.to_thread(out.write, part.take())
    except _TooLarge:
        await _drain(stream)
        raise
    if not (part.found and part.ended):
        raise _BadUpload


async def _drain(stream: AsyncIterator[bytes], length: int = 0) -> None:
    """Read the rest of a refused upload and drop it, so a browser still
    sending gets the 413 and not a reset connection; one of more than
    _DRAIN_BYTES is left unread."""
    if length > _DRAIN_BYTES:
        return
    read = 0
    try:
        async for chunk in stream:
            read += len(chunk)
            if read > _DRAIN_BYTES:
                return
    except ClientDisconnect:
        pass


def _clock() -> float:
    """The server's clock, for a waiting file's age: technical timing."""
    return time.time()


def _root() -> FilePath:
    """UPLOAD_ROOT, this OS user's alone: made 0700, and refused when it is a
    link or someone else's (a shared temp folder). Blocking."""
    UPLOAD_ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    if hasattr(os, "getuid"):
        info = UPLOAD_ROOT.lstat()
        if UPLOAD_ROOT.is_symlink() or info.st_uid != os.getuid():
            raise PermissionError(f"{UPLOAD_ROOT} is not this user's own folder")
        if info.st_mode & 0o077:
            UPLOAD_ROOT.chmod(0o700)
    return UPLOAD_ROOT


def _slot(user_key: int) -> FilePath:
    """The user's waiting file: one per user."""
    return UPLOAD_ROOT / str(user_key) / _SLOT


def _same(a: os.stat_result, b: os.stat_result) -> bool:
    return (a.st_ino, a.st_mtime_ns, a.st_size) == (b.st_ino, b.st_mtime_ns, b.st_size)


def _sweep() -> None:
    """Delete every file in the slots that is UPLOAD_EXPIRY_SECONDS old (a
    partial upload's too); the user whose waiting file it was is marked
    expired. Blocking."""
    if not UPLOAD_ROOT.is_dir():
        return
    oldest = _clock() - UPLOAD_EXPIRY_SECONDS
    for path in UPLOAD_ROOT.glob("*/*"):
        try:
            if path.stat().st_mtime > oldest:
                continue
            path.unlink()
        except OSError:
            continue
        if path.name == _SLOT and path.parent.name.isdigit():
            with _expired_lock:
                _expired.add(int(path.parent.name))


def _sweep_later() -> None:
    """A sweep just after a file uploaded now expires, so it is gone then
    even when nobody asks."""
    loop = asyncio.get_running_loop()
    loop.call_later(UPLOAD_EXPIRY_SECONDS + 1, lambda: loop.run_in_executor(None, _sweep))


def _new_upload(user_key: int) -> FilePath:
    """Where a new upload of the user's is written while it arrives: the
    waiting file, if any, is deleted first (the new one replaces it), and
    the expiry mark dropped. Blocking."""
    _sweep()
    folder = _root() / str(user_key)
    folder.mkdir(mode=0o700, exist_ok=True)
    _empty_slot(user_key)
    return folder / f"{_SLOT}.{secrets.token_hex(8)}.partial"


def _keep_upload(user_key: int, partial: FilePath) -> tuple[FilePath, os.stat_result]:
    """The upload, now whole, becomes the user's waiting file. Blocking."""
    slot = _slot(user_key)
    os.replace(partial, slot)
    return slot, slot.stat()


def _waiting(user_key: int) -> tuple[FilePath, os.stat_result] | str | None:
    """The user's waiting file and its stat; _EXPIRED when it expired (it is
    gone); None when none waits. Sweeps first. Blocking."""
    _sweep()
    path = _slot(user_key)
    try:
        return path, path.stat()
    except FileNotFoundError:
        with _expired_lock:
            return _EXPIRED if user_key in _expired else None


def _empty_slot(user_key: int, only: os.stat_result | None = None) -> None:
    """Delete the user's waiting file and drop their expiry mark; with
    `only`, the file only when it is still that one (a newer upload stays).
    Blocking."""
    path = _slot(user_key)
    try:
        if only is None or _same(path.stat(), only):
            path.unlink()
    except FileNotFoundError:
        pass
    finally:
        with _expired_lock:
            _expired.discard(user_key)
