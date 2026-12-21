"""Stopping a timer through the stop dialog (spec next-ui-build-1, ticket 07):
POST /api/timers/stop (now, at the dialog's time on the user's clock or at the
device's time; with a comment; moved to another of the customer's projects),
POST /api/timers/discard (the dialog's Delete), GET /api/timers/projects (the
dialog's project select), and request ids that make a repeat count once.

Set up as tests/test_api_timers_start.py: the app as main.py puts it
together, users on throwaway databases of the dev Postgres, and the clock
frozen at Sunday 1 March 2026, 11:30 UTC (12:30 in Stockholm, already 00:30
on Monday 2 March in Auckland).
"""

import logging
from datetime import datetime, timedelta, timezone

import pandas as pd
import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, CONFIG, token, verifier
from src import api, auth, clock
from src import globals as wt_globals
from src.api import routes_timers
from src.api.requests import RequestIds
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.pg_database import MOVE_TO_OTHER_CUSTOMER, STOP_BEFORE_START, PgDatabase

INSTANT = datetime(2026, 3, 1, 11, 30, tzinfo=timezone.utc)  # a Sunday


class _App(FastAPI):
    """The app as NiceGUI gives it: FastAPI plus on_startup (the heartbeat's)."""

    def on_startup(self, handler):
        self.startup = handler


@pytest.fixture
def client(monkeypatch) -> TestClient:
    """The app as main.py sets it up, with the switch on, and no request ids
    kept from another test."""
    monkeypatch.setenv(api.SWITCH, "1")
    monkeypatch.setattr(routes_timers, "REQUESTS", RequestIds())
    app = _App()
    main.install_routes(app)
    return TestClient(app)


@pytest.fixture
def app_db(pg_schema_db, pg_logins, tmp_path, monkeypatch):
    """A fresh database as the app's DATABASE_URL, single-user; the data
    folder and user 1's settings in tmp_path."""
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


@pytest.fixture
def frozen(monkeypatch):
    """The clock stopped at INSTANT."""
    monkeypatch.setattr(clock, "now_in",
                        lambda tz: INSTANT.astimezone(tz).replace(tzinfo=None))


@pytest.fixture
def db(app_db, tmp_path):
    """User 1's shared data layer with Acme (Build, Support) and Globex (Ops)."""
    layer = wt_globals.QueryEngine(str(tmp_path / "data" / "worktimer.db"),
                                   logging.getLogger("worktimer.tests"), user_key=1).db
    layer.insert_customer("Acme", "2025-01-01", 1000)
    layer.insert_project("Acme", "Build")
    layer.insert_project("Acme", "Support")
    layer.insert_customer("Globex", "2025-01-01", 120, currency="EUR")
    layer.insert_project("Globex", "Ops")
    return layer


def _project(db, customer: str, project: str) -> int:
    df = db.get_data_input_list()
    row = df[(df.customer_name == customer) & (df.c_current == 1) & (df.project_name == project)]
    return int(row.iloc[0].project_id)


def _start_at(db, customer: str, project: str, local: str) -> int:
    """A timer started at `local` on the user's clock; its entry key."""
    df = db.get_data_input_list()
    row = df[(df.customer_name == customer) & (df.c_current == 1) & (df.project_name == project)]
    db.insert_timer_start_row(int(row.iloc[0].customer_id), int(row.iloc[0].project_id), local)
    return next(r.time_id for r in db.get_running_timer_rows() if r.project_name == project)


def _entry(db, key: int) -> dict:
    """The entry's project, whether it ended or is deleted, its hours (None
    while it runs) and its comment."""
    row = db.fetch_query(
        """
        select fk_project, ended_at is not null as ended, deleted_at is not null as deleted,
               duration_hours::float8 as hours, comment
        from time_entries where key_time_entry = %s
        """, (key,)).iloc[0]
    return {"project": int(row.fk_project), "ended": bool(row.ended),
            "deleted": bool(row.deleted), "hours": None if pd.isna(row.hours) else row.hours,
            "comment": row.comment}


def _hours(client, project: str) -> float:
    """The project's hours on the Time Tracker for the day."""
    view = client.get("/api/time", params={"span": "Day"}).json()
    return next(p["hours"] for c in view["customers"] for p in c["projects"]
                if p["name"] == project)


