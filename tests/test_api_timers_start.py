"""Starting a timer and the running timers (spec next-ui-build-1, ticket 06):
POST /api/timers/start (now or at the device's time, starting only, request
ids that make a repeat count once, per user; and Start from past time's
start_time on the user's clock, spec next-ui-build-2 ticket 07) and GET
/api/timers (each running timer's state for the user's limit and zone, from
timers.check_running_timers).

The app is put together as main.py does it (main.install_routes) on a plain
FastAPI app; its users live on throwaway databases of the dev Postgres, hosted
ones carrying simulated Access tokens (tests/_access.py). Time is frozen by
patching clock.now_in, which clock.now_utc and the data layer's "now" read
through: Sunday 1 March 2026, 11:30 UTC (12:30 in Stockholm, already 00:30 on
Monday 2 March in Auckland). The request ids' store (src/api/requests.py) is
also tested on its own, with a clock of its own.
"""

import asyncio
import logging
import threading
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, BOB, CONFIG, token, verifier
from src import api, auth, clock
from src import globals as wt_globals
from src.api import routes_timers
from src.api.requests import KEEP_SECONDS, Answer, RequestIds
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app

INSTANT = datetime(2026, 3, 1, 11, 30, tzinfo=timezone.utc)  # a Sunday
STOCKHOLM = ZoneInfo("Europe/Stockholm")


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


@pytest.fixture
def frozen(monkeypatch):
    """The clock stopped at INSTANT."""
    monkeypatch.setattr(clock, "now_in",
                        lambda tz: INSTANT.astimezone(tz).replace(tzinfo=None))


def _data_layer(user_key: int, tmp_path):
    """The user's shared data layer, the one the API and their tabs use."""
    return wt_globals.QueryEngine(str(tmp_path / "data" / "worktimer.db"),
                                  logging.getLogger("worktimer.tests"), user_key=user_key).db


def _ids(db, customer: str, project: str) -> tuple[int, int]:
    df = db.get_data_input_list()
    row = df[(df.customer_name == customer) & (df.c_current == 1) & (df.project_name == project)]
    return int(row.iloc[0].customer_id), int(row.iloc[0].project_id)


def _seed(db) -> None:
    """Acme with Build and Support, Globex with Ops."""
    db.insert_customer("Acme", "2025-01-01", 1000)
    db.insert_project("Acme", "Build")
    db.insert_project("Acme", "Support")
    db.insert_customer("Globex", "2025-01-01", 120, currency="EUR")
    db.insert_project("Globex", "Ops")


def _entries(db, project_id: int) -> int:
    """How many entries the project has, running or not."""
    return len(db.fetch_query("select key_time_entry from time_entries where fk_project = %s "
                              "and deleted_at is null", (project_id,)))


def _epoch(local: str, zone=STOCKHOLM) -> float:
    return datetime.strptime(local, "%Y-%m-%d %H:%M:%S").replace(tzinfo=zone).timestamp()


# ── POST /api/timers/start ──────────────────────────────────────────────────


@pytest.mark.postgres
def test_a_start_runs_the_timer_from_now(client, app_db, tmp_path, frozen):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme, build = _ids(db, "Acme", "Build")

    response = client.post("/api/timers/start", json={"project_id": build})

    assert response.status_code == 201
    timer = response.json()
    assert timer == {
        "id": timer["id"], "customer_id": acme, "customer_name": "Acme",
        "project_id": build, "project_name": "Build",
        "start_epoch": INSTANT.timestamp(), "start_local": "2026-03-01 12:30:00",
        "long": False, "since_yesterday": False, "warnings": [],
    }
    assert [r.time_id for r in db.get_running_timer_rows()] == [timer["id"]]
    assert client.get("/api/timers").json() == {"timers": [timer]}
    running = client.get("/api/time", params={"span": "Day"}).json()
    assert {p["name"] for c in running["customers"] for p in c["projects"] if p["running"]} == {
        "Build"}


