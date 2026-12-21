"""Add time entry through the API (spec next-ui-build-2, ticket 06; decision
34): POST /api/entries adds a finished entry from a start to an end on the
user's clock (C4), with a comment, for a work item, and with "Store to
tracker" posts the comment to it; an end before the start is a 422, a
disabled or another user's project a 404, and a repeated request id adds
once (C2).

Manage entries (ticket 08): GET /api/projects/{id}/entries lists a project's
finished entries in a range, newest first; PUT /api/entries/{id} changes one's
start, end and comment, re-priced; POST /api/entries/{id}/delete deletes one.
A running timer's entry is refused (409), an end before the start is a 422,
another user's entry or project a 404, and request ids count once.

With the Demo tracker (WORKTIMER_DEMO=1, spec B8): user 1's Shop is on a Demo
tracker (Checkout: story 103); Acme (Build, Support, and the disabled Old) has
no tracker, and Gone (Site) is a disabled customer. The app as main.py puts it
together, on a throwaway database of the dev Postgres, run inside one
TestClient session so the tracker engine the API starts keeps connecting and
syncing in the background between requests, as it does in the app; hosted
users carry simulated Access tokens (tests/_access.py).
"""

import asyncio
import contextlib
import logging
import time

import pandas as pd
import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, BOB, CONFIG, token, verifier
from src import api, auth
from src import globals as wt_globals
from src.api import routes_entries
from src.api.requests import RequestIds
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.pg_database import END_BEFORE_START, ENTRY_TIMER_RUNS
from src.trackers.demo import WEBSHOP

SYNC_SECONDS = 15
DEMO_ORG = "https://demo.invalid"


class _App(FastAPI):
    """The app as NiceGUI gives it: FastAPI plus on_startup (the heartbeat's)."""

    def on_startup(self, handler):
        self.startup = handler


async def _settle(task: asyncio.Task):
    """A background start ended: waited for briefly, else cancelled."""
    with contextlib.suppress(BaseException):
        await asyncio.wait_for(task, timeout=SYNC_SECONDS)


@pytest.fixture
def client(monkeypatch):
    """The app with the switch and the Demo tracker on; no tracker engine,
    background start or request id left from another test. One TestClient
    session: the engine's start and first sync run on in its event loop."""
    monkeypatch.setenv(api.SWITCH, "1")
    monkeypatch.setenv("WORKTIMER_DEMO", "1")
    monkeypatch.setattr(routes_entries, "REQUESTS", RequestIds())
    monkeypatch.setattr(core_app, "_tracker_engines", {})
    monkeypatch.setattr(core_app, "_tracker_init_locks", {})
    monkeypatch.setattr(core_app, "_tracker_resets", {})
    monkeypatch.setattr(core_app, "_tracker_not_connected", {})
    monkeypatch.setattr(core_app, "_tracker_background_starts", {})
    monkeypatch.setattr(core_app, "_app_cores", {})
    app = _App()
    main.install_routes(app)
    with TestClient(app) as test_client:
        yield test_client
        for task in list(core_app._tracker_background_starts.values()):
            test_client.portal.call(_settle, task)
        for engine in list(core_app._tracker_engines.values()):
            test_client.portal.call(engine.stop_scheduled_updates)


@pytest.fixture
def app_db(pg_schema_db, pg_logins, tmp_path, monkeypatch):
    """A fresh database as the app's DATABASE_URL, single-user; the data
    folder (and its token key) and user 1's settings in tmp_path."""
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
    return wt_globals.QueryEngine(str(tmp_path / "data" / "worktimer.db"),
                                  logging.getLogger("worktimer.tests"), user_key=user_key).db


@pytest.fixture
def db(app_db, tmp_path):
    """User 1's shared data layer: Shop (Checkout: story 103) on the Demo
    board; Acme at 1 000 SEK/h (Build, Support, Old disabled) without a
    tracker; Gone (Site), a disabled customer."""
    (tmp_path / "data").mkdir()  # the token key goes there
    layer = _data_layer(1, tmp_path)
    layer.insert_tracker("Demo board", "demo", org_url=DEMO_ORG, pat_token="no token needed")
    layer.insert_customer("Shop", "2025-01-01", 1000, tracker_name="Demo board",
                          tracker_project=WEBSHOP)
    layer.insert_project("Shop", "Checkout", git_id=103)
    layer.insert_customer("Acme", "2025-01-01", 1000)
    for project in ("Build", "Support", "Old"):
        layer.insert_project("Acme", project)
    layer.disable_project("Acme", "Old")
    layer.insert_customer("Gone", "2025-01-01", 800)
    layer.insert_project("Gone", "Site")
    layer.disable_customer("Gone")
    return layer


def _project(db, customer: str, project: str) -> int:
    df = db.get_data_input_list()
    row = df[(df.customer_name == customer) & (df.project_name == project)]
    return int(row.iloc[0].project_id)


def _entries(db, project_id: int) -> list[dict]:
    """The project's entries, oldest first: the day each belongs to, its
    start and end in UTC, hours, cost, comment and work item."""
    df = db.fetch_query(
        """
        select fk_date, to_char(started_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as started,
               to_char(ended_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as ended,
               duration_hours::float8 as hours, cost::float8 as cost, comment, bk_work_item
        from time_entries where fk_project = %s and deleted_at is null
        order by key_time_entry
        """, (project_id,))
    return [{"date": int(r.fk_date), "started": r.started, "ended": r.ended, "hours": r.hours,
             "cost": r.cost, "comment": r.comment,
             "work_item": None if pd.isna(r.bk_work_item) else int(r.bk_work_item)}
            for r in df.itertuples()]