# ── POST /api/timers/stop ───────────────────────────────────────────────────


@pytest.mark.postgres
def test_a_stop_ends_the_timer_now_with_its_comment(client, db, frozen):
    key = _start_at(db, "Acme", "Build", "2026-03-01 09:00:00")
    build = _project(db, "Acme", "Build")

    response = client.post("/api/timers/stop",
                           json={"project_id": build, "comment": "Fixed the pipeline"})

    assert response.status_code == 200
    assert response.json() == {"id": key, "project_id": build,
                               "start_local": "2026-03-01 09:00:00",
                               "end_local": "2026-03-01 12:30:00", "hours": 3.5}
    entry = _entry(db, key)
    assert (entry["ended"], entry["deleted"], entry["comment"]) == (True, False,
                                                                    "Fixed the pipeline")
    assert client.get("/api/timers").json() == {"timers": []}
    assert _hours(client, "Build") == 3.5


@pytest.mark.postgres
@pytest.mark.parametrize("zone, start, end_time, end_local, hours", [
    ("Europe/Stockholm", "2026-03-01 09:00:00", "2026-03-01T11:15", "2026-03-01 11:15:00", 2.25),
    # Already Monday there: the dialog's time is the user's clock, not the server's.
    ("Pacific/Auckland", "2026-03-01 23:00:00", "2026-03-02T00:15", "2026-03-02 00:15:00", 1.25),
])
def test_a_stop_at_the_dialogs_time_on_the_users_clock(client, db, frozen, zone, start, end_time,
                                                       end_local, hours):
    db.set_user_timezone(zone)
    key = _start_at(db, "Acme", "Build", start)

    response = client.post("/api/timers/stop", json={
        "project_id": _project(db, "Acme", "Build"), "end_time": end_time})

    assert response.status_code == 200
    assert (response.json()["end_local"], response.json()["hours"]) == (end_local, hours)
    assert _entry(db, key)["hours"] == hours


@pytest.mark.postgres
def test_a_stop_time_in_the_future_is_allowed(client, db, frozen):
    """Spec B17: one can have it end an hour from now. Only device_time is
    held to 2 minutes ahead."""
    key = _start_at(db, "Acme", "Build", "2026-03-01 09:00:00")

    response = client.post("/api/timers/stop", json={
        "project_id": _project(db, "Acme", "Build"),
        "end_time": "2026-03-01T13:30"})  # it is 12:30 in Stockholm

    assert response.status_code == 200, response.text
    assert (response.json()["end_local"], response.json()["hours"]) == (
        "2026-03-01 13:30:00", 4.5)
    assert _entry(db, key)["ended"] is True and _entry(db, key)["hours"] == 4.5


@pytest.mark.postgres
def test_the_dialogs_time_wins_over_the_device_time(client, db, frozen):
    _start_at(db, "Acme", "Build", "2026-03-01 09:00:00")

    response = client.post("/api/timers/stop", json={
        "project_id": _project(db, "Acme", "Build"), "end_time": "2026-03-01T10:00",
        "device_time": "2026-03-01T11:00:00+01:00"})

    assert response.json()["end_local"] == "2026-03-01 10:00:00"


@pytest.mark.postgres
def test_a_stop_at_the_device_time(client, db, frozen):
    _start_at(db, "Acme", "Build", "2026-03-01 09:00:00")

    response = client.post("/api/timers/stop", json={
        "project_id": _project(db, "Acme", "Build"), "device_time": "2026-03-01T10:45:00Z"})

    assert response.status_code == 200
    assert response.json()["end_local"] == "2026-03-01 11:45:00"  # Stockholm


@pytest.mark.postgres
def test_a_device_time_ahead_of_the_server_is_refused(client, db, frozen):
    key = _start_at(db, "Acme", "Build", "2026-03-01 09:00:00")

    response = client.post("/api/timers/stop", json={
        "project_id": _project(db, "Acme", "Build"),
        "device_time": (INSTANT + timedelta(minutes=3)).isoformat()})

    assert (response.status_code, response.json()) == (
        422, {"detail": routes_timers.IN_THE_FUTURE})
    assert _entry(db, key)["ended"] is False


