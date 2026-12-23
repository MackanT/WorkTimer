"""Restore through the API (spec next-ui-build-6 D2; ticket 02): GET and POST
/api/data/backups/{name}/restore.

The preview compares the account now with the backup by five rows
(customers, projects, time entries, trackers, saved queries), with the
backup's running timers and importer.prepare's notes and problems; nothing is
written. The restore takes a before-restore backup first, loads the backup
in place of the account's data (Excel's earlier imports included, so their
Undo works again), restarts the user's tracker engine and answers the
account's counts and the new backup's entry. The time zone, notes and
settings files stay. A timer running in the backup runs again from its
start. Only a name the list gives this user is restored; a backup that
cannot be read or has problems is refused with 409, as is a second import or
restore while one runs. Both need a sign-in, the restore refuses a
cross-site request, and with the switch off neither exists.

The app is put together as main.py does it (main.install_routes) on a plain
FastAPI app; its users live on throwaway databases of the dev Postgres, a
hosted one carrying a simulated Access token (tests/_access.py).
"""

import dataclasses
import gzip
import json
import logging
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timezone
from decimal import Decimal
from pathlib import Path

import psycopg
import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, CONFIG, token, verifier
from src import api, auth, importer
from src import globals as wt_globals
from src.api import routes_data
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.paste_import import Entry
from src.services.backups import create_backup

BUSY = {"detail": "An import or restore is already running"}
NO_BACKUP = {"detail": "No such backup"}
STARTED = datetime(2026, 3, 11, 7, 15, tzinfo=timezone.utc)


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
def client(monkeypatch, restarts) -> TestClient:
    """The app as main.py sets it up, with the switch on, no tracker engine
    and no import or restore running."""
    monkeypatch.setenv(api.SWITCH, "1")
    monkeypatch.setattr(core_app, "_tracker_engines", {})
    monkeypatch.setattr(routes_data, "_replacing", set())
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


def _folder(tmp_path, user_key: int = 1) -> Path:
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


def _pasted(*rows) -> list[Entry]:
    """Entries as src/paste_import.parse makes them: (day, customer, project, hours)."""
    return [Entry(n, date.fromisoformat(day), customer, project, Decimal(str(hours)), None, None,
                  "")
            for n, (day, customer, project, hours) in enumerate(rows, start=2)]


def _seed(db) -> str:
    """Acme with Build and a running timer on it, a saved query, and an Excel
    import that adds Beta AB; the import's batch."""
    db.insert_customer("Acme", "2026-01-01", 1000)
    db.insert_project("Acme", "Build")
    db.start_timer(_project(db, "Acme", "Build"), started_at=STARTED)
    db.insert_saved_query("mine", "select 1")
    return db.import_pasted_entries(
        _pasted(("2026-03-02", "Acme", "Build", 2), ("2026-03-03", "Beta AB", "Ops", 3)),
        rates={"Beta AB": 950})["import_batch"]


def _imports(db) -> list[dict]:
    """Excel's earlier imports: their batch, when, entries and days."""
    return db.get_imports().astype({"imported_at": str}).to_dict("records")


def _change(db, batch: str) -> None:
    """After the backup: the import undone, the timer stopped, a new
    customer, the saved query gone."""
    db.undo_import(batch)
    db.stop_timer(_project(db, "Acme", "Build"))
    db.insert_customer("Gamma", "2026-01-01", 500)
    db.delete_saved_query("mine")


def _url(name: str) -> str:
    return f"/api/data/backups/{name}/restore"