def _hours(client, day: str, customer: str, project: str, **headers) -> float:
    """The project's hours on the Time Tracker for the day."""
    view = client.get("/api/time", params={"start": day, "end": day}, headers=headers).json()
    return next(p["hours"] for c in view["customers"] if c["name"] == customer
                for p in c["projects"] if p["name"] == project)


def _add(client, project_id: int, start: str, end: str, **fields):
    return client.post("/api/entries",
                       json={"project_id": project_id, "start": start, "end": end, **fields})


def _added(client, project_id: int, start: str, end: str, **fields) -> int:
    """An entry added through the API: its key."""
    response = _add(client, project_id, start, end, **fields)
    assert response.status_code == 201, response.text
    return response.json()["id"]


def _listed(client, project_id: int, start: str, end: str, **headers):
    return client.get(f"/api/projects/{project_id}/entries",
                      params={"start": start, "end": end}, headers=headers)


def _edit(client, entry_id: int, start: str, end: str, comment=None, **fields):
    return client.put(f"/api/entries/{entry_id}",
                      json={"start": start, "end": end, "comment": comment, **fields})


def _delete(client, entry_id: int, headers=None, **fields):
    return client.post(f"/api/entries/{entry_id}/delete", json=fields, headers=headers or {})


def _until(condition, seconds=SYNC_SECONDS):
    deadline = time.monotonic() + seconds
    while not condition():
        assert time.monotonic() < deadline, "timed out waiting"
        time.sleep(0.05)


def _synced(client, db, customer: str, project: str) -> dict:
    """The tracker options once the user's tracker has connected and their
    first sync with it has ended, loaded again while they say syncing, as
    the form does."""
    deadline = time.monotonic() + SYNC_SECONDS
    while True:
        response = client.get("/api/tracker/options",
                              params={"project_id": _project(db, customer, project)})
        assert response.status_code == 200, response.text
        options = response.json()
        if not options["syncing"] or time.monotonic() > deadline:
            return options
        time.sleep(0.05)


def _comments(item: int) -> list:
    """The comments on Shop's Demo item, newest first."""
    manager = core_app.get_tracker_engine(1).manager
    ok, comments = manager.get_comments("Shop", item)
    assert ok
    return [c["text"] for c in comments]


# ── POST /api/entries ───────────────────────────────────────────────────────


@pytest.mark.postgres
def test_an_entry_is_added_from_its_start_to_its_end(client, db):
    build = _project(db, "Acme", "Build")

    response = _add(client, build, "2026-03-02T09:00", "2026-03-02T10:30",
                    comment="Planned the release")

    assert response.status_code == 201, response.text
    entry = response.json()
    assert entry == {"id": entry["id"], "project_id": build,
                     "start_local": "2026-03-02 09:00:00", "end_local": "2026-03-02 10:30:00",
                     "hours": 1.5, "comment": "Planned the release", "work_item_id": None,
                     "tracker": None}
    # Stockholm is UTC+1 in March; Acme's 1 000 SEK/h for 1.5 h.
    assert _entries(db, build) == [{"date": 20260302, "started": "2026-03-02 08:00",
                                    "ended": "2026-03-02 09:30", "hours": 1.5, "cost": 1500.0,
                                    "comment": "Planned the release", "work_item": None}]
    assert _hours(client, "2026-03-02", "Acme", "Build") == 1.5
    assert client.get("/api/timers").json() == {"timers": []}  # finished: no timer runs


@pytest.mark.postgres
def test_an_entry_across_midnight_belongs_to_its_starts_day(client, db):
    build = _project(db, "Acme", "Build")

    response = _add(client, build, "2026-03-01T22:30", "2026-03-02T00:45")

    assert response.status_code == 201, response.text
    assert (response.json()["end_local"], response.json()["hours"]) == ("2026-03-02 00:45:00",
                                                                       2.25)
    assert [e["date"] for e in _entries(db, build)] == [20260301]
    assert _hours(client, "2026-03-01", "Acme", "Build") == 2.25
    assert _hours(client, "2026-03-02", "Acme", "Build") == 0


@pytest.mark.postgres
def test_the_times_are_on_the_users_clock(client, db):
    db.set_user_timezone("Pacific/Auckland")
    build = _project(db, "Acme", "Build")

    response = _add(client, build, "2026-03-02T09:00:30", "2026-03-02T10:00:30")

    assert response.status_code == 201, response.text
    assert response.json()["start_local"] == "2026-03-02 09:00:30"
    # Auckland is UTC+13 in March: still Sunday in UTC, and Monday the entry's day there.
    assert _entries(db, build)[0] | {"comment": None} == {
        "date": 20260302, "started": "2026-03-01 20:00", "ended": "2026-03-01 21:00",
        "hours": 1.0, "cost": 1000.0, "comment": None, "work_item": None}