@pytest.mark.postgres
@pytest.mark.parametrize("stop", [{"end_time": "2026-03-01T08:59"},
                                  {"device_time": "2026-03-01T07:59:59Z"}])
def test_a_stop_before_the_timers_start_is_refused(client, db, frozen, stop):
    key = _start_at(db, "Acme", "Build", "2026-03-01 09:00:00")

    response = client.post("/api/timers/stop",
                           json={"project_id": _project(db, "Acme", "Build"), **stop})

    assert (response.status_code, response.json()) == (
        422, {"detail": "Stop time can't be before the timer's start"})
    assert response.json()["detail"] == STOP_BEFORE_START
    assert _entry(db, key)["ended"] is False
    assert [t["id"] for t in client.get("/api/timers").json()["timers"]] == [key]


@pytest.mark.postgres
@pytest.mark.parametrize("started, end_time, ended_utc, hours", [
    # Started 02:45 in the first pass (summer time, 00:45 UTC): 02:30 is the second pass.
    (datetime(2026, 10, 25, 0, 45, tzinfo=timezone.utc), "2026-10-25T02:30", "01:30", 0.75),
    # Started 02:45 in the second pass (winter time, 01:45 UTC): 02:50 is the second pass too.
    (datetime(2026, 10, 25, 1, 45, tzinfo=timezone.utc), "2026-10-25T02:50", "01:50", 0.0833),
], ids=["after a first-pass start", "after a second-pass start"])
def test_a_stop_time_in_the_repeated_autumn_hour_is_read_after_the_start(
        client, db, frozen, started, end_time, ended_utc, hours):
    """Decision 45: on 25 October 2026 Stockholm's 02:00–02:59 happens twice.
    A stop time there is the first pass unless that is before the timer's
    start; then the second."""
    build = _project(db, "Acme", "Build")
    key = db.start_timer(build, started).time_id

    response = client.post("/api/timers/stop", json={"project_id": build, "end_time": end_time})

    assert response.status_code == 200, response.text
    assert response.json()["end_local"] == f"{end_time.replace('T', ' ')}:00"
    assert response.json()["hours"] == pytest.approx(hours, abs=1e-4)
    assert _entry(db, key)["hours"] == pytest.approx(hours, abs=1e-4)
    ended = db.fetch_query("select ended_at from time_entries where key_time_entry = %s",
                           (key,)).iloc[0].ended_at
    assert ended.astimezone(timezone.utc).strftime("%H:%M") == ended_utc


@pytest.mark.postgres
def test_a_stop_before_the_start_in_both_passes_is_still_refused(client, db, frozen):
    """Started 03:10 (winter time): 02:30 is before it in either pass."""
    build = _project(db, "Acme", "Build")
    key = db.start_timer(build, datetime(2026, 10, 25, 2, 10, tzinfo=timezone.utc)).time_id

    response = client.post("/api/timers/stop",
                           json={"project_id": build, "end_time": "2026-10-25T02:30"})

    assert (response.status_code, response.json()) == (422, {"detail": STOP_BEFORE_START})
    assert _entry(db, key)["ended"] is False


@pytest.mark.postgres
def test_a_stop_at_the_timers_very_start_is_an_empty_entry(client, db, frozen):
    _start_at(db, "Acme", "Build", "2026-03-01 09:00:00")

    response = client.post("/api/timers/stop", json={
        "project_id": _project(db, "Acme", "Build"), "end_time": "2026-03-01T09:00:00"})

    assert (response.status_code, response.json()["hours"]) == (200, 0)


@pytest.mark.postgres
def test_a_stop_can_move_the_entry_to_another_of_the_customers_projects(client, db, frozen):
    key = _start_at(db, "Acme", "Build", "2026-03-01 11:00:00")
    build, support = _project(db, "Acme", "Build"), _project(db, "Acme", "Support")

    response = client.post("/api/timers/stop", json={
        "project_id": build, "new_project_id": support, "comment": "It was support"})

    assert response.status_code == 200
    assert response.json()["project_id"] == support
    assert (_entry(db, key)["project"], _entry(db, key)["comment"]) == (support,
                                                                          "It was support")
    assert (_hours(client, "Build"), _hours(client, "Support")) == (0, 1.5)