@pytest.mark.postgres
def test_a_repeat_with_the_same_request_id_starts_one_timer(client, app_db, tmp_path, frozen):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _, build = _ids(db, "Acme", "Build")
    body = {"project_id": build, "request_id": "3b1c0a4e-6f0d-4f63-9c1e-2f7d1b9a8e01"}

    first = client.post("/api/timers/start", json=body)
    again = client.post("/api/timers/start", json=body)

    assert (first.status_code, again.status_code) == (201, 201)
    assert again.json() == first.json()  # the first answer, not a 409
    assert _entries(db, build) == 1


@pytest.mark.postgres
def test_a_repeat_of_a_refused_start_gets_the_same_refusal(client, app_db, tmp_path, frozen):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _, build = _ids(db, "Acme", "Build")
    future = (INSTANT + timedelta(minutes=5)).isoformat()
    body = {"project_id": build, "device_time": future, "request_id": "late-1"}

    assert client.post("/api/timers/start", json=body).status_code == 422
    # The device time is no longer ahead three minutes later, but the id was answered.
    later = INSTANT + timedelta(minutes=10)
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(clock, "now_in", lambda tz: later.astimezone(tz).replace(tzinfo=None))
        assert client.post("/api/timers/start", json=body).status_code == 422
    assert _entries(db, build) == 0


@pytest.mark.postgres
def test_a_device_time_in_the_past_starts_the_timer_then(client, app_db, tmp_path, frozen):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _, build = _ids(db, "Acme", "Build")

    response = client.post("/api/timers/start", json={
        "project_id": build, "device_time": "2026-03-01T08:15:00Z"})

    assert response.status_code == 201
    timer = response.json()
    assert (timer["start_local"], timer["start_epoch"]) == (
        "2026-03-01 09:15:00", datetime(2026, 3, 1, 8, 15, tzinfo=timezone.utc).timestamp())
    dates = db.fetch_query("select fk_date from time_entries where fk_project = %s", (build,))
    assert list(dates["fk_date"]) == [20260301]  # the date it started on, the user's


@pytest.mark.postgres
def test_a_device_time_on_another_offset_is_the_same_instant(client, app_db, tmp_path, frozen):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _, build = _ids(db, "Acme", "Build")

    timer = client.post("/api/timers/start", json={
        "project_id": build, "device_time": "2026-03-01T03:15:00-05:00"}).json()

    assert timer["start_local"] == "2026-03-01 09:15:00"  # 08:15 UTC


@pytest.mark.postgres
@pytest.mark.parametrize("ahead, status", [(timedelta(minutes=2, seconds=1), 422),
                                            (timedelta(hours=3), 422),
                                            (timedelta(minutes=1, seconds=50), 201)])
def test_a_device_time_ahead_of_the_server(client, app_db, tmp_path, frozen, ahead, status):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _, build = _ids(db, "Acme", "Build")

    response = client.post("/api/timers/start", json={
        "project_id": build, "device_time": (INSTANT + ahead).isoformat()})

    assert response.status_code == status
    if status == 422:
        assert response.json() == {"detail": routes_timers.IN_THE_FUTURE}
        assert _entries(db, build) == 0
    else:
        assert response.json()["start_epoch"] == (INSTANT + ahead).timestamp()


@pytest.mark.postgres
def test_a_device_time_without_an_offset_is_refused(client, app_db, tmp_path, frozen):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _, build = _ids(db, "Acme", "Build")

    response = client.post("/api/timers/start", json={
        "project_id": build, "device_time": "2026-03-01T08:15:00"})

    assert response.status_code == 422
    assert isinstance(response.json()["detail"], list)  # FastAPI's validation errors
    assert _entries(db, build) == 0


# ── Start from past time: start_time (spec next-ui-build-2, ticket 07) ──────


@pytest.mark.postgres
def test_a_start_from_past_time_runs_the_timer_from_then(client, app_db, tmp_path, frozen):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _, build = _ids(db, "Acme", "Build")

    response = client.post("/api/timers/start", json={
        "project_id": build, "start_time": "2026-03-01T09:15", "request_id": "past-1"})

    assert response.status_code == 201, response.text
    timer = response.json()
    # 09:15 on the user's clock (Stockholm), 3 h 15 min before now.
    assert (timer["start_local"], timer["start_epoch"]) == (
        "2026-03-01 09:15:00", _epoch("2026-03-01 09:15:00"))
    assert client.get("/api/timers").json() == {"timers": [timer]}
    dates = db.fetch_query("select fk_date from time_entries where fk_project = %s", (build,))
    assert list(dates["fk_date"]) == [20260301]