# ── The round trip ──────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_a_restore_brings_back_the_backups_rows_and_excels_imports(client, app_db, tmp_path,
                                                                     restarts):
    db = _data_layer(1, tmp_path)
    batch = _seed(db)
    held, imports, totals = db.account_counts(), _imports(db), db.import_totals()
    backup = client.post("/api/data/backups").json()
    _change(db, batch)
    changed = db.account_counts()

    preview = client.get(_url(backup["name"]))

    assert preview.status_code == 200
    assert held == {"customers": 2, "projects": 2, "time_entries": 3, "trackers": 0,
                    "saved_queries": 1}
    assert preview.json() == {"now": changed, "backup": held, "running": 1, "notes": [],
                              "problems": []}
    assert changed == {"customers": 3, "projects": 2, "time_entries": 1, "trackers": 0,
                       "saved_queries": 0}
    assert db.account_counts() == changed  # the preview writes nothing
    assert restarts == []

    restored = client.post(_url(backup["name"]))

    assert restored.status_code == 200
    body = restored.json()
    assert body["counts"] == held
    assert body["before_restore"]["tag"] == "before-restore"
    assert body["before_restore"]["name"].endswith("_before-restore.json.gz")
    assert db.account_counts() == held
    assert db.import_totals().equals(totals)
    assert sorted(db.get_data_input_list().customer_name.unique()) == ["Acme", "Beta AB"]
    assert [q for q in db.get_query_list().query_name if q == "mine"] == ["mine"]
    # Excel's earlier import is back, as it was, and its Undo works again.
    assert _imports(db) == imports
    assert imports[0]["import_batch"] == batch and imports[0]["entries"] == 2
    assert db.undo_import(batch) == 2
    assert restarts == [1]


@pytest.mark.postgres
def test_the_before_restore_backup_is_listed_and_holds_what_the_account_had(client, app_db,
                                                                           tmp_path):
    db = _data_layer(1, tmp_path)
    batch = _seed(db)
    backup = client.post("/api/data/backups").json()
    _change(db, batch)
    changed = db.account_counts()

    saved = client.post(_url(backup["name"])).json()["before_restore"]

    listed = client.get("/api/data/backups").json()
    assert listed[0] == saved
    assert [b["name"] for b in listed] == [saved["name"], backup["name"]]
    export = json.loads(gzip.decompress((_folder(tmp_path) / saved["name"]).read_bytes()))
    assert importer.export_counts(export) == changed
    # Restoring it goes back to before the restore.
    assert client.get(_url(saved["name"])).json()["backup"] == changed
    assert client.post(_url(saved["name"])).json()["counts"] == changed
    assert db.account_counts() == changed