@pytest.mark.postgres
def test_a_move_to_its_own_project_is_no_move(client, db, frozen):
    key = _start_at(db, "Acme", "Build", "2026-03-01 11:00:00")
    build = _project(db, "Acme", "Build")

    response = client.post("/api/timers/stop", json={"project_id": build, "new_project_id": build})

    assert response.status_code == 200
    assert _entry(db, key)["project"] == build


@pytest.mark.postgres
def test_a_move_to_another_customers_project_or_none_is_refused(client, db, frozen):
    key = _start_at(db, "Acme", "Build", "2026-03-01 11:00:00")
    build = _project(db, "Acme", "Build")

    for target in (_project(db, "Globex", "Ops"), 999_999):
        response = client.post("/api/timers/stop",
                               json={"project_id": build, "new_project_id": target})
        assert (response.status_code, response.json()) == (
            422, {"detail": MOVE_TO_OTHER_CUSTOMER})
    assert _entry(db, key)["ended"] is False
    assert _entry(db, key)["project"] == build


@pytest.mark.postgres
def test_a_stop_for_a_work_item_stores_it_with_the_stop(client, db, frozen, monkeypatch):
    """One transaction (spec B15): stop_timer stores the work item, the
    route edits nothing afterwards, and the answer is a plain stop's."""
    key = _start_at(db, "Acme", "Build", "2026-03-01 09:00:00")
    build = _project(db, "Acme", "Build")

    def no_second_write(*args, **kwargs):
        raise AssertionError("a stop edits the entry afterwards")

    monkeypatch.setattr(PgDatabase, "update_time_entry", no_second_write)

    response = client.post("/api/timers/stop", json={"project_id": build, "comment": "Done",
                                                     "work_item_id": 4711})

    assert response.status_code == 200
    assert response.json() == {"id": key, "project_id": build,
                               "start_local": "2026-03-01 09:00:00",
                               "end_local": "2026-03-01 12:30:00", "hours": 3.5}
    assert db.fetch_query("select bk_work_item from time_entries where key_time_entry = %s",
                          (key,)).iloc[0].bk_work_item == 4711
    assert _entry(db, key)["ended"] is True


@pytest.mark.postgres
def test_a_stop_with_nothing_running_is_a_conflict(client, db, frozen):
    build = _project(db, "Acme", "Build")

    response = client.post("/api/timers/stop", json={"project_id": build})

    assert (response.status_code, response.json()) == (
        409, {"detail": "No timer is running on Build"})
    missing = client.post("/api/timers/stop", json={"project_id": 999_999})
    assert (missing.status_code, missing.json()) == (404, {"detail": "No such project"})


@pytest.mark.postgres
def test_a_repeat_with_the_same_request_id_stops_once(client, db, frozen):
    key = _start_at(db, "Acme", "Build", "2026-03-01 09:00:00")
    body = {"project_id": _project(db, "Acme", "Build"), "comment": "Once",
            "request_id": "9f1d2c3b-4a5e-4f60-8b7c-6d5e4f3a2b1c"}

    first = client.post("/api/timers/stop", json=body)
    _start_at(db, "Acme", "Build", "2026-03-01 12:00:00")  # a new timer since
    again = client.post("/api/timers/stop", json=body)

    assert (first.status_code, again.status_code) == (200, 200)
    assert again.json() == first.json() == {**first.json(), "id": key}
    assert len(client.get("/api/timers").json()["timers"]) == 1  # the new one runs on


@pytest.mark.postgres
def test_a_stop_of_another_users_timer_finds_no_project(client, db, hosted, frozen):
    key = _start_at(db, "Acme", "Build", "2026-03-01 09:00:00")
    ada = {ACCESS_HEADER: token(sub=ADA)}

    response = client.post("/api/timers/stop", headers=ada,
                           json={"project_id": _project(db, "Acme", "Build")})

    assert (response.status_code, response.json()) == (404, {"detail": "No such project"})
    assert _entry(db, key)["ended"] is False


