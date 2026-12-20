"""Edit order (spec next-ui-build-2, ticket 09; decision 35): PUT /api/order
saves every position of the Time Tracker's cards and their projects in one
transaction, and GET /api/customers/{id}/usage answers the hours "Sort by use
(60 days)" sorts by. A key the user does not have is a 404 and saves nothing,
a failed save is an error and never a false success (decision 36), request
ids make a repeat count once, per user, and row-level security makes another
user's customers and projects not found.

The app is put together as main.py does it (main.install_routes) on a plain
FastAPI app; its users live on throwaway databases of the dev Postgres, hosted
ones carrying simulated Access tokens (tests/_access.py).
"""

import logging
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, BOB, CONFIG, token, verifier
from src import api, auth, clock
from src import globals as wt_globals
from src.api import routes_order
from src.api.requests import RequestIds
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.pg_database import PgDatabase

HOURS = 0.02  # a running timer's hours grow while the test runs
# The test user's zone (users.timezone's default): the data layer reads the
# times it is given there, so "ago" is counted on that clock.
USER_ZONE = ZoneInfo(clock.DEFAULT_ZONE)


class _App(FastAPI):
    """The app as NiceGUI gives it: FastAPI plus on_startup (the heartbeat's)."""

    def on_startup(self, handler):
        self.startup = handler


@pytest.fixture
def client(monkeypatch) -> TestClient:
    """The app as main.py sets it up, with the switch on, and no request ids
    kept from another test. A failed save answers 500 instead of raising."""
    monkeypatch.setenv(api.SWITCH, "1")
    monkeypatch.setattr(routes_order, "REQUESTS", RequestIds())
    app = _App()
    main.install_routes(app)
    return TestClient(app, raise_server_exceptions=False)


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


def _seed(db) -> None:
    """Acme with Build and Support, Globex with Ops, Initech without projects."""
    db.insert_customer("Acme", "2025-01-01", 1000)
    db.insert_project("Acme", "Build")
    db.insert_project("Acme", "Support")
    db.insert_customer("Globex", "2025-01-01", 120, currency="EUR")
    db.insert_project("Globex", "Ops")
    db.insert_customer("Initech", "2025-01-01", 900)


def _customer(db, name: str) -> int:
    return next(c.customer_id for c in db.get_customer_list() if c.customer_name == name)


def _project(db, customer: str, project: str) -> int:
    return next(p.project_id for p in db.get_customer_projects(_customer(db, customer))
                if p.project_name == project)


def _cards(client, **headers) -> list[tuple[str, list[str]]]:
    """[(customer, its project names)] on the Time Tracker, in its order."""
    view = client.get("/api/time", params={"span": "Day"}, headers=headers).json()
    return [(c["name"], [p["name"] for p in c["projects"]]) for c in view["customers"]]


AS_SEEDED = [("Acme", ["Build", "Support"]), ("Globex", ["Ops"]), ("Initech", [])]


def _reordered(db) -> dict:
    """A body that puts Initech first and Acme last, Support above Build."""
    acme = _customer(db, "Acme")
    return {"customers": [_customer(db, "Initech"), _customer(db, "Globex"), acme],
            "projects": {str(acme): [_project(db, "Acme", "Support"),
                                     _project(db, "Acme", "Build")]}}


def _local(days: int = 0, hours: float = 0) -> str:
    """Now on the test user's clock, `days` and `hours` back: YYYY-MM-DD HH:MM."""
    moment = clock.now_local(USER_ZONE) - timedelta(days=days, hours=hours)
    return moment.strftime("%Y-%m-%d %H:%M")


# ── PUT /api/order ──────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_save_keeps_every_position_with_the_customer_without_projects(client, app_db,
                                                                      tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    assert _cards(client) == AS_SEEDED
    body = _reordered(db)

    response = client.put("/api/order", json=body)

    assert response.status_code == 200
    assert response.json() == body
    assert _cards(client) == [("Initech", []), ("Globex", ["Ops"]), ("Acme", ["Support", "Build"])]


