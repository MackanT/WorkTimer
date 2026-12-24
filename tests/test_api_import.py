"""The account import through the API (spec next-ui-build-6 D3; ticket 03):
POST /api/data/import, POST /api/data/import/confirm and DELETE
/api/data/import.

An upload waits in the user's upload slot (one file per user, in the
system's temp folder, never the backups folder; a new upload replaces the
old one) and answers its preview. A file over 95 MB gets 413 as it passes
the limit, never stored whole. Confirm imports the waiting file: into an
account with data only with `replace`, after a before-import backup (NiceGUI's
import shares that code, tests/test_importer.py); an empty account takes
none. It writes a zip's notes and settings as NiceGUI does, restarts the
tracker engine, answers the before/after report and empties the slot.
Cancel empties it too. A file waits 30 minutes: then it is gone and confirm
answers 410. Problems block confirm with 409, as does a second import or
restore while one runs. Each user's slot is their own; every route needs a
sign-in, the writes refuse a cross-site request, and with the switch off
none exists.

The app is put together as main.py does it (main.install_routes) on a plain
FastAPI app; its users live on throwaway databases of the dev Postgres, a
hosted one carrying a simulated Access token (tests/_access.py).
"""

import asyncio
import dataclasses
import gzip
import json
import logging
import os
import time
import zipfile
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
from zoneinfo import ZoneInfo

import psycopg
import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, BOB, CONFIG, token, verifier
from src import api, auth, importer
from src import globals as wt_globals
from src.api import routes_data
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.paste_import import Entry
from src.services import replacing

IMPORT = "/api/data/import"
CONFIRM = "/api/data/import/confirm"
BUSY = {"detail": "An import or restore is already running"}
NO_FILE = {"detail": "No file is waiting: choose one first"}
EXPIRED = {"detail": "The file has expired: choose it again."}
TOO_LARGE = {"detail": "The file is over 95 MB — leave out data\\backups"}
HAS_DATA = {"detail": "This account already has data — import into an empty account, or "
                      "choose to replace everything"}
BAD_UPLOAD = {"detail": "Send one file as multipart/form-data, in the field file"}
NOTHING = {"customers": 0, "projects": 0, "time_entries": 0, "trackers": 0, "saved_queries": 0}


class _App(FastAPI):
    """The app as NiceGUI gives it: FastAPI plus on_startup (the heartbeat's)."""

    def on_startup(self, handler):
        self.startup = handler


@pytest.fixture
def restarts(monkeypatch) -> list[int]:
    """The users whose tracker engine the API restarted, in turn; none is
    really started."""
    restarted = []
    monkeypatch.setattr(core_app, "restart_tracker_engine_in_background",
                        lambda user_key, query_engine: restarted.append(user_key))
    return restarted


@pytest.fixture
def uploads(tmp_path, monkeypatch) -> Path:
    """The users' upload slots in tmp_path, none expired; NiceGUI's notes
    folder in tmp_path too (never the real data/notes)."""
    from src.pages import notepad

    root = tmp_path / "uploads"
    monkeypatch.setattr(routes_data, "UPLOAD_ROOT", root)
    monkeypatch.setattr(routes_data, "_expired", set())
    monkeypatch.setattr(notepad, "DATA_DIR", tmp_path / "notes-data")
    return root


@pytest.fixture
def client(monkeypatch, restarts, uploads) -> TestClient:
    """The app as main.py sets it up, with the switch on, no tracker engine
    and no import or restore running."""
    monkeypatch.setenv(api.SWITCH, "1")
    monkeypatch.setattr(core_app, "_tracker_engines", {})
    monkeypatch.setattr(replacing, "_replacing", set())
    app = _App()
    main.install_routes(app)
    return TestClient(app)


