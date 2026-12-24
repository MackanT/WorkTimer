"""The backups API (spec next-ui-build-6 D1; ticket 01): GET and POST
/api/data/backups, and GET /api/data/backups/{name}.

The list is the user's own backups folder (services/backups.py), newest
first and at most KEEP, each with its name, its file time in the user's zone,
its tag from the name and its size. Back up now writes an export of the
user's data there and answers its entry; a failure is a 500 with the error's
text. A download serves only a name the list gives this user, as
application/gzip with its name; any other name is a 404, a path or another
user's backup included. Every route needs a sign-in, Back up now refuses a
cross-site request, and with the switch off none of them exists.

The app is put together as main.py does it (main.install_routes) on a plain
FastAPI app; its users live on throwaway databases of the dev Postgres, a
hosted one carrying a simulated Access token (tests/_access.py).
"""

import gzip
import json
import logging
import os
import re
from datetime import datetime, timezone
from pathlib import Path

import psycopg
import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, BOB, CONFIG, token, verifier
from src import api, auth
from src import globals as wt_globals
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.pg_database import PgDatabase
from src.services.backups import KEEP, create_backup

INSTANT = datetime(2026, 3, 11, 11, 30, tzinfo=timezone.utc)
NAME = re.compile(r"^worktimer_\d{4}-\d{2}-\d{2}_\d{6}\.json\.gz$")


class _App(FastAPI):
    """The app as NiceGUI gives it: FastAPI plus on_startup (the heartbeat's)."""

    def on_startup(self, handler):
        self.startup = handler


@pytest.fixture
def client(monkeypatch) -> TestClient:
    """The app as main.py sets it up, with the switch on and no tracker engine."""
    monkeypatch.setenv(api.SWITCH, "1")
    monkeypatch.setattr(core_app, "_tracker_engines", {})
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


def _place(folder: Path, name: str, at: float, content: bytes = b"backup") -> Path:
    """A backup file written at `at` (epoch seconds)."""
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / name
    path.write_bytes(content)
    os.utime(path, (at, at))
    return path


def _user_key(app_db, sub: str) -> int:
    with psycopg.connect(app_db) as admin:
        [(key,)] = admin.execute("select key_user from users where bk_user = %s",
                                 (sub,)).fetchall()
    return key


# ── GET /api/data/backups ───────────────────────────────────────────────────


@pytest.mark.postgres
def test_no_backups_is_an_empty_list(client, app_db, tmp_path):
    assert client.get("/api/data/backups").json() == []


@pytest.mark.postgres
def test_the_list_is_newest_first_with_the_file_time_in_the_users_zone_the_tag_and_size(
        client, app_db, tmp_path):
    _data_layer(1, tmp_path).set_user_timezone("Asia/Tokyo")
    at = INSTANT.timestamp()
    folder = _folder(tmp_path)
    _place(folder, "worktimer_2026-03-10_080000.json.gz", at - 86400, b"a" * 10)
    _place(folder, "worktimer_2026-03-11_113000_before-import.json.gz", at, b"b" * 20)
    _place(folder, "worktimer_2026-03-11_120000_before-restore.json.gz", at + 1800, b"c" * 30)
    _place(folder, "worktimer_2026-03-11_130000.json.gz", at + 5400, b"d" * 40)
    _place(folder, "notes.txt", at)  # not a backup
    _place(folder, "worktimer_2026-03-09_000000.db", at)  # a 5.x copy: not this app's

    response = client.get("/api/data/backups")

    assert response.status_code == 200
    assert response.json() == [
        {"name": "worktimer_2026-03-11_130000.json.gz", "created": "2026-03-11T22:00:00+09:00",
         "tag": None, "size": 40},
        {"name": "worktimer_2026-03-11_120000_before-restore.json.gz",
         "created": "2026-03-11T21:00:00+09:00", "tag": "before-restore", "size": 30},
        {"name": "worktimer_2026-03-11_113000_before-import.json.gz",
         "created": "2026-03-11T20:30:00+09:00", "tag": "before-import", "size": 20},
        {"name": "worktimer_2026-03-10_080000.json.gz", "created": "2026-03-10T20:30:00+09:00",
         "tag": None, "size": 10},
    ]