@pytest.mark.postgres
def test_a_customer_left_out_of_projects_keeps_its_projects_order(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    client.put("/api/order", json=_reordered(db))

    response = client.put("/api/order", json={"customers": [_customer(db, "Acme")]})

    assert response.status_code == 200
    assert _cards(client)[0] == ("Acme", ["Support", "Build"])


@pytest.mark.postgres
@pytest.mark.parametrize("where", ["customers", "projects' customer", "projects"])
def test_a_key_it_cannot_find_is_404_and_saves_nothing(client, app_db, tmp_path, where):
    db = _data_layer(1, tmp_path)
    _seed(db)
    body = _reordered(db)
    if where == "customers":
        body["customers"].append(999_999)
    elif where == "projects' customer":
        body["projects"]["999999"] = []
    else:
        body["projects"][str(_customer(db, "Acme"))].append(999_999)

    response = client.put("/api/order", json=body)

    detail = "No such project" if where == "projects" else "No such customer"
    assert (response.status_code, response.json()) == (404, {"detail": detail})
    assert _cards(client) == AS_SEEDED


@pytest.mark.postgres
def test_a_project_under_another_customer_is_404_and_saves_nothing(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    body = _reordered(db)
    body["projects"][str(_customer(db, "Acme"))] = [_project(db, "Acme", "Support")]
    body["projects"][str(_customer(db, "Globex"))] = [_project(db, "Acme", "Build")]

    response = client.put("/api/order", json=body)

    assert (response.status_code, response.json()) == (404, {"detail": "No such project"})
    assert _cards(client) == AS_SEEDED


@pytest.mark.postgres
@pytest.mark.parametrize("twice", ["customers", "projects"])
def test_a_key_listed_twice_is_422(client, app_db, tmp_path, twice):
    db = _data_layer(1, tmp_path)
    _seed(db)
    body = _reordered(db)
    if twice == "customers":
        body["customers"].append(body["customers"][0])
    else:
        body["projects"][str(_customer(db, "Globex"))] = [_project(db, "Globex", "Ops")] * 2

    response = client.put("/api/order", json=body)

    assert response.status_code == 422
    assert "listed twice" in response.text
    assert _cards(client) == AS_SEEDED


@pytest.mark.postgres
def test_a_save_that_fails_is_an_error_and_its_retry_saves(client, app_db, tmp_path,
                                                           monkeypatch):
    """Never a false success (decision 36): the failure is a 500, the request
    id is not kept, and a retry with it saves."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    body = {**_reordered(db), "request_id": "6f5e4d3c-2b1a-4f0e-9d8c-7b6a5f4e3d2c"}
    real = PgDatabase.save_sort_order

    def failing(self, *args):
        raise RuntimeError("the connection went away")

    monkeypatch.setattr(PgDatabase, "save_sort_order", failing)
    failed = client.put("/api/order", json=body)
    monkeypatch.setattr(PgDatabase, "save_sort_order", real)
    assert failed.status_code == 500
    assert _cards(client) == AS_SEEDED

    retried = client.put("/api/order", json=body)

    assert retried.status_code == 200
    assert _cards(client)[0] == ("Initech", [])


@pytest.mark.postgres
def test_a_repeated_save_with_the_same_request_id_counts_once(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    body = {**_reordered(db), "request_id": "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"}
    first = client.put("/api/order", json=body)
    # Put back as seeded elsewhere (another tab): the repeat must not undo that.
    db.save_sort_order([(_customer(db, n), n) for n in ("Acme", "Globex", "Initech")],
                       {_customer(db, "Acme"): [(_project(db, "Acme", "Build"), "Build"),
                                                (_project(db, "Acme", "Support"), "Support")]})

    repeat = client.put("/api/order", json=body)

    assert (first.status_code, repeat.status_code) == (200, 200)
    assert repeat.json() == first.json()
    assert _cards(client) == AS_SEEDED


@pytest.mark.postgres
@pytest.mark.parametrize("request_id", ["", "x" * 101])
def test_a_save_with_a_bad_request_id_is_422(client, app_db, tmp_path, request_id):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.put("/api/order", json={**_reordered(db), "request_id": request_id})

    assert response.status_code == 422
    assert _cards(client) == AS_SEEDED


# ── GET /api/customers/{id}/usage ───────────────────────────────────────────


@pytest.mark.postgres
def test_usage_is_the_last_60_days_with_running_timers_up_to_now(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    db.insert_project("Acme", "Docs")
    acme, globex = _customer(db, "Acme"), _customer(db, "Globex")
    build, support = _project(db, "Acme", "Build"), _project(db, "Acme", "Support")
    db.insert_manual_time_row(acme, build, _local(10, 2), _local(10))  # 2 h, inside
    db.insert_manual_time_row(acme, build, _local(70, 8), _local(70))  # outside
    db.insert_manual_time_row(acme, support, _local(1, 1), _local(1))  # 1 h, inside
    db.start_timer(support, datetime.now(timezone.utc) - timedelta(minutes=30))  # ≈ 0.5 h
    db.insert_manual_time_row(globex, _project(db, "Globex", "Ops"), _local(2, 3), _local(2))

    response = client.get(f"/api/customers/{acme}/usage")

    assert response.status_code == 200
    usage = response.json()
    assert usage["customer_id"] == acme
    hours = {p["project_id"]: p["hours"] for p in usage["projects"]}
    assert set(hours) == {build, support}  # Docs has none; Ops is Globex's
    assert hours[build] == pytest.approx(2.0, abs=HOURS)
    assert hours[support] == pytest.approx(1.5, abs=HOURS)


@pytest.mark.postgres
def test_usage_of_a_customer_without_time_lists_no_projects(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    initech = _customer(db, "Initech")

    response = client.get(f"/api/customers/{initech}/usage")

    assert response.json() == {"customer_id": initech, "projects": []}


@pytest.mark.postgres
def test_usage_of_a_customer_it_cannot_find_is_404(client, app_db):
    response = client.get("/api/customers/999999/usage")

    assert (response.status_code, response.json()) == (404, {"detail": "No such customer"})


# ── Each user's own ─────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_another_users_customers_and_projects_are_not_found(client, app_db, hosted, tmp_path):
    owner = _data_layer(1, tmp_path)
    _seed(owner)
    ada = {ACCESS_HEADER: token(sub=ADA)}
    her_key = client.get("/api/me", headers=ada).json()["user_key"]
    hers = _data_layer(her_key, tmp_path)
    hers.insert_customer("Hooli", "2025-01-01", 700)
    hers.insert_project("Hooli", "Search")
    hooli = _customer(hers, "Hooli")
    acme = _customer(owner, "Acme")
    owners_project = {"customers": [hooli],
                      "projects": {str(hooli): [_project(owner, "Acme", "Build")]}}

    customer = client.put("/api/order", headers=ada, json={"customers": [acme, hooli]})
    project = client.put("/api/order", headers=ada, json=owners_project)
    usage = client.get(f"/api/customers/{acme}/usage", headers=ada)

    assert (customer.status_code, customer.json()) == (404, {"detail": "No such customer"})
    assert (project.status_code, project.json()) == (404, {"detail": "No such project"})
    assert (usage.status_code, usage.json()) == (404, {"detail": "No such customer"})
    assert [c.customer_name for c in owner.get_customer_list()] == ["Acme", "Globex", "Initech"]


@pytest.mark.postgres
def test_each_user_saves_their_own_order_and_their_request_ids_are_theirs(
        client, app_db, hosted, tmp_path):
    ada = {ACCESS_HEADER: token(sub=ADA)}
    bob = {ACCESS_HEADER: token(sub=BOB, email="bob@example.com")}
    her_key = client.get("/api/me", headers=ada).json()["user_key"]
    his_key = client.get("/api/me", headers=bob).json()["user_key"]
    hers, his = _data_layer(her_key, tmp_path), _data_layer(his_key, tmp_path)
    for db in (hers, his):
        db.insert_customer("Acme", "2026-01-01", 500)
        db.insert_customer("Globex", "2026-01-01", 500)
    same = "5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a"

    first = client.put("/api/order", headers=ada, json={
        "customers": [_customer(hers, "Globex"), _customer(hers, "Acme")], "request_id": same})
    second = client.put("/api/order", headers=bob, json={
        "customers": [_customer(his, "Acme"), _customer(his, "Globex")], "request_id": same})

    assert (first.status_code, second.status_code) == (200, 200)
    assert second.json()["customers"] == [_customer(his, "Acme"), _customer(his, "Globex")]
    assert [name for name, _ in _cards(client, **ada)] == ["Globex", "Acme"]
    assert [name for name, _ in _cards(client, **bob)] == ["Acme", "Globex"]


@pytest.mark.postgres
def test_a_cross_site_save_is_refused(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.put("/api/order", headers={"Sec-Fetch-Site": "cross-site"},
                          json=_reordered(db))

    assert response.status_code == 403
    assert _cards(client) == AS_SEEDED


def test_the_order_routes_need_a_sign_in(client, hosted):
    for response in (client.put("/api/order", json={"customers": []}),
                     client.get("/api/customers/1/usage")):
        assert response.status_code == 401
        assert response.json() == {"detail": "Not signed in"}