@pytest.mark.postgres
def test_a_start_from_past_time_is_on_the_users_clock(client, app_db, tmp_path, frozen):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _, build = _ids(db, "Acme", "Build")
    db.set_user_timezone("Pacific/Auckland")  # 00:30 on Monday 2 March there

    timer = client.post("/api/timers/start", json={
        "project_id": build, "start_time": "2026-03-01T23:45:00"}).json()

    auckland = ZoneInfo("Pacific/Auckland")
    assert (timer["start_local"], timer["start_epoch"]) == (
        "2026-03-01 23:45:00", _epoch("2026-03-01 23:45:00", auckland))
    assert timer["since_yesterday"] is True  # yesterday on that clock
    dates = db.fetch_query("select fk_date from time_entries where fk_project = %s", (build,))
    assert list(dates["fk_date"]) == [20260301]  # the date it started on, the user's


@pytest.mark.postgres
@pytest.mark.parametrize("ahead, status", [(timedelta(minutes=2, seconds=1), 422),
                                            (timedelta(hours=3), 422),
                                            (timedelta(minutes=1, seconds=50), 201)])
def test_a_start_time_ahead_of_now(client, app_db, tmp_path, frozen, ahead, status):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _, build = _ids(db, "Acme", "Build")
    local = (INSTANT + ahead).astimezone(STOCKHOLM).replace(tzinfo=None)

    response = client.post("/api/timers/start", json={
        "project_id": build, "start_time": local.isoformat()})

    assert response.status_code == status
    if status == 422:
        assert response.json() == {"detail": routes_timers.START_IN_THE_FUTURE}
        assert _entries(db, build) == 0
    else:
        assert response.json()["start_epoch"] == (INSTANT + ahead).timestamp()


@pytest.mark.postgres
@pytest.mark.parametrize("now, started, ago", [
    # Now 02:40 in the second pass (01:40 UTC): 02:30's second pass, 10 minutes ago.
    (datetime(2026, 10, 25, 1, 40, tzinfo=timezone.utc),
     datetime(2026, 10, 25, 1, 30, tzinfo=timezone.utc), timedelta(minutes=10)),
    # Now 02:29 in the second pass: its second pass, 1 minute ahead (within the limit).
    (datetime(2026, 10, 25, 1, 29, tzinfo=timezone.utc),
     datetime(2026, 10, 25, 1, 30, tzinfo=timezone.utc), timedelta(minutes=-1)),
    # Now 02:50 in the first pass (00:50 UTC): the second pass would be ahead.
    (datetime(2026, 10, 25, 0, 50, tzinfo=timezone.utc),
     datetime(2026, 10, 25, 0, 30, tzinfo=timezone.utc), timedelta(minutes=20)),
], ids=["second pass, in the past", "second pass, a minute ahead", "first pass"])
def test_a_start_time_in_the_repeated_autumn_hour_is_the_later_pass_up_to_now(
        client, app_db, tmp_path, monkeypatch, now, started, ago):
    """Sunday 25 October 2026 in Stockholm: 02:00–02:59 happens twice, first
    in summer time (00:00–00:59 UTC), then in winter time (01:00–01:59 UTC).
    A start of 02:30 is the later of its two times up to 2 minutes ahead of
    now (decision 47)."""
    monkeypatch.setattr(clock, "now_in", lambda tz: now.astimezone(tz).replace(tzinfo=None))
    db = _data_layer(1, tmp_path)
    _seed(db)
    _, build = _ids(db, "Acme", "Build")

    response = client.post("/api/timers/start", json={
        "project_id": build, "start_time": "2026-10-25T02:30"})

    assert response.status_code == 201, response.text
    timer = response.json()
    assert (timer["start_local"], timer["start_epoch"]) == ("2026-10-25 02:30:00",
                                                            started.timestamp())
    assert now - datetime.fromtimestamp(timer["start_epoch"], timezone.utc) == ago
    stored = db.fetch_query("select started_at, fk_date from time_entries "
                            "where fk_project = %s", (build,)).iloc[0]
    assert (stored.started_at, stored.fk_date) == (started, 20261025)