@pytest.mark.postgres
def test_the_list_shows_at_most_ten_and_only_those_download(client, app_db, tmp_path):
    folder = _folder(tmp_path)
    names = [f"worktimer_2026-01-{day:02d}_000000.json.gz" for day in range(1, 13)]
    for i, name in enumerate(names):
        _place(folder, name, 1000 + i)

    listed = [b["name"] for b in client.get("/api/data/backups").json()]

    assert KEEP == 10
    assert listed == names[::-1][:10]
    assert client.get(f"/api/data/backups/{names[2]}").status_code == 200
    assert client.get(f"/api/data/backups/{names[1]}").json() == {"detail": "No such backup"}


# ── POST /api/data/backups (Back up now) ────────────────────────────────────


@pytest.mark.postgres
def test_back_up_now_exports_the_users_data_and_answers_its_entry(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    db.insert_customer("Acme", "2025-01-01", 1000)

    response = client.post("/api/data/backups")

    assert response.status_code == 201
    backup = response.json()
    assert NAME.match(backup["name"]) and backup["tag"] is None
    path = _folder(tmp_path) / backup["name"]
    assert backup["size"] == path.stat().st_size
    assert datetime.fromisoformat(backup["created"]).utcoffset() is not None
    export = json.loads(gzip.decompress(path.read_bytes()))
    assert export["format"] == PgDatabase.EXPORT_FORMAT
    assert [c["customer_name"] for c in export["tables"]["customers"]] == ["Acme"]
    assert client.get("/api/data/backups").json() == [backup]


@pytest.mark.postgres
def test_back_up_now_keeps_the_newest_ten(client, app_db, tmp_path):
    folder = _folder(tmp_path)
    for day in range(1, 13):
        _place(folder, f"worktimer_2026-01-{day:02d}_000000.json.gz", 1000 + day)

    new = client.post("/api/data/backups").json()

    assert len(list(folder.glob("worktimer_*.json.gz"))) == 10
    assert client.get("/api/data/backups").json()[0] == new


@pytest.mark.postgres
def test_a_backup_that_fails_answers_500_with_its_error(client, app_db, tmp_path, monkeypatch):
    def full(self, dest_path):
        raise OSError("No space left on device")

    monkeypatch.setattr(PgDatabase, "backup_to", full)

    response = client.post("/api/data/backups")

    assert response.status_code == 500
    assert response.json() == {"detail": "Backup failed: No space left on device"}
    assert client.get("/api/data/backups").json() == []


# ── GET /api/data/backups/{name} ────────────────────────────────────────────


@pytest.mark.postgres
def test_a_listed_backup_downloads_as_gzip_with_its_name(client, app_db, tmp_path):
    backup = client.post("/api/data/backups").json()

    response = client.get(f"/api/data/backups/{backup['name']}")

    assert response.status_code == 200
    assert response.headers["content-type"] == "application/gzip"
    assert response.headers["content-disposition"] == (
        f"attachment; filename=\"{backup['name']}\"; filename*=UTF-8''{backup['name']}")
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.content == (_folder(tmp_path) / backup["name"]).read_bytes()
    assert json.loads(gzip.decompress(response.content))["format"] == PgDatabase.EXPORT_FORMAT


@pytest.mark.postgres
@pytest.mark.parametrize("name", [
    "worktimer_2026-01-01_000000.json.gz",          # not there
    "notes.txt",                                     # in the folder, not a backup
    "worktimer_2026-01-02_000000.db",                # a 5.x copy in the folder
    "..",
    "%2E%2E",
    "..%2Fsecret.json.gz",                           # the data folder, one up
    "..%2F..%2Fdata%2Fsecret.json.gz",
    "%2E%2E%2Fsecret.json.gz",
    "backups%2Fworktimer_2026-01-03_000000.json.gz",  # a listed one, as a path
    "worktimer_2026-01-03_000000.json.gz%2F",
    "worktimer_2026-01-03_000000.json.gz%00",
])
def test_any_other_name_is_404(client, app_db, tmp_path, name):
    folder = _folder(tmp_path)
    _place(folder, "worktimer_2026-01-03_000000.json.gz", 1000)
    _place(folder, "notes.txt", 1000, b"secret")
    _place(folder, "worktimer_2026-01-02_000000.db", 1000, b"secret")
    _place(tmp_path / "data", "secret.json.gz", 1000, b"secret")

    response = client.get(f"/api/data/backups/{name}")

    assert response.status_code == 404
    assert response.headers["content-type"] == "application/json"
    assert b"secret" not in response.content


# ── Each user's own, sign-in, the cross-site guard and the switch ───────────


@pytest.mark.postgres
def test_another_user_never_sees_or_downloads_user_1s_backups(client, app_db, hosted,
                                                              tmp_path):
    ada, bob = {ACCESS_HEADER: token(sub=ADA)}, {ACCESS_HEADER: token(sub=BOB)}
    owners = create_backup(_data_layer(1, tmp_path), str(_db_file(tmp_path))).name

    # Neither sees user 1's backup, nor can download it by its name.
    for headers in (ada, bob):
        assert client.get("/api/data/backups", headers=headers).json() == []
        response = client.get(f"/api/data/backups/{owners}", headers=headers)
        assert response.status_code == 404
        assert response.json() == {"detail": "No such backup"}

    # Ada's Back up now goes into her own folder, and only she sees it.
    made = client.post("/api/data/backups", headers=ada)
    assert made.status_code == 201
    adas = made.json()["name"]
    ada_key, bob_key = _user_key(app_db, ADA), _user_key(app_db, BOB)
    assert (_folder(tmp_path, ada_key) / adas).is_file()
    assert [b["name"] for b in client.get("/api/data/backups", headers=ada).json()] == [adas]
    assert client.get(f"/api/data/backups/{adas}", headers=ada).content == (
        _folder(tmp_path, ada_key) / adas).read_bytes()
    assert client.get("/api/data/backups", headers=bob).json() == []
    assert client.get(f"/api/data/backups/{adas}", headers=bob).status_code == 404
    assert not _folder(tmp_path, bob_key).exists()
    assert [p.name for p in _folder(tmp_path).iterdir()] == [owners]


@pytest.mark.postgres
def test_a_cross_site_back_up_now_is_refused(client, app_db, tmp_path):
    responses = (client.post("/api/data/backups", headers={"Sec-Fetch-Site": "cross-site"}),
                 client.post("/api/data/backups", headers={"Origin": "https://evil.example"}))

    assert [r.status_code for r in responses] == [403, 403]
    assert all(r.json() == {"error": "cross-site request refused"} for r in responses)
    assert not _folder(tmp_path).exists()


def test_the_backup_routes_need_a_sign_in(client, hosted):
    for response in (client.get("/api/data/backups"),
                     client.post("/api/data/backups"),
                     client.get("/api/data/backups/worktimer_2026-01-01_000000.json.gz")):
        assert response.status_code == 401
        assert response.json() == {"detail": "Not signed in"}


def test_with_the_switch_off_there_are_no_backup_routes(monkeypatch):
    monkeypatch.delenv(api.SWITCH, raising=False)
    app = _App()
    main.install_routes(app)
    off = TestClient(app)

    assert off.get("/api/data/backups").status_code == 404
    assert off.post("/api/data/backups").status_code == 404
    assert off.get("/api/data/backups/worktimer_2026-01-01_000000.json.gz").status_code == 404