@pytest.mark.postgres
def test_an_end_before_the_start_is_refused(client, db):
    build = _project(db, "Acme", "Build")

    response = _add(client, build, "2026-03-02T10:00", "2026-03-02T09:59")

    assert (response.status_code, response.json()) == (422, {"detail": END_BEFORE_START})
    assert END_BEFORE_START == "The end is before the start"
    assert _entries(db, build) == []


@pytest.mark.postgres
def test_an_end_at_the_start_is_an_empty_entry(client, db):
    build = _project(db, "Acme", "Build")

    response = _add(client, build, "2026-03-02T10:00", "2026-03-02T10:00")

    assert (response.status_code, response.json()["hours"]) == (201, 0)


@pytest.mark.postgres
def test_a_start_in_the_skipped_hour_after_the_end_is_refused(client, db):
    """Compared as instants, between which the duration counts: on 29 March
    2026 Stockholm's clocks go from 02:00 to 03:00, and 02:30 reads as 01:30
    UTC, after 03:10 (01:10 UTC). A negative duration would be refused by
    the database, a 500."""
    build = _project(db, "Acme", "Build")

    response = _add(client, build, "2026-03-29T02:30", "2026-03-29T03:10")

    assert (response.status_code, response.json()) == (422, {"detail": END_BEFORE_START})


@pytest.mark.postgres
@pytest.mark.parametrize("end, ended, hours", [
    # 02:30 in the first pass is before the start: the second pass, 45 minutes later.
    ("2026-10-25T02:30", "2026-10-25 01:30", 0.75),
    # 02:50 in the first pass is after it: the first pass wins, 5 minutes.
    ("2026-10-25T02:50", "2026-10-25 00:50", 0.0833),
])
def test_an_end_in_the_repeated_autumn_hour_is_read_after_the_start(client, db, end, ended,
                                                                     hours):
    """Decision 45: on 25 October 2026 Stockholm's 02:00–02:59 happens twice.
    A typed start is its first pass (02:45 summer time, 00:45 UTC); the end
    is the first pass unless that is before the start, then the second."""
    build = _project(db, "Acme", "Build")

    response = _add(client, build, "2026-10-25T02:45", end)

    assert response.status_code == 201, response.text
    assert response.json()["end_local"] == f"{end.replace('T', ' ')}:00"
    assert response.json()["hours"] == pytest.approx(hours, abs=1e-4)
    [entry] = _entries(db, build)
    assert (entry["date"], entry["started"], entry["ended"]) == (20261025, "2026-10-25 00:45",
                                                                 ended)


@pytest.mark.postgres
def test_an_entry_overlapping_another_is_added_as_today(client, db):
    build = _project(db, "Acme", "Build")
    assert _add(client, build, "2026-03-02T09:00", "2026-03-02T11:00").status_code == 201

    response = _add(client, build, "2026-03-02T10:00", "2026-03-02T12:00")

    assert response.status_code == 201
    assert _hours(client, "2026-03-02", "Acme", "Build") == 4


@pytest.mark.postgres
def test_an_entry_for_a_work_item(client, db):
    build = _project(db, "Acme", "Build")

    response = _add(client, build, "2026-03-02T09:00", "2026-03-02T10:00", work_item_id=4812)

    assert response.status_code == 201
    assert (response.json()["work_item_id"], response.json()["tracker"]) == (4812, None)
    assert _entries(db, build)[0]["work_item"] == 4812


@pytest.mark.postgres
@pytest.mark.parametrize("fields", [
    {"work_item_id": 0},
    {"start": "2026-03-02T09:00:00+01:00"},  # an offset: the user's clock has none
    {"start": "not a time"},
])
def test_bad_values_are_refused(client, db, fields):
    build = _project(db, "Acme", "Build")
    body = {"project_id": build, "start": "2026-03-02T09:00", "end": "2026-03-02T10:00",
            **fields}

    response = client.post("/api/entries", json=body)

    assert response.status_code == 422
    assert _entries(db, build) == []


@pytest.mark.postgres
def test_a_disabled_project_or_customer_is_not_found(client, db):
    for customer, project in (("Acme", "Old"), ("Gone", "Site")):
        key = _project(db, customer, project)

        response = _add(client, key, "2026-03-02T09:00", "2026-03-02T10:00")

        assert (response.status_code, response.json()) == (404, {"detail": "No such project"})
        assert _entries(db, key) == []
    missing = _add(client, 999_999, "2026-03-02T09:00", "2026-03-02T10:00")
    assert (missing.status_code, missing.json()) == (404, {"detail": "No such project"})


@pytest.mark.postgres
def test_a_repeat_with_the_same_request_id_adds_once(client, db):
    build = _project(db, "Acme", "Build")
    body = {"comment": "Once", "request_id": "3c2b1a09-8f7e-4d6c-b5a4-938271605f4e"}

    first = _add(client, build, "2026-03-02T09:00", "2026-03-02T10:00", **body)
    again = _add(client, build, "2026-03-02T09:00", "2026-03-02T10:00", **body)
    other = _add(client, build, "2026-03-02T11:00", "2026-03-02T12:00",
                 request_id="another-request")

    assert (first.status_code, again.status_code, other.status_code) == (201, 201, 201)
    assert again.json() == first.json()
    assert len(_entries(db, build)) == 2