@pytest.mark.postgres
def test_a_start_time_ahead_in_both_passes_of_the_autumn_hour_is_refused(client, app_db,
                                                                         tmp_path, monkeypatch):
    """Now 01:50 before the change (23:50 UTC): 02:30 is 40 minutes ahead
    even in its first pass."""
    now = datetime(2026, 10, 24, 23, 50, tzinfo=timezone.utc)
    monkeypatch.setattr(clock, "now_in", lambda tz: now.astimezone(tz).replace(tzinfo=None))
    db = _data_layer(1, tmp_path)
    _seed(db)
    _, build = _ids(db, "Acme", "Build")

    response = client.post("/api/timers/start", json={
        "project_id": build, "start_time": "2026-10-25T02:30"})

    assert (response.status_code, response.json()) == (
        422, {"detail": routes_timers.START_IN_THE_FUTURE})
    assert _entries(db, build) == 0


@pytest.mark.postgres
def test_a_start_from_past_time_while_the_timer_runs_is_a_conflict(client, app_db, tmp_path,
                                                                  frozen):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _, build = _ids(db, "Acme", "Build")
    first = client.post("/api/timers/start", json={"project_id": build}).json()

    response = client.post("/api/timers/start", json={
        "project_id": build, "start_time": "2026-03-01T09:15"})

    assert (response.status_code, response.json()) == (
        409, {"detail": "A timer is already running on Build"})
    running = db.get_running_timer_rows()
    assert [(r.time_id, r.start_time) for r in running] == [
        (first["id"], "2026-03-01 12:30:00")]  # the running one, as it was


@pytest.mark.postgres
def test_the_start_time_wins_over_the_device_time(client, app_db, tmp_path, frozen):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _, build = _ids(db, "Acme", "Build")

    response = client.post("/api/timers/start", json={
        "project_id": build, "start_time": "2026-03-01T10:00",
        "device_time": "2026-03-01T08:15:00Z"})

    assert response.status_code == 201
    assert response.json()["start_local"] == "2026-03-01 10:00:00"