@pytest.mark.postgres
def test_a_cross_site_stop_is_refused(client, db, frozen):
    key = _start_at(db, "Acme", "Build", "2026-03-01 09:00:00")

    for path in ("/api/timers/stop", "/api/timers/discard"):
        response = client.post(path, json={"project_id": _project(db, "Acme", "Build")},
                               headers={"Sec-Fetch-Site": "cross-site"})
        assert response.status_code == 403
    assert _entry(db, key) == {"project": _project(db, "Acme", "Build"), "ended": False,
                               "deleted": False, "hours": None, "comment": None}


def test_stopping_needs_a_sign_in(client, hosted):
    for response in (client.post("/api/timers/stop", json={"project_id": 1}),
                     client.post("/api/timers/discard", json={"project_id": 1}),
                     client.get("/api/timers/projects", params={"project_id": 1})):
        assert response.status_code == 401
        assert response.json() == {"detail": "Not signed in"}


# ── POST /api/timers/discard ────────────────────────────────────────────────


@pytest.mark.postgres
def test_a_discard_deletes_the_running_timer(client, db, frozen):
    key = _start_at(db, "Acme", "Build", "2026-03-01 09:00:00")
    build = _project(db, "Acme", "Build")

    response = client.post("/api/timers/discard", json={"project_id": build})

    assert (response.status_code, response.json()) == (200, {"id": key, "project_id": build})
    assert _entry(db, key)["deleted"] is True
    assert client.get("/api/timers").json() == {"timers": []}
    assert _hours(client, "Build") == 0


@pytest.mark.postgres
def test_a_discard_with_nothing_running_is_a_conflict(client, db, frozen):
    build = _project(db, "Acme", "Build")

    response = client.post("/api/timers/discard", json={"project_id": build})

    assert (response.status_code, response.json()) == (409, {"detail": routes_timers.NOT_RUNNING})


@pytest.mark.postgres
def test_a_repeated_discard_deletes_once(client, db, frozen):
    first_key = _start_at(db, "Acme", "Build", "2026-03-01 09:00:00")
    body = {"project_id": _project(db, "Acme", "Build"), "request_id": "discard-1"}

    first = client.post("/api/timers/discard", json=body)
    second_key = _start_at(db, "Acme", "Build", "2026-03-01 12:00:00")
    again = client.post("/api/timers/discard", json=body)

    assert again.json() == first.json() == {"id": first_key, "project_id": body["project_id"]}
    assert _entry(db, second_key)["deleted"] is False


# ── GET /api/timers/projects ────────────────────────────────────────────────


@pytest.mark.postgres
def test_the_projects_a_timer_can_move_to(client, db):
    db.insert_project("Acme", "Archive")
    db.disable_project(customer_name="Acme", project_name="Archive")
    db.disable_project(customer_name="Acme", project_name="Support")
    db.insert_project("Acme", "Design")
    build, support = _project(db, "Acme", "Build"), _project(db, "Acme", "Support")

    names = [p["name"] for p in client.get("/api/timers/projects",
                                          params={"project_id": build}).json()["projects"]]
    # A disabled project is listed for its own timer only.
    own = client.get("/api/timers/projects", params={"project_id": support}).json()["projects"]

    assert names == ["Build", "Design"]
    assert [p["name"] for p in own] == ["Build", "Design", "Support"]
    assert own[2]["id"] == support
    missing = client.get("/api/timers/projects", params={"project_id": 999_999})
    assert (missing.status_code, missing.json()) == (404, {"detail": "No such project"})


@pytest.mark.postgres
def test_the_projects_follow_the_users_order(client, db):
    acme = db.get_data_input_list()
    acme_id = int(acme[acme.customer_name == "Acme"].iloc[0].customer_id)
    build, support = _project(db, "Acme", "Build"), _project(db, "Acme", "Support")
    db.save_sort_order([(acme_id, "Acme")], {acme_id: [(support, "Support"), (build, "Build")]})

    projects = client.get("/api/timers/projects", params={"project_id": build}).json()["projects"]

    assert projects == [{"id": support, "name": "Support"}, {"id": build, "name": "Build"}]