@pytest.fixture
def app_db(pg_schema_db, pg_logins, tmp_path, monkeypatch):
    """A fresh database as the app's DATABASE_URL, single-user; the data
    folder and user 1's settings in tmp_path. Yields the admin conninfo."""
    from psycopg.conninfo import make_conninfo

    url = make_conninfo(pg_schema_db, user="worktimer_app", password=pg_logins["worktimer_app"])
    monkeypatch.setenv("DATABASE_URL", url)
    monkeypatch.delenv("DATABASE_URL_READONLY", raising=False)
    monkeypatch.setenv("DB_NAME", str(_db_file(tmp_path)))
    monkeypatch.setenv("WORKTIMER_SETTINGS_DIR", str(tmp_path / "settings"))
    monkeypatch.setattr(core_app, "_config_loaders", {})
    monkeypatch.setattr(auth, "_config", AuthConfig())
    monkeypatch.setattr(auth, "_verifier", None)
    yield pg_schema_db
    for key in [k for k in wt_globals._shared_databases if k[0] == url]:
        wt_globals._shared_databases.pop(key)
    if url in wt_globals._shared_pools:
        wt_globals._shared_pools.pop(url).close()


@pytest.fixture
def hosted(monkeypatch):
    """Sign-in through Cloudflare Access, its keys local."""
    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())


def _db_file(tmp_path) -> Path:
    """The settings' db_path: it names the data folder."""
    return tmp_path / "data" / "worktimer.db"


def _data_layer(user_key: int, tmp_path):
    """The user's shared data layer, the one the API and their tabs use."""
    return wt_globals.QueryEngine(str(_db_file(tmp_path)), logging.getLogger("worktimer.tests"),
                                  user_key=user_key).db


def _backups(tmp_path, user_key: int = 1) -> Path:
    """The user's backups folder: data/backups for user 1, data/users/<key>/
    backups for anyone else."""
    data = tmp_path / "data"
    return (data / "backups") if user_key == 1 else (data / "users" / str(user_key) / "backups")


def _user_key(app_db, sub: str) -> int:
    with psycopg.connect(app_db) as admin:
        [(key,)] = admin.execute("select key_user from users where bk_user = %s",
                                 (sub,)).fetchall()
    return key


def _customer(db, name: str) -> int:
    df = db.get_data_input_list()
    return int(df[df.customer_name == name].iloc[0].customer_id)


def _project(db, customer: str, project: str) -> int:
    return next(p.project_id for p in db.get_customer_projects(_customer(db, customer))
                if p.project_name == project)


def _seed(db) -> None:
    """Acme with Build and a running timer on it, a saved query, and an Excel
    import that adds Beta AB."""
    db.insert_customer("Acme", "2026-01-01", 1000)
    db.insert_project("Acme", "Build")
    db.start_timer(_project(db, "Acme", "Build"))
    db.insert_saved_query("mine", "select 1")
    rows = [("2026-03-02", "Acme", "Build", 2), ("2026-03-03", "Beta AB", "Ops", 3)]
    db.import_pasted_entries(
        [Entry(n, date.fromisoformat(day), customer, project, Decimal(str(hours)), None, None,
               "") for n, (day, customer, project, hours) in enumerate(rows, start=2)],
        rates={"Beta AB": 950})


def _export(db, folder: Path) -> bytes:
    """The account's data as a WorkTimer backup (.json.gz), written outside
    any backups folder."""
    folder.mkdir(parents=True, exist_ok=True)
    return Path(db.backup_to(str(folder / f"export_{time.monotonic_ns()}.json.gz"))).read_bytes()


def _upload(client, content: bytes, name: str = "worktimer.json.gz", **kwargs):
    return client.post(IMPORT, files={"file": (name, content, "application/octet-stream")},
                       **kwargs)


def _waiting(uploads: Path) -> dict[str, bytes]:
    """Every file in the users' slots, by <key>/<name>."""
    return {p.relative_to(uploads).as_posix(): p.read_bytes()
            for p in sorted(uploads.glob("*/*"))} if uploads.exists() else {}


def _report_rows(totals) -> list[dict]:
    """importer.report's rows for a file whose numbers all arrive."""
    return [{"customer": t.customer, "entries_before": int(t.entries),
             "entries_after": int(t.entries), "hours_before": round(float(t.hours), 4),
             "hours_after": round(float(t.hours), 4), "cost_before": round(float(t.cost), 2),
             "cost_after": round(float(t.cost), 2), "match": True}
            for t in totals.itertuples(index=False)]