@pytest.mark.postgres
def test_a_device_time_ahead_is_refused_with_a_start_time_too(client, app_db, tmp_path, frozen):
    """As for a stop: start_time picks the time, device_time is still held
    to 2 minutes ahead."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    _, build = _ids(db, "Acme", "Build")

    response = client.post("/api/timers/start", json={
        "project_id": build, "start_time": "2026-03-01T10:00",
        "device_time": (INSTANT + timedelta(minutes=5)).isoformat()})

    assert (response.status_code, response.json()) == (
        422, {"detail": routes_timers.IN_THE_FUTURE})
    assert _entries(db, build) == 0


@pytest.mark.postgres
def test_a_start_time_with_an_offset_is_refused(client, app_db, tmp_path, frozen):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _, build = _ids(db, "Acme", "Build")

    response = client.post("/api/timers/start", json={
        "project_id": build, "start_time": "2026-03-01T09:15:00+01:00"})

    assert response.status_code == 422
    assert isinstance(response.json()["detail"], list)  # FastAPI's validation errors
    assert _entries(db, build) == 0


@pytest.mark.postgres
def test_a_repeated_start_from_past_time_starts_once(client, app_db, tmp_path, frozen):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _, build = _ids(db, "Acme", "Build")
    body = {"project_id": build, "start_time": "2026-03-01T09:15", "request_id": "past-2"}

    first = client.post("/api/timers/start", json=body)
    again = client.post("/api/timers/start", json=body)

    assert (first.status_code, again.status_code) == (201, 201)
    assert again.json() == first.json()  # the first answer, not a 409
    assert _entries(db, build) == 1


@pytest.mark.postgres
def test_a_start_from_past_time_on_another_users_project_finds_no_project(client, app_db,
                                                                          hosted, tmp_path,
                                                                          frozen):
    _seed(_data_layer(1, tmp_path))
    _, build = _ids(_data_layer(1, tmp_path), "Acme", "Build")
    ada = {ACCESS_HEADER: token(sub=ADA)}

    response = client.post("/api/timers/start", headers=ada, json={
        "project_id": build, "start_time": "2026-03-01T09:15"})

    assert (response.status_code, response.json()) == (404, {"detail": "No such project"})
    assert _data_layer(1, tmp_path).get_running_timer_rows() == []


@pytest.mark.postgres
def test_a_cross_site_start_from_past_time_is_refused(client, app_db, tmp_path, frozen):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _, build = _ids(db, "Acme", "Build")

    response = client.post("/api/timers/start",
                           json={"project_id": build, "start_time": "2026-03-01T09:15"},
                           headers={"Sec-Fetch-Site": "cross-site"})

    assert response.status_code == 403
    assert _entries(db, build) == 0


@pytest.mark.postgres
def test_a_second_start_on_a_running_project_is_a_conflict(client, app_db, tmp_path, frozen):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _, build = _ids(db, "Acme", "Build")
    first = client.post("/api/timers/start", json={"project_id": build, "request_id": "a"})

    second = client.post("/api/timers/start", json={"project_id": build, "request_id": "b"})

    assert first.status_code == 201
    assert second.status_code == 409
    assert second.json() == {"detail": "A timer is already running on Build"}
    assert [r.time_id for r in db.get_running_timer_rows()] == [first.json()["id"]]  # not stopped


@pytest.mark.postgres
def test_a_start_refuses_a_disabled_project_and_one_it_cannot_find(client, app_db, tmp_path,
                                                                 frozen):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _, support = _ids(db, "Acme", "Support")
    _, ops = _ids(db, "Globex", "Ops")
    db.disable_project(customer_name="Acme", project_name="Support")
    db.disable_customer("Globex")

    for project in (support, ops):
        response = client.post("/api/timers/start", json={"project_id": project})
        assert response.status_code == 409
        assert response.json()["detail"].endswith("is disabled")
    missing = client.post("/api/timers/start", json={"project_id": 999_999})
    assert (missing.status_code, missing.json()) == (404, {"detail": "No such project"})
    assert db.get_running_timer_rows() == []


@pytest.mark.postgres
def test_another_users_request_id_is_another_request(client, app_db, hosted, tmp_path, frozen):
    ada = {ACCESS_HEADER: token(sub=ADA)}
    bob = {ACCESS_HEADER: token(sub=BOB, email="bob@example.com")}
    ada_key = client.get("/api/me", headers=ada).json()["user_key"]
    bob_key = client.get("/api/me", headers=bob).json()["user_key"]
    hers, his = _data_layer(ada_key, tmp_path), _data_layer(bob_key, tmp_path)
    hers.insert_customer("Acme", "2026-01-01", 500)
    hers.insert_project("Acme", "Design")
    his.insert_customer("Initech", "2026-01-01", 700)
    his.insert_project("Initech", "Reports")
    same = "0b8e5c1a-7d2f-4e3a-9b6c-1d0e2f3a4b5c"

    first = client.post("/api/timers/start", headers=ada,
                        json={"project_id": _ids(hers, "Acme", "Design")[1], "request_id": same})
    second = client.post("/api/timers/start", headers=bob,
                         json={"project_id": _ids(his, "Initech", "Reports")[1],
                               "request_id": same})

    assert (first.status_code, second.status_code) == (201, 201)
    assert first.json()["project_name"] == "Design"
    assert second.json()["project_name"] == "Reports"  # not Ada's answer
    assert [t["project_name"] for t in client.get("/api/timers", headers=ada).json()["timers"]] \
        == ["Design"]
    assert [t["project_name"] for t in client.get("/api/timers", headers=bob).json()["timers"]] \
        == ["Reports"]


@pytest.mark.postgres
def test_a_start_on_another_users_project_finds_no_project(client, app_db, hosted, tmp_path,
                                                           frozen):
    _seed(_data_layer(1, tmp_path))
    _, build = _ids(_data_layer(1, tmp_path), "Acme", "Build")
    ada = {ACCESS_HEADER: token(sub=ADA)}

    response = client.post("/api/timers/start", headers=ada, json={"project_id": build})

    assert (response.status_code, response.json()) == (404, {"detail": "No such project"})
    assert _data_layer(1, tmp_path).get_running_timer_rows() == []


@pytest.mark.postgres
def test_a_cross_site_start_is_refused(client, app_db, tmp_path, frozen):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _, build = _ids(db, "Acme", "Build")

    response = client.post("/api/timers/start", json={"project_id": build},
                           headers={"Sec-Fetch-Site": "cross-site"})

    assert response.status_code == 403
    assert _entries(db, build) == 0


def test_the_timers_need_a_sign_in(client, hosted):
    for response in (client.get("/api/timers"),
                     client.post("/api/timers/start", json={"project_id": 1})):
        assert response.status_code == 401
        assert response.json() == {"detail": "Not signed in"}


# ── GET /api/timers: each timer's state ─────────────────────────────────────


def _start_at(db, customer: str, project: str, local: str) -> int:
    """A timer started at `local` on the user's clock; its entry key."""
    db.insert_timer_start_row(*_ids(db, customer, project), local)
    return next(r.time_id for r in db.get_running_timer_rows() if r.project_name == project)