@pytest.mark.postgres
def test_a_refusal_is_answered_again_for_its_request_id(client, db):
    build = _project(db, "Acme", "Build")
    body = {"request_id": "refused-once"}

    first = _add(client, build, "2026-03-02T10:00", "2026-03-02T09:00", **body)
    again = _add(client, build, "2026-03-02T09:00", "2026-03-02T10:00", **body)

    assert (first.status_code, again.status_code) == (422, 422)
    assert _entries(db, build) == []


# ── Store to tracker ────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_store_to_tracker_posts_the_comment_to_the_work_item(client, db):
    checkout = _project(db, "Shop", "Checkout")
    assert _synced(client, db, "Shop", "Checkout")["selected_id"] == 103  # the form opened
    body = {"comment": "Built the summary", "work_item_id": 103, "store_to_tracker": True,
            "request_id": "add-1"}

    response = _add(client, checkout, "2026-03-02T09:00", "2026-03-02T11:00", **body)

    assert response.status_code == 201, response.text
    assert response.json()["tracker"] == {"stored": True,
                                          "message": "Comment added successfully."}
    assert _entries(db, checkout)[0]["work_item"] == 103
    assert _comments(103) == ["Built the summary"]

    again = _add(client, checkout, "2026-03-02T09:00", "2026-03-02T11:00", **body)
    assert again.json() == response.json()  # the same request id: posted once only
    assert _comments(103) == ["Built the summary"]
    assert len(_entries(db, checkout)) == 1


@pytest.mark.postgres
def test_an_entry_for_a_work_item_without_storing_posts_nothing(client, db):
    checkout = _project(db, "Shop", "Checkout")
    _synced(client, db, "Shop", "Checkout")

    response = _add(client, checkout, "2026-03-02T09:00", "2026-03-02T10:00",
                    comment="Not for the tracker", work_item_id=103)

    assert (response.status_code, response.json()["tracker"]) == (201, None)
    assert _comments(103) == []


@pytest.mark.postgres
def test_storing_before_the_tracker_connected_starts_nothing_and_keeps_the_entry(client, db):
    """Spec B18: the add never waits for a connection, nor starts one."""
    checkout = _project(db, "Shop", "Checkout")

    response = _add(client, checkout, "2026-03-02T09:00", "2026-03-02T10:00", comment="Done",
                    work_item_id=103, store_to_tracker=True)

    assert response.status_code == 201
    assert response.json()["tracker"] == {"stored": False,
                                          "message": "Tracker not connected yet"}
    assert _entries(db, checkout)[0]["work_item"] == 103
    assert core_app.get_tracker_engine(1) is None
    assert core_app._tracker_background_starts == {}


@pytest.mark.postgres
def test_a_tracker_that_fails_keeps_the_entry(client, db, monkeypatch):
    checkout = _project(db, "Shop", "Checkout")
    _synced(client, db, "Shop", "Checkout")

    def down(*args, **kwargs):
        raise ConnectionError("tracker unreachable")

    monkeypatch.setattr(core_app.get_tracker_engine(1).manager, "save_comment", down)

    response = _add(client, checkout, "2026-03-02T09:00", "2026-03-02T10:00", comment="Done",
                    work_item_id=103, store_to_tracker=True)

    assert response.status_code == 201
    assert response.json()["tracker"] == {
        "stored": False, "message": "Could not store to the tracker: tracker unreachable"}
    assert _entries(db, checkout)[0]["comment"] == "Done"


@pytest.mark.postgres
def test_a_tracker_that_refuses_keeps_the_entry(client, db):
    checkout = _project(db, "Shop", "Checkout")
    _synced(client, db, "Shop", "Checkout")

    response = _add(client, checkout, "2026-03-02T09:00", "2026-03-02T10:00", comment="Lost",
                    work_item_id=999, store_to_tracker=True)

    assert response.status_code == 201
    assert response.json()["tracker"] == {"stored": False,
                                          "message": "Work item with ID 999 does not exist."}
    assert _entries(db, checkout)[0]["work_item"] == 999


@pytest.mark.postgres
def test_storing_for_a_customer_without_a_tracker_says_so(client, db):
    build = _project(db, "Acme", "Build")
    _synced(client, db, "Shop", "Checkout")  # the user's tracker is connected

    response = _add(client, build, "2026-03-02T09:00", "2026-03-02T10:00", comment="Done",
                    work_item_id=42, store_to_tracker=True)

    assert response.status_code == 201
    assert response.json()["tracker"] == {"stored": False,
                                          "message": "No tracker connection for Acme"}


@pytest.mark.postgres
def test_storing_without_a_work_item_stores_nothing(client, db):
    checkout = _project(db, "Shop", "Checkout")

    response = _add(client, checkout, "2026-03-02T09:00", "2026-03-02T10:00", comment="x",
                    store_to_tracker=True)

    assert (response.status_code, response.json()["tracker"]) == (201, None)


# ── Each user's own ─────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_another_users_project_is_not_found(client, db, hosted):
    build = _project(db, "Acme", "Build")
    ada = {ACCESS_HEADER: token(sub=ADA)}

    response = client.post("/api/entries", headers=ada, json={
        "project_id": build, "start": "2026-03-02T09:00", "end": "2026-03-02T10:00"})

    assert (response.status_code, response.json()) == (404, {"detail": "No such project"})
    assert _entries(db, build) == []