# ── The round trip ──────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_an_upload_is_previewed_then_replaces_the_accounts_data_after_a_backup(
        client, app_db, tmp_path, uploads, restarts):
    db = _data_layer(1, tmp_path)
    _seed(db)
    held, totals = db.account_counts(), db.import_totals()
    export = _export(db, tmp_path / "exports")
    db.insert_customer("Gamma", "2026-01-01", 500)
    db.delete_saved_query("mine")
    changed = db.account_counts()

    preview = _upload(client, export)

    assert preview.status_code == 200
    body = preview.json()
    expires = datetime.fromisoformat(body.pop("expires"))
    assert body == {"kind": "v6 export", "file": held, "now": changed, "note_files": 0,
                    "settings_files": 0, "notes": [], "problems": [], "account_empty": False}
    # It waits in user 1's slot, outside the backups folder, for 30 minutes.
    assert _waiting(uploads) == {"1/upload": export}
    waited = (uploads / "1" / "upload").stat().st_mtime
    assert expires.timestamp() == pytest.approx(waited + 30 * 60, abs=1)
    assert expires.utcoffset() == ZoneInfo("Europe/Stockholm").utcoffset(expires)
    assert client.get("/api/data/backups").json() == []
    assert db.account_counts() == changed  # nothing is written until confirm
    assert restarts == []

    # An account with data needs replace: refused without it, nothing written.
    for asked in ({}, {"replace": False}):
        refused = client.post(CONFIRM, json=asked)
        assert refused.status_code == 409 and refused.json() == HAS_DATA
    assert db.account_counts() == changed
    assert client.get("/api/data/backups").json() == []
    assert _waiting(uploads) == {"1/upload": export}  # still waiting

    done = client.post(CONFIRM, json={"replace": True})

    assert done.status_code == 200
    body = done.json()
    saved = body.pop("before_import")
    assert body == {"customers": _report_rows(totals), "matched": True, "counts": held,
                    "note_files": 0, "settings_files": 0, "warning": None}
    assert [c["customer"] for c in body["customers"]] == ["Acme", "Beta AB"]
    assert db.account_counts() == held
    assert db.import_totals().equals(totals)
    # The before-import backup holds what the account had, and is listed.
    assert saved["tag"] == "before-import"
    assert saved["name"].endswith("_before-import.json.gz")
    assert client.get("/api/data/backups").json() == [saved]
    backup = json.loads(gzip.decompress((_backups(tmp_path) / saved["name"]).read_bytes()))
    assert importer.export_counts(backup) == changed
    # The slot is empty, and the tracker engine restarted.
    assert _waiting(uploads) == {}
    assert restarts == [1]
    assert client.post(CONFIRM, json={"replace": True}).json() == NO_FILE


@pytest.mark.postgres
@pytest.mark.parametrize("asked", [{}, {"replace": True}])
def test_an_import_into_an_empty_account_takes_no_backup(client, app_db, hosted, tmp_path,
                                                         uploads, restarts, asked):
    ada = {ACCESS_HEADER: token(sub=ADA)}
    owner = _data_layer(1, tmp_path)
    _seed(owner)
    held, owners = owner.account_counts(), owner.import_totals()
    export = _export(owner, tmp_path / "exports")

    preview = _upload(client, export, headers=ada).json()

    assert (preview["account_empty"], preview["now"], preview["file"]) == (True, NOTHING, held)
    done = client.post(CONFIRM, json=asked, headers=ada)

    assert done.status_code == 200
    body = done.json()
    assert body["before_import"] is None
    assert (body["counts"], body["matched"]) == (held, True)
    key = _user_key(app_db, ADA)
    assert _data_layer(key, tmp_path).account_counts() == held
    assert client.get("/api/data/backups", headers=ada).json() == []
    assert not _backups(tmp_path, key).exists()
    assert restarts == [key]
    assert owner.import_totals().equals(owners)  # the file's account is untouched


@pytest.mark.postgres
def test_a_zip_writes_its_notes_and_settings_as_niceguis_import_does(client, app_db, tmp_path,
                                                                     uploads, restarts):
    from src.pages import notepad

    bundle = _v5_zip(tmp_path)
    assert client.get("/api/settings/general").json()["target_hours_per_day"] == 8

    preview = _upload(client, bundle, "worktimer-data.zip").json()

    assert preview["kind"] == "5.x data folder (zip)"
    assert (preview["note_files"], preview["settings_files"]) == (1, 1)
    assert (preview["account_empty"], preview["file"]["time_entries"]) == (True, 1)
    done = client.post(CONFIRM, json={}).json()

    assert (done["note_files"], done["settings_files"], done["warning"]) == (1, 1, None)
    assert [(c["customer"], c["entries_after"], c["match"]) for c in done["customers"]] == [
        ("Acme", 1, True)]
    notes = notepad.get_notes_dir(1)
    assert (notes / "plan.md").read_bytes() == b"# Plan"
    assert (notes / "plan_assets" / "img_1.png").read_bytes() == b"png"
    assert (tmp_path / "settings" / "time_settings.yml").read_text() == "target_hours_per_day: 6\n"
    # Reloaded: the app reads the zip's settings at once.
    assert client.get("/api/settings/general").json()["target_hours_per_day"] == 6
    assert _waiting(uploads) == {}