@pytest.mark.postgres
def test_the_state_of_a_long_and_a_yesterday_timer_in_the_users_zone(client, app_db, tmp_path,
                                                                    frozen):
    db = _data_layer(1, tmp_path)
    _seed(db)
    db.set_user_timezone("Pacific/Auckland")  # 00:30 on Monday 2 March there
    ops = _start_at(db, "Globex", "Ops", "2026-03-02 00:10:00")        # 20 min, today
    build = _start_at(db, "Acme", "Build", "2026-03-01 23:45:00")      # 45 min, yesterday
    support = _start_at(db, "Acme", "Support", "2026-03-01 14:00:00")  # 10.5 h, yesterday

    timers = {t["project_name"]: t for t in client.get("/api/timers").json()["timers"]}

    assert [t for t in timers] == ["Build", "Support", "Ops"]  # by customer, then project
    assert (timers["Ops"]["long"], timers["Ops"]["since_yesterday"], timers["Ops"]["warnings"]) \
        == (False, False, [])
    assert timers["Ops"]["start_local"] == "2026-03-02 00:10:00"
    assert timers["Build"]["start_epoch"] == _epoch("2026-03-01 23:45:00",
                                                    ZoneInfo("Pacific/Auckland"))
    assert (timers["Build"]["long"], timers["Build"]["since_yesterday"]) == (False, True)
    assert timers["Build"]["warnings"] == [{
        "id": f"yesterday:{build}",
        "message": "Timer Acme / Build has been running since yesterday 23:45 — "
                   "did you forget to stop it?"}]
    assert (timers["Support"]["long"], timers["Support"]["since_yesterday"]) == (True, True)
    assert timers["Support"]["warnings"] == [
        {"id": f"long:{support}",
         "message": "Timer Acme / Support has run for more than 9 h (since 2026-03-01 14:00) — "
                    "stop it if you're done."},
        {"id": f"yesterday:{support}",
         "message": "Timer Acme / Support has been running since yesterday 14:00 — "
                    "did you forget to stop it?"}]
    assert ops != build

    db.set_user_timezone("Europe/Stockholm")  # 12:30 on Sunday 1 March: all started today

    timers = {t["project_name"]: t for t in client.get("/api/timers").json()["timers"]}
    assert {name: (t["long"], t["since_yesterday"]) for name, t in timers.items()} == {
        "Ops": (False, False), "Build": (False, False), "Support": (True, False)}
    assert timers["Support"]["start_local"] == "2026-03-01 02:00:00"
    assert timers["Support"]["warnings"] == [{
        "id": f"long:{support}",
        "message": "Timer Acme / Support has run for more than 9 h (since 02:00) — "
                   "stop it if you're done."}]