@pytest.mark.postgres
def test_each_user_adds_to_their_own_projects_and_their_request_ids_are_theirs(
        client, app_db, hosted, tmp_path):
    ada = {ACCESS_HEADER: token(sub=ADA)}
    bob = {ACCESS_HEADER: token(sub=BOB, email="bob@example.com")}
    hers = _data_layer(client.get("/api/me", headers=ada).json()["user_key"], tmp_path)
    his = _data_layer(client.get("/api/me", headers=bob).json()["user_key"], tmp_path)
    for layer in (hers, his):
        layer.insert_customer("Acme", "2025-01-01", 500)
        layer.insert_project("Acme", "Build")
    same = "5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a"

    first = client.post("/api/entries", headers=ada, json={
        "project_id": _project(hers, "Acme", "Build"), "start": "2026-03-02T09:00",
        "end": "2026-03-02T10:00", "request_id": same})
    second = client.post("/api/entries", headers=bob, json={
        "project_id": _project(his, "Acme", "Build"), "start": "2026-03-02T09:00",
        "end": "2026-03-02T11:00", "request_id": same})

    assert (first.status_code, second.status_code) == (201, 201)
    assert second.json()["id"] != first.json()["id"]  # not Ada's answer
    assert _hours(client, "2026-03-02", "Acme", "Build", **ada) == 1
    assert _hours(client, "2026-03-02", "Acme", "Build", **bob) == 2


@pytest.mark.postgres
def test_a_cross_site_add_is_refused(client, db):
    build = _project(db, "Acme", "Build")

    response = client.post("/api/entries", headers={"Sec-Fetch-Site": "cross-site"}, json={
        "project_id": build, "start": "2026-03-02T09:00", "end": "2026-03-02T10:00"})

    assert response.status_code == 403
    assert _entries(db, build) == []


def test_adding_an_entry_needs_a_sign_in(client, hosted):
    response = client.post("/api/entries", json={
        "project_id": 1, "start": "2026-03-02T09:00", "end": "2026-03-02T10:00"})

    assert response.status_code == 401
    assert response.json() == {"detail": "Not signed in"}


# ── Manage entries ──────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_the_list_holds_the_projects_finished_entries_in_the_range_newest_first(client, db):
    build = _project(db, "Acme", "Build")
    support = _project(db, "Acme", "Support")
    _added(client, build, "2026-03-01T09:00", "2026-03-01T10:00")  # the day before the range
    morning = _added(client, build, "2026-03-02T09:00", "2026-03-02T10:30", comment="Planned",
                     work_item_id=4812)
    evening = _added(client, build, "2026-03-02T22:30", "2026-03-03T00:45")  # across midnight
    later = _added(client, build, "2026-03-03T08:00", "2026-03-03T08:15", comment="Standup")
    _added(client, build, "2026-03-04T09:00", "2026-03-04T10:00")  # the day after the range
    _added(client, support, "2026-03-02T11:00", "2026-03-02T12:00")  # another project
    gone = _added(client, build, "2026-03-02T13:00", "2026-03-02T14:00")
    assert _delete(client, gone).status_code == 200
    # A timer that runs since an afternoon in the range: no finished entry.
    running = client.post("/api/timers/start", json={
        "project_id": build, "device_time": "2026-03-02T15:00:00+01:00"})
    assert running.status_code == 201, running.text

    response = _listed(client, build, "2026-03-02", "2026-03-03")

    assert response.status_code == 200, response.text
    assert response.json() == {"entries": [
        {"id": later, "project_id": build, "start_local": "2026-03-03 08:00:00",
         "end_local": "2026-03-03 08:15:00", "hours": 0.25, "comment": "Standup",
         "work_item_id": None},
        {"id": evening, "project_id": build, "start_local": "2026-03-02 22:30:00",
         "end_local": "2026-03-03 00:45:00", "hours": 2.25, "comment": None,
         "work_item_id": None},
        {"id": morning, "project_id": build, "start_local": "2026-03-02 09:00:00",
         "end_local": "2026-03-02 10:30:00", "hours": 1.5, "comment": "Planned",
         "work_item_id": 4812},
    ]}


@pytest.mark.postgres
def test_an_entry_belongs_to_its_starts_day_in_the_list(client, db):
    build = _project(db, "Acme", "Build")
    evening = _added(client, build, "2026-03-02T22:30", "2026-03-03T00:45")

    assert [e["id"] for e in _listed(client, build, "2026-03-02", "2026-03-02").json()[
        "entries"]] == [evening]
    assert _listed(client, build, "2026-03-03", "2026-03-03").json() == {"entries": []}


@pytest.mark.postgres
def test_the_list_takes_a_range_that_does_not_end_before_it_starts(client, db):
    build = _project(db, "Acme", "Build")

    backwards = _listed(client, build, "2026-03-03", "2026-03-02")
    missing = client.get(f"/api/projects/{build}/entries", params={"start": "2026-03-02"})
    unknown = _listed(client, 999_999, "2026-03-02", "2026-03-02")

    assert (backwards.status_code, backwards.json()) == (422, {"detail": "start is after end"})
    assert missing.status_code == 422
    assert (unknown.status_code, unknown.json()) == (404, {"detail": "No such project"})