def _v5_zip(tmp_path) -> bytes:
    """A zip of a 5.x install: its data folder (worktimer.db with Acme's one
    entry, a note and its image) and its config folder beside it."""
    from src.database import Database

    folder = tmp_path / "v5"
    folder.mkdir()
    path = folder / "worktimer.db"
    log = logging.getLogger("tests.api_import.v5")
    log.handlers, log.propagate = [logging.NullHandler()], False
    v5 = Database(str(path), log)
    v5.initialize_db()
    v5.insert_customer("Acme", "2026-01-01", 1000)
    v5.insert_project("Acme", "Build")
    df = v5.get_data_input_list()
    row = df[(df.customer_name == "Acme") & (df.project_name == "Build")].iloc[0]
    v5.insert_manual_time_row(int(row.customer_id), int(row.project_id), "2026-08-03 09:00",
                              "2026-08-03 10:00")
    v5.close()
    bundle = tmp_path / "worktimer-data.zip"
    with zipfile.ZipFile(bundle, "w") as zf:
        zf.write(path, "data/worktimer.db")
        zf.writestr("data/notes/plan.md", "# Plan")
        zf.writestr("data/notes/plan_assets/img_1.png", b"png")
        zf.writestr("config/time_settings.yml", "target_hours_per_day: 6\n")
    return bundle.read_bytes()


# ── Cancel, a new upload, and what is not kept ──────────────────────────────


@pytest.mark.postgres
def test_cancel_empties_the_slot(client, app_db, tmp_path, uploads, restarts):
    db = _data_layer(1, tmp_path)
    _seed(db)
    export = _export(db, tmp_path / "exports")
    held = db.account_counts()
    assert _upload(client, export).status_code == 200

    cancelled = client.delete(IMPORT)

    assert (cancelled.status_code, cancelled.content) == (204, b"")
    assert _waiting(uploads) == {}
    assert client.post(CONFIRM, json={"replace": True}).json() == NO_FILE
    assert client.delete(IMPORT).status_code == 204  # nothing waiting: still done
    assert db.account_counts() == held
    assert client.get("/api/data/backups").json() == []
    assert restarts == []


@pytest.mark.postgres
def test_a_new_upload_replaces_the_waiting_one(client, app_db, tmp_path, uploads):
    db = _data_layer(1, tmp_path)
    _seed(db)
    first = _export(db, tmp_path / "exports")
    db.insert_customer("Gamma", "2026-01-01", 500)
    second, held = _export(db, tmp_path / "exports"), db.account_counts()
    db.insert_customer("Delta", "2026-01-01", 600)

    _upload(client, first)
    preview = _upload(client, second).json()

    assert preview["file"] == held
    assert _waiting(uploads) == {"1/upload": second}
    assert client.post(CONFIRM, json={"replace": True}).json()["counts"] == held


@pytest.mark.postgres
def test_a_file_over_the_limit_gets_413_and_nothing_is_kept(client, app_db, tmp_path, uploads,
                                                            monkeypatch):
    db = _data_layer(1, tmp_path)
    _seed(db)
    export = _export(db, tmp_path / "exports")
    monkeypatch.setattr(importer, "UPLOAD_MAX_BYTES", len(export))
    assert _upload(client, export).status_code == 200  # exactly the limit

    for content in (export + b"\0",                   # one byte past it, as it streams
                    export + b"\0" * 200_000):        # its Content-Length says so
        response = _upload(client, content)
        assert response.status_code == 413 and response.json() == TOO_LARGE
        # Not kept, and the file waiting before is gone too: a new upload replaces it.
        assert _waiting(uploads) == {}
    assert client.post(CONFIRM, json={"replace": True}).json() == NO_FILE


