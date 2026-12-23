"""The log API (spec next-ui-build-5 D8, tickets 04 and 21): GET
/api/log?after=<seq> answers {lines, last, boot}, the user's lines after
`seq`, oldest first, each {seq, time (the user's zone), level, source,
message}, the newest seq kept, and the id the process drew at startup. A page
asking above `last` (the server restarted) gets no lines. Each user gets their
own lines only, and the route needs a sign-in.

The app is put together as main.py does it (main.install_routes) on a plain
FastAPI app; its users live on throwaway databases of the dev Postgres, a
hosted one carrying a simulated Access token (tests/_access.py). The lines
come from the users' own loggers (events.user_logger), as the API's engines
and data layer log, with no NiceGUI tab open.
"""

import logging
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import psycopg
import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, BOB, CONFIG, token, verifier
from src import api, auth
from src import globals as wt_globals
from src.api import routes_log
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.core import events

ROOT = Path(__file__).resolve().parents[1]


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


@pytest.fixture(autouse=True)
def buffers(monkeypatch) -> dict:
    """Empty buffers, and a root logger without another test's buffer
    handler (put back afterwards)."""
    monkeypatch.setattr(events, "_RECENT_LOGS", {})
    root = logging.getLogger()
    kept = [h for h in root.handlers if isinstance(h, events.UserLogHandler)]
    for handler in kept:
        root.removeHandler(handler)
    yield events._RECENT_LOGS
    for handler in kept:
        root.addHandler(handler)


@pytest.fixture
def app_db(pg_schema_db, pg_logins, tmp_path, monkeypatch):
    """A fresh database as the app's DATABASE_URL, single-user; the data
    folder and user 1's settings in tmp_path. Yields the admin conninfo."""
    from psycopg.conninfo import make_conninfo

    url = make_conninfo(pg_schema_db, user="worktimer_app", password=pg_logins["worktimer_app"])
    monkeypatch.setenv("DATABASE_URL", url)
    monkeypatch.delenv("DATABASE_URL_READONLY", raising=False)
    monkeypatch.setenv("DB_NAME", str(tmp_path / "data" / "worktimer.db"))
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


def _data_layer(user_key: int, tmp_path):
    """The user's shared data layer, the one the API and their tabs use."""
    return wt_globals.QueryEngine(str(tmp_path / "data" / "worktimer.db"),
                                  logging.getLogger("worktimer.tests"), user_key=user_key).db


def _user_key(app_db, sub: str) -> int:
    with psycopg.connect(app_db) as admin:
        [(key,)] = admin.execute("select key_user from users where bk_user = %s",
                                 (sub,)).fetchall()
    return key


def _log(client, after=None, headers=None):
    params = {} if after is None else {"after": after}
    return client.get("/api/log", params=params, headers=headers or {})


def _mine(answer: dict, *sources: str) -> list[tuple[str, str, str]]:
    """The answer's (source, level, message) of the given sources: the data
    layer may log lines of its own meanwhile."""
    return [(line["source"], line["level"], line["message"]) for line in answer["lines"]
            if line["source"] in sources]


# ── The lines ───────────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_the_users_lines_oldest_first_with_seq_time_level_source_and_message(client, app_db):
    assert _log(client).status_code == 200  # the first request sets the user's loggers up
    before = datetime.now(timezone.utc)
    events.user_logger("AppCore", 1).info("Connecting the trackers")
    events.user_logger("DevOps", 1).warning("Jira answered 503")
    events.user_logger("Database", 1).error("Saving Acme failed")

    response = _log(client)

    assert response.status_code == 200
    answer = response.json()
    assert set(answer) == {"lines", "last", "boot"}
    assert _mine(answer, "AppCore", "DevOps", "Database")[-3:] == [
        ("AppCore", "INFO", "Connecting the trackers"),
        ("DevOps", "WARNING", "Jira answered 503"),
        ("Database", "ERROR", "Saving Acme failed")]
    seqs = [line["seq"] for line in answer["lines"]]
    assert seqs == sorted(seqs) and len(set(seqs)) == len(seqs)
    assert answer["last"] == seqs[-1]
    for line in answer["lines"]:
        assert set(line) == {"seq", "time", "level", "source", "message"}
        stamp = datetime.fromisoformat(line["time"])
        assert before - timedelta(minutes=1) <= stamp <= datetime.now(timezone.utc)


@pytest.mark.postgres
def test_the_data_layers_lines_are_kept_with_no_tab_open(client, app_db):
    """deps.py gives the API's data layer the user's Database logger, its
    buffer handler on: what it logs is in the answer."""
    _log(client)
    database = logging.getLogger("Database.user1")
    assert [h for h in database.handlers if isinstance(h, events.UserLogHandler)]

    database.info("Backup written")

    assert ("Database", "INFO", "Backup written") in _mine(_log(client).json(), "Database")