@pytest.mark.postgres
def test_an_edit_changes_the_times_and_the_comment_and_re_prices_the_entry(client, db):
    build = _project(db, "Acme", "Build")
    entry = _added(client, build, "2026-03-02T09:00", "2026-03-02T10:00", comment="Draft",
                   work_item_id=4812)

    response = _edit(client, entry, "2026-03-02T09:15:30", "2026-03-02T11:15:30",
                     comment="Planned the release")

    assert response.status_code == 200, response.text
    assert response.json() == {"id": entry, "project_id": build,
                               "start_local": "2026-03-02 09:15:30",
                               "end_local": "2026-03-02 11:15:30", "hours": 2.0,
                               "comment": "Planned the release", "work_item_id": 4812}
    # Stockholm is UTC+1 in March; Acme's 1 000 SEK/h for 2 h; the work item kept.
    assert _entries(db, build) == [{"date": 20260302, "started": "2026-03-02 08:15",
                                    "ended": "2026-03-02 10:15", "hours": 2.0, "cost": 2000.0,
                                    "comment": "Planned the release", "work_item": 4812}]
    assert _hours(client, "2026-03-02", "Acme", "Build") == 2


@pytest.mark.postgres
def test_an_edit_across_midnight_stays_on_its_starts_day(client, db):
    build = _project(db, "Acme", "Build")
    entry = _added(client, build, "2026-03-02T09:00", "2026-03-02T10:00")

    response = _edit(client, entry, "2026-03-02T23:00", "2026-03-03T01:30", comment="Night")

    assert response.status_code == 200, response.text
    assert (response.json()["end_local"], response.json()["hours"]) == ("2026-03-03 01:30:00",
                                                                       2.5)
    assert [(e["date"], e["cost"]) for e in _entries(db, build)] == [(20260302, 2500.0)]
    assert _hours(client, "2026-03-02", "Acme", "Build") == 2.5
    assert _hours(client, "2026-03-03", "Acme", "Build") == 0


@pytest.mark.postgres
def test_an_edit_to_another_day_takes_that_days_rate(client, db):
    db.insert_customer("Acme", "2026-03-04", 1200)  # Acme's rate from 4 March
    build = _project(db, "Acme", "Build")
    entry = _added(client, build, "2026-03-02T09:00", "2026-03-02T10:00")
    assert _entries(db, build)[0]["cost"] == 1000

    response = _edit(client, entry, "2026-03-04T09:00", "2026-03-04T10:30")

    assert response.status_code == 200, response.text
    assert [(e["date"], e["cost"]) for e in _entries(db, build)] == [(20260304, 1800.0)]
    assert _listed(client, build, "2026-03-02", "2026-03-02").json() == {"entries": []}
    assert [e["id"] for e in _listed(client, build, "2026-03-04", "2026-03-04").json()[
        "entries"]] == [entry]


@pytest.mark.postgres
def test_an_edit_clears_the_comment(client, db):
    build = _project(db, "Acme", "Build")
    entry = _added(client, build, "2026-03-02T09:00", "2026-03-02T10:00", comment="Draft")

    for comment in ("", None):
        response = _edit(client, entry, "2026-03-02T09:00", "2026-03-02T10:00", comment=comment)

        assert (response.status_code, response.json()["comment"]) == (200, None)
        assert _entries(db, build)[0]["comment"] is None


@pytest.mark.postgres
def test_an_edit_with_the_end_before_the_start_is_refused(client, db):
    build = _project(db, "Acme", "Build")
    entry = _added(client, build, "2026-03-02T09:00", "2026-03-02T10:00", comment="Kept")
    before = _entries(db, build)

    response = _edit(client, entry, "2026-03-02T10:00", "2026-03-02T09:59", comment="Lost")
    skipped = _edit(client, entry, "2026-03-29T02:30", "2026-03-29T03:10")  # the clocks go on

    assert (response.status_code, response.json()) == (422, {"detail": END_BEFORE_START})
    assert (skipped.status_code, skipped.json()) == (422, {"detail": END_BEFORE_START})
    assert _entries(db, build) == before


@pytest.mark.postgres
@pytest.mark.parametrize("end, ended, hours", [
    ("2026-10-25T02:30", "2026-10-25 01:30", 0.75),  # the second pass
    ("2026-10-25T02:50", "2026-10-25 00:50", 0.0833),  # the first pass
])
def test_an_edit_into_the_repeated_autumn_hour_is_read_after_the_start(client, db, end, ended,
                                                                       hours):
    """As an add reads them (decision 45): the start 02:45 in the first pass,
    the end in the first pass unless that is before it."""
    build = _project(db, "Acme", "Build")
    entry = _added(client, build, "2026-10-25T01:00", "2026-10-25T01:30")

    response = _edit(client, entry, "2026-10-25T02:45", end)

    assert response.status_code == 200, response.text
    assert response.json()["end_local"] == f"{end.replace('T', ' ')}:00"
    assert response.json()["hours"] == pytest.approx(hours, abs=1e-4)
    assert [(e["started"], e["ended"]) for e in _entries(db, build)] == [
        ("2026-10-25 00:45", ended)]


@pytest.mark.postgres
@pytest.mark.parametrize("fields", [
    {"start": "2026-03-02T09:00:00+01:00"},  # an offset: the user's clock has none
    {"end": "not a time"},
    {"request_id": ""},
])
def test_an_edit_with_bad_values_is_refused(client, db, fields):
    build = _project(db, "Acme", "Build")
    entry = _added(client, build, "2026-03-02T09:00", "2026-03-02T10:00")
    before = _entries(db, build)

    response = client.put(f"/api/entries/{entry}", json={
        "start": "2026-03-02T09:30", "end": "2026-03-02T10:30", **fields})

    assert response.status_code == 422
    assert _entries(db, build) == before