@pytest.mark.postgres
def test_the_users_limit_decides_what_is_long(client, app_db, tmp_path, frozen):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _start_at(db, "Acme", "Build", "2026-03-01 08:00:00")  # 4.5 h
    settings = tmp_path / "settings"  # user 1's, read at the first request
    settings.mkdir(parents=True, exist_ok=True)
    (settings / "time_settings.yml").write_text("long_timer_hours: 4\n", encoding="utf-8")

    timer = client.get("/api/timers").json()["timers"][0]

    assert client.get("/api/me").json()["long_timer_hours"] == 4
    assert timer["long"] is True
    assert "more than 4 h" in timer["warnings"][0]["message"]


@pytest.mark.postgres
def test_no_running_timers(client, app_db):
    assert client.get("/api/timers").json() == {"timers": []}


# ── The request ids' store ──────────────────────────────────────────────────


class _Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


def _runner(answer: Answer = Answer(201, {"id": 1})):
    """A request's work that counts its runs."""
    runs = []

    async def run() -> Answer:
        runs.append(1)
        return answer

    return run, runs


def test_an_id_runs_once_and_a_repeat_gets_its_answer():
    store = RequestIds()
    run, runs = _runner()

    first = asyncio.run(store.answer(1, "abc", run))
    again = asyncio.run(store.answer(1, "abc", _runner(Answer(409, {"detail": "no"}))[0]))

    assert first == again == Answer(201, {"id": 1})
    assert len(runs) == 1


def test_without_an_id_every_request_runs():
    store = RequestIds()
    run, runs = _runner()

    for _ in range(3):
        asyncio.run(store.answer(1, None, run))

    assert len(runs) == 3
    assert store.count() == 0


def test_the_same_id_of_another_user_runs_again():
    store = RequestIds()
    run, runs = _runner()

    asyncio.run(store.answer(1, "abc", run))
    asyncio.run(store.answer(2, "abc", run))

    assert len(runs) == 2
    assert (store.count(1), store.count(2)) == (1, 1)


def test_an_id_is_kept_for_24_hours_and_dropped_after_on_a_write():
    now = _Clock()
    store = RequestIds(clock=now)
    run, runs = _runner()
    asyncio.run(store.answer(1, "old", run))
    asyncio.run(store.answer(2, "other", run))

    now.now += KEEP_SECONDS - 1
    asyncio.run(store.answer(1, "old", run))
    assert len(runs) == 2  # still the first answer

    now.now += 1
    assert store.count() == 2  # nothing dropped until a write
    asyncio.run(store.answer(1, "new", run))
    assert (store.count(1), store.count(2)) == (1, 0)  # both users' old ids gone

    asyncio.run(store.answer(1, "old", run))
    assert len(runs) == 4  # a new request after 24 hours


def test_each_user_keeps_at_most_the_newest_ids():
    store = RequestIds(max_per_user=3)
    run, runs = _runner()

    for request_id in "abcd":
        asyncio.run(store.answer(1, request_id, run))
    asyncio.run(store.answer(1, "a", run))  # dropped: runs again

    assert store.count(1) == 3
    assert len(runs) == 5


def test_a_repeat_while_the_first_runs_waits_for_its_answer():
    store = RequestIds()
    runs = []

    async def slow() -> Answer:
        runs.append(1)
        await asyncio.sleep(0.05)
        return Answer(201, {"id": len(runs)})

    async def both():
        return await asyncio.gather(store.answer(1, "abc", slow), store.answer(1, "abc", slow))

    first, again = asyncio.run(both())

    assert first == again == Answer(201, {"id": 1})
    assert len(runs) == 1


def test_a_request_that_failed_is_not_answered_so_its_repeat_runs():
    store = RequestIds()
    runs = []

    async def failing() -> Answer:
        runs.append(1)
        raise RuntimeError("the database went away")

    with pytest.raises(RuntimeError):
        asyncio.run(store.answer(1, "abc", failing))
    run, _ = _runner()
    assert asyncio.run(store.answer(1, "abc", run)) == Answer(201, {"id": 1})


def test_ids_written_from_many_threads_are_all_kept():
    store = RequestIds()
    run, runs = _runner()

    def write(thread: int):
        for n in range(50):
            asyncio.run(store.answer(thread % 3, f"{thread}-{n}", run))

    threads = [threading.Thread(target=write, args=(t,)) for t in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert store.count() == 8 * 50
    assert len(runs) == 8 * 50