class _Request:
    """A request whose body streams in chunks, without a Content-Length
    (chunked), counting the chunks read."""

    def __init__(self, body: bytes, chunk: int = 1000, content_type: str | None = None):
        self.headers = {"content-type": content_type or "multipart/form-data; boundary=b"}
        self.chunks = [body[i:i + chunk] for i in range(0, len(body), chunk)]
        self.read = 0

    async def stream(self):
        for chunk in self.chunks:
            self.read += 1
            yield chunk


def _multipart(*parts: tuple[str, str | None, bytes]) -> bytes:
    """A multipart/form-data body (boundary b) of (field, file name, data)."""
    body = b""
    for field, filename, data in parts:
        named = f'; filename="{filename}"' if filename else ""
        body += (f'--b\r\nContent-Disposition: form-data; name="{field}"{named}\r\n'
                 "Content-Type: application/octet-stream\r\n\r\n").encode() + data + b"\r\n"
    return body + b"--b--\r\n"


async def test_an_upload_is_refused_as_it_passes_the_limit_never_stored_whole(tmp_path,
                                                                            monkeypatch):
    monkeypatch.setattr(importer, "UPLOAD_MAX_BYTES", 10_000)
    monkeypatch.setattr(routes_data, "_WRITE_BYTES", 1000)
    monkeypatch.setattr(routes_data, "_DRAIN_BYTES", 0)  # read no more than it must
    request = _Request(_multipart(("file", "big.gz", b"x" * 100_000)))
    dest = tmp_path / "partial"

    with pytest.raises(routes_data._TooLarge):
        await routes_data._receive(request, dest)

    assert dest.stat().st_size <= 10_000
    assert request.read < 15 < len(request.chunks)  # the rest never arrived


async def test_an_upload_is_written_as_it_arrives(tmp_path):
    data = os.urandom(50_000)
    request = _Request(_multipart(("note", None, b"ignored"), ("file", "x.gz", data)), 777)
    dest = tmp_path / "partial"

    await routes_data._receive(request, dest)

    assert dest.read_bytes() == data
    assert request.read == len(request.chunks)


@pytest.mark.parametrize("body, content_type", [
    (_multipart(("other", "x.gz", b"data")), None),                         # not the field file
    (_multipart(("file", None, b"data")), None),                            # not a file
    (_multipart(("file", "a.gz", b"a"), ("file", "b.gz", b"b")), None),     # two files
    (_multipart(("file", "x.gz", b"data"))[:-12], None),                    # it never ends
    (b'{"file": "data"}', "application/json"),
    (_multipart(("file", "x.gz", b"data")), "multipart/form-data"),         # no boundary
])
async def test_anything_but_one_file_in_the_field_file_is_refused(tmp_path, body, content_type):
    with pytest.raises(routes_data._BadUpload):
        await routes_data._receive(_Request(body, content_type=content_type), tmp_path / "p")


@pytest.mark.postgres
def test_a_malformed_upload_gets_400_and_nothing_waits(client, app_db, tmp_path, uploads):
    for response in (client.post(IMPORT, json={"file": "data"}),
                     client.post(IMPORT, files={"other": ("x.gz", b"data")})):
        assert response.status_code == 400 and response.json() == BAD_UPLOAD
    assert _waiting(uploads) == {}


@pytest.mark.postgres
def test_a_file_that_cannot_be_read_gets_409_and_is_not_kept(client, app_db, tmp_path, uploads):
    response = _upload(client, b"hello", "notes.txt")

    assert response.status_code == 409
    assert response.json() == {"detail": "This file can't be read: Not a WorkTimer 5.x "
                                         "database, a zip of its data folder, or a v6 export"}
    assert _waiting(uploads) == {}


# ── Expiry, problems and the lock ───────────────────────────────────────────