@pytest.mark.postgres
def test_a_running_timers_entry_is_not_edited_or_deleted(client, db):
    build = _project(db, "Acme", "Build")
    started = client.post("/api/timers/start", json={"project_id": build})
    assert started.status_code == 201, started.text
    timer = started.json()["id"]

    edited = _edit(client, timer, "2026-03-02T09:00", "2026-03-02T10:00")
    deleted = _delete(client, timer)

    assert (edited.status_code, edited.json()) == (409, {"detail": ENTRY_TIMER_RUNS})
    assert (deleted.status_code, deleted.json()) == (409, {"detail": ENTRY_TIMER_RUNS})
    assert [t["id"] for t in client.get("/api/timers").json()["timers"]] == [timer]


@pytest.mark.postgres
def test_a_delete_takes_the_entry_off_the_list_and_the_hours(client, db):
    build = _project(db, "Acme", "Build")
    kept = _added(client, build, "2026-03-02T09:00", "2026-03-02T10:00")
    entry = _added(client, build, "2026-03-02T11:00", "2026-03-02T12:30")
    assert _hours(client, "2026-03-02", "Acme", "Build") == 2.5

    response = _delete(client, entry)

    assert (response.status_code, response.json()) == (200, {"id": entry, "project_id": build})
    assert [e["id"] for e in _listed(client, build, "2026-03-02", "2026-03-02").json()[
        "entries"]] == [kept]
    assert _hours(client, "2026-03-02", "Acme", "Build") == 1
    again = _delete(client, entry)  # no request id: it is gone
    assert (again.status_code, again.json()) == (404, {"detail": "No such entry"})
    assert _edit(client, entry, "2026-03-02T11:00", "2026-03-02T12:00").status_code == 404


@pytest.mark.postgres
def test_an_unknown_entry_is_not_found(client, db):
    edited = _edit(client, 999_999, "2026-03-02T09:00", "2026-03-02T10:00")
    deleted = _delete(client, 999_999)

    assert (edited.status_code, edited.json()) == (404, {"detail": "No such entry"})
    assert (deleted.status_code, deleted.json()) == (404, {"detail": "No such entry"})


@pytest.mark.postgres
def test_a_repeated_edit_or_delete_request_id_counts_once(client, db):
    build = _project(db, "Acme", "Build")
    entry = _added(client, build, "2026-03-02T09:00", "2026-03-02T10:00")

    first = _edit(client, entry, "2026-03-02T09:00", "2026-03-02T11:00", comment="Once",
                  request_id="edit-1")
    again = _edit(client, entry, "2026-03-02T09:00", "2026-03-02T12:00", comment="Twice",
                  request_id="edit-1")

    assert (first.status_code, again.status_code) == (200, 200)
    assert again.json() == first.json()
    assert [(e["hours"], e["comment"]) for e in _entries(db, build)] == [(2.0, "Once")]

    deleted = _delete(client, entry, request_id="delete-1")
    repeated = _delete(client, entry, request_id="delete-1")

    assert (deleted.status_code, repeated.status_code) == (200, 200)
    assert repeated.json() == deleted.json()
    assert _entries(db, build) == []


@pytest.mark.postgres
def test_a_refused_edit_is_answered_again_for_its_request_id(client, db):
    build = _project(db, "Acme", "Build")
    entry = _added(client, build, "2026-03-02T09:00", "2026-03-02T10:00")

    first = _edit(client, entry, "2026-03-02T10:00", "2026-03-02T09:00", request_id="refused")
    again = _edit(client, entry, "2026-03-02T09:00", "2026-03-02T11:00", request_id="refused")

    assert (first.status_code, again.status_code) == (422, 422)
    assert _entries(db, build)[0]["hours"] == 1


@pytest.mark.postgres
def test_another_users_entries_are_not_found(client, db, hosted):
    from datetime import datetime

    build = _project(db, "Acme", "Build")
    entry = db.add_time_entry(build, datetime(2026, 3, 2, 9), datetime(2026, 3, 2, 10),
                              "Mine").time_id
    before = _entries(db, build)
    ada = {ACCESS_HEADER: token(sub=ADA)}

    listed = _listed(client, build, "2026-03-02", "2026-03-02", **ada)
    edited = client.put(f"/api/entries/{entry}", headers=ada, json={
        "start": "2026-03-02T09:00", "end": "2026-03-02T12:00", "comment": "Hers"})
    deleted = _delete(client, entry, headers=ada)

    assert (listed.status_code, listed.json()) == (404, {"detail": "No such project"})
    assert (edited.status_code, edited.json()) == (404, {"detail": "No such entry"})
    assert (deleted.status_code, deleted.json()) == (404, {"detail": "No such entry"})
    assert _entries(db, build) == before