@pytest.mark.postgres
def test_after_answers_only_the_newer_lines_and_last_stays_the_newest(client, app_db):
    log = events.user_logger("AppCore", 1)
    log.info("one")
    first = _log(client).json()
    last = first["last"]
    assert last > 0

    log.info("two")
    log.info("three")
    answer = _log(client, after=last).json()

    assert all(line["seq"] > last for line in answer["lines"])
    assert _mine(answer, "AppCore") == [("AppCore", "INFO", "two"), ("AppCore", "INFO", "three")]
    assert answer["last"] == answer["lines"][-1]["seq"]
    # Nothing new: no lines, the same last.
    assert _log(client, after=answer["last"]).json() == {
        "lines": [], "last": answer["last"], "boot": routes_log.BOOT}


@pytest.mark.postgres
def test_after_above_last_is_a_restart_no_lines_and_the_servers_last(client, app_db):
    """A page that polled before the server restarted asks above the new
    server's last seq: it gets no lines, and a last below its after, so it
    starts again from 0."""
    _log(client)
    events.user_logger("AppCore", 1).info("after the restart")
    last = _log(client).json()["last"]

    answer = _log(client, after=last + 10_000).json()

    assert answer == {"lines": [], "last": last, "boot": routes_log.BOOT}
    assert _mine(_log(client, after=0).json(), "AppCore")[-1] == (
        "AppCore", "INFO", "after the restart")


@pytest.mark.postgres
def test_an_empty_buffer_answers_last_0(client, app_db, buffers):
    _log(client)
    buffers.clear()  # the server's buffer as after a restart, before anything logged

    assert _log(client, after=7).json() == {"lines": [], "last": 0, "boot": routes_log.BOOT}


# ── The boot id (ticket 21) ─────────────────────────────────────────────────


@pytest.mark.postgres
def test_every_answer_of_one_process_has_the_same_boot_a_non_empty_string(client, app_db):
    first = _log(client).json()
    events.user_logger("AppCore", 1).info("between the two")
    second = _log(client, after=first["last"]).json()

    assert isinstance(first["boot"], str) and first["boot"]
    assert second["boot"] == first["boot"] == routes_log.BOOT


@pytest.mark.postgres
def test_the_boot_is_the_processs_not_drawn_per_request(client, app_db, monkeypatch):
    """The answer carries the id the module drew when the process imported
    it: another process's (a restart's) is what the page sees then."""
    monkeypatch.setattr(routes_log, "BOOT", "after-a-restart")

    assert {_log(client).json()["boot"], _log(client, after=3).json()["boot"]} == {
        "after-a-restart"}


def test_each_process_draws_another_boot():
    """A restart is a new process: it imports routes_log afresh and draws
    another id."""
    def drawn() -> str:
        return subprocess.run(
            [sys.executable, "-c", "from src.api import routes_log; print(routes_log.BOOT)"],
            cwd=ROOT, capture_output=True, text=True, check=True, timeout=60).stdout.split()[-1]

    first, second = drawn(), drawn()

    assert first and second and first != second
    assert routes_log.BOOT not in (first, second)


@pytest.mark.postgres
@pytest.mark.parametrize("after", ["-1", "x", "1.5"])
def test_after_is_a_seq(client, app_db, after):
    assert _log(client, after=after).status_code == 422


@pytest.mark.postgres
def test_time_is_in_the_users_zone(client, app_db, tmp_path):
    _data_layer(1, tmp_path).set_user_timezone("Asia/Tokyo")
    events.user_logger("AppCore", 1).info("in Tokyo")

    [line] = [line for line in _log(client).json()["lines"] if line["message"] == "in Tokyo"]

    stamp = datetime.fromisoformat(line["time"])
    assert stamp.utcoffset() == timedelta(hours=9)
    stored = next(item for item in events.get_recent_logs(1) if item["message"] == "in Tokyo")
    assert stamp == stored["time"]


# ── Each user's own ─────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_another_users_lines_are_never_in_the_answer(client, app_db, hosted):
    ada, bob = {ACCESS_HEADER: token(sub=ADA)}, {ACCESS_HEADER: token(sub=BOB)}
    for headers in (ada, bob):  # signs both in
        assert _log(client, headers=headers).status_code == 200
    ada_key, bob_key = _user_key(app_db, ADA), _user_key(app_db, BOB)
    events.user_logger("AppCore", ada_key).info("Ada's line")
    events.user_logger("DevOps", bob_key).info("Bob's line")
    events.user_logger("Database", 1).info("The owner's line")

    ada_lines = [line["message"] for line in _log(client, headers=ada).json()["lines"]]
    bob_lines = [line["message"] for line in _log(client, headers=bob).json()["lines"]]

    assert "Ada's line" in ada_lines and "Bob's line" in bob_lines
    assert not {"Bob's line", "The owner's line"} & set(ada_lines)
    assert not {"Ada's line", "The owner's line"} & set(bob_lines)


def test_the_log_needs_a_sign_in(client, hosted):
    for response in (_log(client), _log(client, after=3)):
        assert (response.status_code, response.json()) == (401, {"detail": "Not signed in"})


def test_with_the_switch_off_there_is_no_log_route(monkeypatch):
    monkeypatch.delenv(api.SWITCH, raising=False)
    app = _App()
    main.install_routes(app)

    assert TestClient(app).get("/api/log").status_code == 404