@pytest.mark.postgres
def test_after_30_minutes_the_file_is_gone_and_confirm_answers_410(client, app_db, tmp_path,
                                                                   uploads, monkeypatch,
                                                                   restarts):
    db = _data_layer(1, tmp_path)
    _seed(db)
    export = _export(db, tmp_path / "exports")
    db.insert_customer("Gamma", "2026-01-01", 500)
    changed = db.account_counts()
    _upload(client, export)
    waited = (uploads / "1" / "upload").stat().st_mtime

    monkeypatch.setattr(routes_data, "_clock", lambda: waited + 30 * 60 - 5)
    assert client.post(CONFIRM, json={}).json() == HAS_DATA  # still waiting
    monkeypatch.setattr(routes_data, "_clock", lambda: waited + 30 * 60 + 1)

    for _ in range(2):
        response = client.post(CONFIRM, json={"replace": True})
        assert response.status_code == 410 and response.json() == EXPIRED
    assert _waiting(uploads) == {}
    assert db.account_counts() == changed
    assert client.get("/api/data/backups").json() == []
    assert restarts == []
    # A new upload waits again, and imports.
    monkeypatch.setattr(routes_data, "_clock", time.time)
    assert _upload(client, export).status_code == 200
    assert client.post(CONFIRM, json={"replace": True}).status_code == 200


@pytest.mark.postgres
def test_after_an_expiry_cancel_means_nothing_waits(client, app_db, tmp_path, uploads,
                                                    monkeypatch):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _upload(client, _export(db, tmp_path / "exports"))
    monkeypatch.setattr(routes_data, "_clock", lambda: time.time() + 31 * 60)
    assert client.post(CONFIRM, json={}).json() == EXPIRED

    client.delete(IMPORT)

    assert client.post(CONFIRM, json={}).json() == NO_FILE


def test_a_sweep_removes_every_users_expired_files_and_marks_whose_it_was(uploads, tmp_path):
    old = time.time() - 30 * 60 - 1
    for name in ("7/upload", "7/upload.1a2b.partial", "8/upload"):
        (uploads / name).parent.mkdir(parents=True, exist_ok=True)
        (uploads / name).write_bytes(b"data")
    for name in ("7/upload", "7/upload.1a2b.partial"):
        os.utime(uploads / name, (old, old))

    routes_data._sweep()

    assert _waiting(uploads) == {"8/upload": b"data"}
    assert routes_data._waiting(7) == routes_data._EXPIRED
    assert routes_data._waiting(8)[0] == uploads / "8" / "upload"
    assert routes_data._waiting(9) is None


@pytest.mark.postgres
def test_problems_block_the_import_with_409(client, app_db, tmp_path, uploads, monkeypatch,
                                            restarts):
    db = _data_layer(1, tmp_path)
    _seed(db)
    export = _export(db, tmp_path / "exports")
    db.insert_customer("Gamma", "2026-01-01", 500)
    changed = db.account_counts()
    real = importer.prepare
    monkeypatch.setattr(importer, "prepare", lambda path, db: dataclasses.replace(
        real(path, db), problems=["Bonus periods overlap", "A wage period has no start"]))

    preview = _upload(client, export).json()
    response = client.post(CONFIRM, json={"replace": True})

    assert preview["problems"] == ["Bonus periods overlap", "A wage period has no start"]
    assert response.status_code == 409
    assert response.json() == {
        "detail": "This file can't be imported: Bonus periods overlap; A wage period has no "
                  "start",
        "problems": ["Bonus periods overlap", "A wage period has no start"]}
    assert db.account_counts() == changed
    assert client.get("/api/data/backups").json() == []
    assert restarts == []


@pytest.mark.postgres
def test_confirm_shares_the_restores_one_at_a_time_lock(client, app_db, tmp_path, uploads,
                                                        restarts):
    db = _data_layer(1, tmp_path)
    _seed(db)
    export = _export(db, tmp_path / "exports")
    _upload(client, export)

    with replacing.one_replace(1):
        busy = client.post(CONFIRM, json={"replace": True})

    assert busy.status_code == 409 and busy.json() == BUSY
    assert _waiting(uploads) == {"1/upload": export}
    assert client.get("/api/data/backups").json() == []
    assert restarts == []
    assert client.post(CONFIRM, json={"replace": True}).status_code == 200


@pytest.mark.postgres
def test_an_import_that_fails_leaves_the_account_and_the_file_waiting(client, app_db, tmp_path,
                                                                      uploads, monkeypatch,
                                                                      restarts):
    db = _data_layer(1, tmp_path)
    _seed(db)
    export = _export(db, tmp_path / "exports")
    db.insert_customer("Gamma", "2026-01-01", 500)
    changed = db.account_counts()
    _upload(client, export)

    def broken(prepared, database, replace=False):
        raise RuntimeError("the disk is full")

    monkeypatch.setattr(importer, "load", broken)
    failed = client.post(CONFIRM, json={"replace": True})

    assert failed.status_code == 500
    assert failed.json() == {"detail": "Import failed: the disk is full"}
    assert db.account_counts() == changed
    assert _waiting(uploads) == {"1/upload": export}
    assert restarts == []