@pytest.mark.postgres
def test_each_users_edit_and_delete_request_ids_are_theirs(client, app_db, hosted, tmp_path):
    ada = {ACCESS_HEADER: token(sub=ADA)}
    bob = {ACCESS_HEADER: token(sub=BOB, email="bob@example.com")}
    layers = {}
    for name, headers in (("ada", ada), ("bob", bob)):
        layer = _data_layer(client.get("/api/me", headers=headers).json()["user_key"], tmp_path)
        layer.insert_customer("Acme", "2025-01-01", 500)
        layer.insert_project("Acme", "Build")
        layers[name] = layer
    entries = {}
    for name, headers in (("ada", ada), ("bob", bob)):
        added = client.post("/api/entries", headers=headers, json={
            "project_id": _project(layers[name], "Acme", "Build"),
            "start": "2026-03-02T09:00", "end": "2026-03-02T10:00"})
        entries[name] = added.json()["id"]
    same = "6e5d4c3b-2a1f-4e0d-9c8b-7a6f5e4d3c2b"

    hers = client.put(f"/api/entries/{entries['ada']}", headers=ada, json={
        "start": "2026-03-02T09:00", "end": "2026-03-02T11:00", "request_id": same})
    his = client.put(f"/api/entries/{entries['bob']}", headers=bob, json={
        "start": "2026-03-02T09:00", "end": "2026-03-02T12:00", "request_id": same})

    assert (hers.status_code, his.status_code) == (200, 200)
    assert (hers.json()["hours"], his.json()["hours"]) == (2, 3)  # not Ada's answer
    assert _hours(client, "2026-03-02", "Acme", "Build", **bob) == 3


@pytest.mark.postgres
def test_cross_site_edits_and_deletes_are_refused(client, db):
    build = _project(db, "Acme", "Build")
    entry = _added(client, build, "2026-03-02T09:00", "2026-03-02T10:00")
    cross = {"Sec-Fetch-Site": "cross-site"}

    edited = client.put(f"/api/entries/{entry}", headers=cross, json={
        "start": "2026-03-02T09:00", "end": "2026-03-02T12:00"})
    deleted = _delete(client, entry, headers=cross)

    assert (edited.status_code, deleted.status_code) == (403, 403)
    assert _entries(db, build)[0]["hours"] == 1


def test_managing_entries_needs_a_sign_in(client, hosted):
    answers = [
        client.get("/api/projects/1/entries", params={"start": "2026-03-02",
                                                      "end": "2026-03-02"}),
        client.put("/api/entries/1", json={"start": "2026-03-02T09:00",
                                           "end": "2026-03-02T10:00"}),
        client.post("/api/entries/1/delete", json={}),
    ]

    assert [(a.status_code, a.json()) for a in answers] == [
        (401, {"detail": "Not signed in"})] * 3


# ── The data layer ──────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_niceguis_manual_entry_is_as_it_was(db):
    """insert_manual_time_row keeps today's behaviour (C5): it adds to a
    disabled project too. An end before the start it refuses itself, with
    add_time_entry's message (decision 46), where the database's check
    refused it before."""
    from src.pg_database import InvalidEntry

    old = _project(db, "Acme", "Old")
    customer = int(db.get_data_input_list().query("project_id == @old").iloc[0].customer_id)

    db.insert_manual_time_row(customer, old, "2026-03-02 09:00", "2026-03-02 10:00")
    with pytest.raises(InvalidEntry, match=END_BEFORE_START):
        db.insert_manual_time_row(customer, old, "2026-03-02 10:00", "2026-03-02 09:00")

    assert [e["hours"] for e in _entries(db, old)] == [1.0]


@pytest.mark.postgres
def test_add_time_entry_takes_only_naive_times(db):
    from datetime import datetime, timezone

    with pytest.raises(ValueError):
        db.add_time_entry(_project(db, "Acme", "Build"),
                          datetime(2026, 3, 2, 9, tzinfo=timezone.utc), datetime(2026, 3, 2, 10))


@pytest.mark.postgres
def test_edit_finished_entry_takes_only_naive_times(db):
    from datetime import datetime, timezone

    entry = db.add_time_entry(_project(db, "Acme", "Build"), datetime(2026, 3, 2, 9),
                              datetime(2026, 3, 2, 10))
    with pytest.raises(ValueError):
        db.edit_finished_entry(entry.time_id, datetime(2026, 3, 2, 9, tzinfo=timezone.utc),
                               datetime(2026, 3, 2, 10))


@pytest.mark.postgres
def test_niceguis_manage_entries_is_as_it_was(db):
    """NiceGUI's get_completed_entries, update_time_entry and
    delete_time_entry keep today's behaviour (C5): no refusal of their own,
    but for an end before the start, which update_time_entry refuses itself
    (decision 46; tests/test_pg_database.py)."""
    from datetime import datetime

    build = _project(db, "Acme", "Build")
    customer = int(db.get_data_input_list().query("project_id == @build").iloc[0].customer_id)
    entry = db.add_time_entry(build, datetime(2026, 3, 2, 9), datetime(2026, 3, 2, 10))

    db.update_time_entry(entry.time_id, start_time="2026-03-02 09:00",
                         end_time="2026-03-02 11:00", comment="Edited")
    listed = db.get_completed_entries(customer, build, 20260302, 20260302)
    assert [(int(r.time_id), float(r.total_time), r.comment) for r in listed.itertuples()] == [
        (entry.time_id, 2.0, "Edited")]
    db.delete_time_entry(entry.time_id)
    assert _entries(db, build) == []