@pytest.mark.postgres
def test_a_restore_leaves_the_time_zone_notes_and_settings_files(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    backup = client.post("/api/data/backups").json()
    db.set_user_timezone("Asia/Tokyo")
    note = tmp_path / "data" / "notes" / "Acme.md"
    note.parent.mkdir(parents=True)
    note.write_text("# Acme\n")
    settings = tmp_path / "settings" / "time_settings.yml"
    settings.parent.mkdir(parents=True, exist_ok=True)
    settings.write_text("time_settings:\n  rounding: 15\n")
    files = {p: p.read_bytes() for p in tmp_path.rglob("*")
             if p.is_file() and "backups" not in p.parts}

    assert client.post(_url(backup["name"])).status_code == 200

    assert db.get_user_timezone() == "Asia/Tokyo"
    assert client.get("/api/me").json()["timezone"] == "Asia/Tokyo"
    assert {p: p.read_bytes() for p in tmp_path.rglob("*")
            if p.is_file() and "backups" not in p.parts} == files


@pytest.mark.postgres
def test_a_timer_running_in_the_backup_runs_again_from_its_start(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    backup = client.post("/api/data/backups").json()
    db.stop_timer(_project(db, "Acme", "Build"))
    assert db.get_running_timer_rows() == []

    assert client.get(_url(backup["name"])).json()["running"] == 1
    assert client.post(_url(backup["name"])).status_code == 200

    [timer] = db.get_running_timer_rows()
    assert (timer.customer_name, timer.project_name) == ("Acme", "Build")
    assert timer.start_epoch == STARTED.timestamp()


# ── What is refused ─────────────────────────────────────────────────────────


@pytest.mark.postgres
@pytest.mark.parametrize("name", [
    "worktimer_2026-01-01_000000.json.gz",          # not there
    "..",
    "..%2Fsecret.json.gz",                           # the data folder, one up
    "%2E%2E%2Fsecret.json.gz",
    "backups%2Fworktimer_2026-01-03_000000.json.gz",  # a listed one, as a path
])
def test_any_other_name_is_404_and_nothing_is_written(client, app_db, tmp_path, restarts, name):
    db = _data_layer(1, tmp_path)
    _seed(db)
    real = create_backup(db, str(_db_file(tmp_path)))
    (real.parent / "worktimer_2026-01-03_000000.json.gz").write_bytes(real.read_bytes())
    (tmp_path / "data" / "secret.json.gz").write_bytes(real.read_bytes())
    db.insert_customer("Gamma", "2026-01-01", 500)
    held, folder = db.account_counts(), sorted(_folder(tmp_path).iterdir())

    for response in (client.get(_url(name)), client.post(_url(name))):
        assert response.status_code == 404
        assert response.headers["content-type"] == "application/json"

    assert db.account_counts() == held
    assert sorted(_folder(tmp_path).iterdir()) == folder
    assert restarts == []


@pytest.mark.postgres
def test_a_backup_that_cannot_be_read_is_refused_with_409(client, app_db, tmp_path, restarts):
    db = _data_layer(1, tmp_path)
    _seed(db)
    held = db.account_counts()
    folder = _folder(tmp_path)
    folder.mkdir(parents=True)
    name = "worktimer_2026-01-01_000000.json.gz"
    (folder / name).write_bytes(gzip.compress(b'{"format": "something else"}'))

    for response in (client.get(_url(name)), client.post(_url(name))):
        assert response.status_code == 409
        assert response.json() == {"detail": "This backup can't be read: Not a WorkTimer export"}

    assert [p.name for p in folder.iterdir()] == [name]  # no before-restore backup
    assert db.account_counts() == held
    assert restarts == []


@pytest.mark.postgres
def test_a_backup_with_problems_is_refused_with_409_and_them(client, app_db, tmp_path,
                                                            monkeypatch, restarts):
    db = _data_layer(1, tmp_path)
    _seed(db)
    backup = client.post("/api/data/backups").json()
    db.insert_customer("Gamma", "2026-01-01", 500)
    held = db.account_counts()
    real = importer.prepare
    monkeypatch.setattr(importer, "prepare", lambda path, db: dataclasses.replace(
        real(path, db), problems=["Bonus periods overlap", "A wage period has no start"]))

    preview = client.get(_url(backup["name"])).json()
    response = client.post(_url(backup["name"]))

    assert preview["problems"] == ["Bonus periods overlap", "A wage period has no start"]
    assert response.status_code == 409
    assert response.json() == {
        "detail": "This backup can't be restored: Bonus periods overlap; A wage period has no "
                  "start",
        "problems": ["Bonus periods overlap", "A wage period has no start"]}
    assert [b["name"] for b in client.get("/api/data/backups").json()] == [backup["name"]]
    assert db.account_counts() == held
    assert restarts == []


@pytest.mark.postgres
def test_a_restore_that_fails_leaves_the_account_and_can_run_again(client, app_db, tmp_path,
                                                                    monkeypatch, restarts):
    db = _data_layer(1, tmp_path)
    _seed(db)
    held = db.account_counts()
    backup = client.post("/api/data/backups").json()
    db.insert_customer("Gamma", "2026-01-01", 500)
    changed = db.account_counts()
    real = db.import_export

    def broken(data, replace=False):
        data["tables"]["projects"][0]["fk_customer"] = 999_999  # names no customer
        return real(data, replace=replace)

    monkeypatch.setattr(db, "import_export", broken)
    failed = client.post(_url(backup["name"]))
    monkeypatch.setattr(db, "import_export", real)

    assert failed.status_code == 500
    assert failed.json()["detail"].startswith("Restore failed: projects row ")
    assert db.account_counts() == changed  # one transaction: nothing replaced
    assert restarts == []
    again = client.post(_url(backup["name"]))
    assert again.status_code == 200 and again.json()["counts"] == held


@pytest.mark.postgres
def test_a_second_import_or_restore_while_one_runs_answers_409(client, app_db, tmp_path,
                                                               monkeypatch, restarts):
    db = _data_layer(1, tmp_path)
    _seed(db)
    backup = client.post("/api/data/backups").json()
    loading, release = threading.Event(), threading.Event()
    real = importer.load

    def slow(prepared, database, replace=False):
        loading.set()
        assert release.wait(30)
        return real(prepared, database, replace)

    monkeypatch.setattr(importer, "load", slow)
    with ThreadPoolExecutor(1) as pool:
        first = pool.submit(client.post, _url(backup["name"]))
        assert loading.wait(30)
        second = client.post(_url(backup["name"]))
        preview = client.get(_url(backup["name"]))  # reads only: it still answers
        release.set()
        first = first.result(30)

    assert second.status_code == 409 and second.json() == BUSY
    assert preview.status_code == 200
    assert first.status_code == 200
    tags = [b["tag"] for b in client.get("/api/data/backups").json()]
    assert tags == ["before-restore", None]  # the second took no backup
    assert restarts == [1]
    # Done: the next one runs.
    assert client.post(_url(backup["name"])).status_code == 200


def test_the_lock_is_per_user_and_freed_however_the_block_ends():
    with routes_data.one_replace(7) as first:
        with routes_data.one_replace(7) as second, routes_data.one_replace(8) as other:
            assert (first, second, other) == (True, False, True)
        with routes_data.one_replace(7) as still:
            assert still is False  # the second's end left the first's hold
    with pytest.raises(RuntimeError):
        with routes_data.one_replace(7):
            raise RuntimeError("boom")
    with routes_data.one_replace(7) as free, routes_data.one_replace(8) as free_too:
        assert (free, free_too) == (True, True)


# ── Each user's own, sign-in, the cross-site guard and the switch ───────────


@pytest.mark.postgres
def test_another_user_can_neither_preview_nor_restore_user_1s_backup(client, app_db, hosted,
                                                                     tmp_path, restarts):
    ada = {ACCESS_HEADER: token(sub=ADA)}
    owner = _data_layer(1, tmp_path)
    _seed(owner)
    owners = create_backup(owner, str(_db_file(tmp_path))).name
    assert client.get("/api/data/backups", headers=ada).json() == []
    ada_db = _data_layer(_user_key(app_db, ADA), tmp_path)
    ada_db.insert_customer("Ada's", "2026-01-01", 700)
    adas = ada_db.account_counts()

    for response in (client.get(_url(owners), headers=ada),
                     client.post(_url(owners), headers=ada)):
        assert response.status_code == 404
        assert response.json() == NO_BACKUP

    assert ada_db.account_counts() == adas
    assert not _folder(tmp_path, _user_key(app_db, ADA)).exists()
    assert [p.name for p in _folder(tmp_path).iterdir()] == [owners]
    assert restarts == []

    # Ada's own backup restores into her account only, and her lock is hers.
    mine = client.post("/api/data/backups", headers=ada).json()["name"]
    with routes_data.one_replace(1):
        restored = client.post(_url(mine), headers=ada)
    assert restored.status_code == 200 and restored.json()["counts"] == adas
    assert restarts == [_user_key(app_db, ADA)]
    assert owner.get_data_input_list().customer_name.nunique() == 2


@pytest.mark.postgres
def test_a_cross_site_restore_is_refused(client, app_db, tmp_path, restarts):
    db = _data_layer(1, tmp_path)
    _seed(db)
    backup = client.post("/api/data/backups").json()
    db.insert_customer("Gamma", "2026-01-01", 500)
    held = db.account_counts()

    responses = (client.post(_url(backup["name"]), headers={"Sec-Fetch-Site": "cross-site"}),
                 client.post(_url(backup["name"]), headers={"Origin": "https://evil.example"}))

    assert [r.status_code for r in responses] == [403, 403]
    assert all(r.json() == {"error": "cross-site request refused"} for r in responses)
    assert db.account_counts() == held
    assert [b["name"] for b in client.get("/api/data/backups").json()] == [backup["name"]]
    assert restarts == []


def test_the_restore_routes_need_a_sign_in(client, hosted):
    name = "worktimer_2026-01-01_000000.json.gz"
    for response in (client.get(_url(name)), client.post(_url(name))):
        assert response.status_code == 401
        assert response.json() == {"detail": "Not signed in"}


def test_with_the_switch_off_there_are_no_restore_routes(monkeypatch):
    monkeypatch.delenv(api.SWITCH, raising=False)
    app = _App()
    main.install_routes(app)
    off = TestClient(app)

    name = "worktimer_2026-01-01_000000.json.gz"
    assert off.get(_url(name)).status_code == 404
    assert off.post(_url(name)).status_code == 404