# ── Each user's own, sign-in, the cross-site guard and the switch ───────────


@pytest.mark.postgres
def test_another_users_slot_is_never_seen_imported_or_cancelled(client, app_db, hosted,
                                                                tmp_path, uploads, restarts):
    ada, bob = {ACCESS_HEADER: token(sub=ADA)}, {ACCESS_HEADER: token(sub=BOB)}
    owner = _data_layer(1, tmp_path)
    _seed(owner)
    held, export = owner.account_counts(), _export(owner, tmp_path / "exports")
    assert _upload(client, export, headers=ada).status_code == 200
    key = _user_key(app_db, ADA)

    # Bob has nothing waiting: his confirm imports nothing, his cancel leaves Ada's.
    assert client.post(CONFIRM, json={"replace": True}, headers=bob).json() == NO_FILE
    assert client.delete(IMPORT, headers=bob).status_code == 204
    bobs = _user_key(app_db, BOB)
    bob_db = _data_layer(bobs, tmp_path)
    assert bob_db.account_counts() == NOTHING
    assert _waiting(uploads) == {f"{key}/upload": export}

    # Bob's own upload waits in his own slot; Ada's confirm imports hers only.
    bob_db.insert_customer("Bob's", "2026-01-01", 700)
    bob_export = _export(bob_db, tmp_path / "bob")
    bob_db.insert_customer("Bob's other", "2026-01-01", 800)
    bob_now = bob_db.account_counts()
    assert _upload(client, bob_export, headers=bob).json()["file"]["customers"] == 1
    assert client.post(CONFIRM, json={}, headers=ada).json()["counts"] == held

    assert _data_layer(key, tmp_path).account_counts() == held
    assert bob_db.account_counts() == bob_now
    assert _waiting(uploads) == {f"{bobs}/upload": bob_export}
    assert restarts == [key]


@pytest.mark.postgres
def test_cross_site_import_writes_are_refused(client, app_db, tmp_path, uploads, restarts):
    db = _data_layer(1, tmp_path)
    _seed(db)
    export = _export(db, tmp_path / "exports")
    _upload(client, export)
    held = db.account_counts()

    for site in ({"Sec-Fetch-Site": "cross-site"}, {"Origin": "https://evil.example"}):
        responses = (_upload(client, b"other", headers=site),
                     client.post(CONFIRM, json={"replace": True}, headers=site),
                     client.delete(IMPORT, headers=site))
        assert [r.status_code for r in responses] == [403, 403, 403]
        assert all(r.json() == {"error": "cross-site request refused"} for r in responses)

    assert _waiting(uploads) == {"1/upload": export}
    assert db.account_counts() == held
    assert client.get("/api/data/backups").json() == []
    assert restarts == []


def test_the_import_routes_need_a_sign_in(client, hosted, uploads):
    responses = (_upload(client, b"data"), client.post(CONFIRM, json={"replace": True}),
                 client.delete(IMPORT))

    for response in responses:
        assert response.status_code == 401
        assert response.json() == {"detail": "Not signed in"}
    assert _waiting(uploads) == {}


def test_with_the_switch_off_there_are_no_import_routes(monkeypatch):
    monkeypatch.delenv(api.SWITCH, raising=False)
    app = _App()
    main.install_routes(app)
    off = TestClient(app)

    assert _upload(off, b"data").status_code == 404
    assert off.post(CONFIRM, json={"replace": True}).status_code == 404
    assert off.delete(IMPORT).status_code == 404


def test_the_sweep_is_scheduled_for_when_the_file_expires(monkeypatch):
    calls = []

    async def scheduled():
        loop = asyncio.get_running_loop()
        monkeypatch.setattr(loop, "call_later", lambda delay, *args: calls.append(delay))
        routes_data._sweep_later()

    asyncio.run(scheduled())

    assert calls == [routes_data.UPLOAD_EXPIRY_SECONDS + 1]
