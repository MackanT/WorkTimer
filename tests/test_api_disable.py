"""Disable a project or a customer (spec next-ui-build-2, ticket 03; decision
33): POST /api/projects/{id}/disable and POST /api/customers/{id}/disable take
it off the Time Tracker, refused with 409 while a timer runs on the project or
on any of the customer's projects; disabling a customer restarts the user's
tracker connection in the background (C8). Request ids make a repeat count
once, per user, and row-level security makes another user's not found.
NiceGUI's disable_project and disable_customer are as they were (C5). What is
disabled here comes back through POST /api/projects/{id}/enable and POST
/api/customers/{id}/enable (spec next-ui-build-3, ticket 04: Add project, the
card ⋮'s "Enable a project" and Add customer), as it was.

The app is put together as main.py does it (main.install_routes) on a plain
FastAPI app; its users live on throwaway databases of the dev Postgres, hosted
ones carrying simulated Access tokens (tests/_access.py). The tracker restart
itself is tests/test_tracker_startup.py's: here it is only counted.
"""

import logging
from datetime import date

import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, BOB, CONFIG, token, verifier
from src import api, auth
from src import globals as wt_globals
from src.api import routes_customers, routes_projects
from src.api.requests import RequestIds
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app


class _App(FastAPI):
    """The app as NiceGUI gives it: FastAPI plus on_startup (the heartbeat's)."""

    def on_startup(self, handler):
        self.startup = handler


@pytest.fixture
def restarts(monkeypatch) -> list[int]:
    """The users whose tracker connection the API restarted, in turn; none
    is really started."""
    restarted = []
    monkeypatch.setattr(core_app, "restart_tracker_engine_in_background",
                        lambda user_key, query_engine: restarted.append(user_key))
    return restarted


@pytest.fixture
def client(monkeypatch, restarts) -> TestClient:
    """The app as main.py sets it up, with the switch on, and no request ids
    kept from another test."""
    monkeypatch.setenv(api.SWITCH, "1")
    monkeypatch.setattr(routes_projects, "REQUESTS", RequestIds())
    monkeypatch.setattr(routes_customers, "REQUESTS", RequestIds())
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


def _data_layer(user_key: int, tmp_path):
    """The user's shared data layer, the one the API and their tabs use."""
    return wt_globals.QueryEngine(str(tmp_path / "data" / "worktimer.db"),
                                  logging.getLogger("worktimer.tests"), user_key=user_key).db


def _seed(db) -> None:
    """Acme with Build, Support and Old (disabled); Globex with Ops."""
    db.insert_customer("Acme", "2025-01-01", 1000)
    db.insert_project("Acme", "Build")
    db.insert_project("Acme", "Support")
    db.insert_project("Acme", "Old")
    db.disable_project("Acme", "Old")
    db.insert_customer("Globex", "2025-01-01", 120, currency="EUR")
    db.insert_project("Globex", "Ops")


def _customer(db, name: str) -> int:
    df = db.get_data_input_list()
    return int(df[df.customer_name == name].iloc[0].customer_id)


def _project(db, customer: str, project: str) -> int:
    return next(p.project_id for p in db.get_customer_projects(_customer(db, customer))
                if p.project_name == project)


def _enabled(db, customer: str) -> dict[str, bool]:
    """{project: enabled} of the customer's projects."""
    return {p.project_name: p.enabled for p in db.get_customer_projects(_customer(db, customer))}


def _cards(client, **headers) -> dict[str, list[str]]:
    """{customer: its project names} on the Time Tracker."""
    view = client.get("/api/time", params={"span": "Day"}, headers=headers).json()
    return {c["name"]: [p["name"] for p in c["projects"]] for c in view["customers"]}


# ── POST /api/projects/{id}/disable ─────────────────────────────────────────


@pytest.mark.postgres
def test_a_disable_takes_the_project_off_the_time_tracker(client, app_db, restarts, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme, support = _customer(db, "Acme"), _project(db, "Acme", "Support")

    response = client.post(f"/api/projects/{support}/disable", json={})

    assert response.status_code == 200
    assert response.json() == {"id": support, "customer_id": acme, "name": "Support",
                               "enabled": False, "work_item_id": None}
    assert _enabled(db, "Acme") == {"Build": True, "Old": False, "Support": False}
    assert _cards(client)["Acme"] == ["Build"]
    assert restarts == []  # only a customer's disable restarts the tracker connection


@pytest.mark.postgres
def test_a_disabled_project_cannot_start_and_disabling_it_again_changes_nothing(
        client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    old = _project(db, "Acme", "Old")

    again = client.post(f"/api/projects/{old}/disable", json={})
    support = _project(db, "Acme", "Support")
    client.post(f"/api/projects/{support}/disable", json={})
    start = client.post("/api/timers/start", json={"project_id": support})

    assert (again.status_code, again.json()["enabled"]) == (200, False)
    assert (start.status_code, start.json()) == (409, {"detail": "Support is disabled"})


@pytest.mark.postgres
def test_a_project_whose_timer_runs_is_not_disabled(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    build = _project(db, "Acme", "Build")
    db.start_timer(build)

    response = client.post(f"/api/projects/{build}/disable", json={})

    assert (response.status_code, response.json()) == (
        409, {"detail": "A timer runs on Build. Stop it first."})
    assert _enabled(db, "Acme")["Build"] is True
    assert [t.project_name for t in db.get_running_timer_rows()] == ["Build"]  # still running


@pytest.mark.postgres
def test_a_timer_on_another_project_does_not_hold_a_project_back(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    db.start_timer(_project(db, "Acme", "Build"))

    response = client.post(f"/api/projects/{_project(db, 'Acme', 'Support')}/disable", json={})

    assert response.status_code == 200
    assert _cards(client)["Acme"] == ["Build"]


@pytest.mark.postgres
def test_a_project_it_cannot_find_is_404(client, app_db, tmp_path):
    _seed(_data_layer(1, tmp_path))

    response = client.post("/api/projects/999999/disable", json={})

    assert (response.status_code, response.json()) == (404, {"detail": "No such project"})


@pytest.mark.postgres
def test_a_repeated_project_disable_with_the_same_request_id_counts_once(client, app_db,
                                                                         tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    support = _project(db, "Acme", "Support")
    body = {"request_id": "3c2b1a0f-9e8d-4c7b-a6f5-e4d3c2b1a0f9"}

    first = client.post(f"/api/projects/{support}/disable", json=body)
    db.enable_project("Acme", "Support")  # enabled again on NiceGUI's Data Input page
    again = client.post(f"/api/projects/{support}/disable", json=body)

    assert (first.status_code, again.status_code) == (200, 200)
    assert again.json() == first.json()  # the first answer...
    assert _enabled(db, "Acme")["Support"] is True  # ...and nothing disabled again
    assert client.post(f"/api/projects/{support}/disable", json={}).status_code == 200
    assert _enabled(db, "Acme")["Support"] is False


@pytest.mark.postgres
@pytest.mark.parametrize("request_id", ["", "x" * 101])
def test_a_project_disable_with_a_bad_request_id_is_422(client, app_db, tmp_path, request_id):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.post(f"/api/projects/{_project(db, 'Acme', 'Build')}/disable",
                           json={"request_id": request_id})

    assert response.status_code == 422
    assert _enabled(db, "Acme")["Build"] is True


# ── POST /api/customers/{id}/disable ────────────────────────────────────────


@pytest.mark.postgres
def test_a_disable_takes_the_customer_off_and_restarts_the_tracker_connection(
        client, app_db, restarts, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")

    response = client.post(f"/api/customers/{acme}/disable", json={})

    assert (response.status_code, response.json()) == (
        200, {"id": acme, "name": "Acme", "enabled": False})
    assert _cards(client) == {"Globex": ["Ops"]}
    assert "Acme" in set(db.get_disabled_customer_names()["customer_name"])
    # Its projects keep their own state: enabling the customer again brings them back.
    assert _enabled(db, "Acme") == {"Build": True, "Old": False, "Support": True}
    assert restarts == [1]


@pytest.mark.postgres
@pytest.mark.parametrize("running_on", ["Build", "Old"])
def test_a_customer_with_a_timer_on_any_of_its_projects_is_not_disabled(
        client, app_db, restarts, tmp_path, running_on):
    """Old's timer started before Old was disabled: NiceGUI's disable does not
    check (decision 36 leaves it so)."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    if running_on == "Old":
        db.enable_project("Acme", "Old")
    db.start_timer(_project(db, "Acme", running_on))
    if running_on == "Old":
        db.disable_project("Acme", "Old")

    response = client.post(f"/api/customers/{_customer(db, 'Acme')}/disable", json={})

    assert (response.status_code, response.json()) == (
        409, {"detail": f"A timer runs on {running_on}. Stop it first."})
    assert "Acme" in _cards(client)
    assert restarts == []


@pytest.mark.postgres
def test_a_timer_on_another_customer_does_not_hold_a_customer_back(client, app_db, restarts,
                                                                   tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    db.start_timer(_project(db, "Globex", "Ops"))

    response = client.post(f"/api/customers/{_customer(db, 'Acme')}/disable", json={})

    assert response.status_code == 200
    assert _cards(client) == {"Globex": ["Ops"]}
    assert restarts == [1]


@pytest.mark.postgres
def test_a_customer_it_cannot_find_is_404_and_restarts_nothing(client, app_db, restarts,
                                                               tmp_path):
    _seed(_data_layer(1, tmp_path))

    response = client.post("/api/customers/999999/disable", json={})

    assert (response.status_code, response.json()) == (404, {"detail": "No such customer"})
    assert restarts == []


@pytest.mark.postgres
def test_a_repeated_customer_disable_with_the_same_request_id_counts_once(
        client, app_db, restarts, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")
    body = {"request_id": "8a7b6c5d-4e3f-4a2b-9c1d-0e9f8a7b6c5d"}

    first = client.post(f"/api/customers/{acme}/disable", json=body)
    db.enable_customer("Acme")
    again = client.post(f"/api/customers/{acme}/disable", json=body)

    assert (first.status_code, again.status_code) == (200, 200)
    assert again.json() == first.json()
    assert "Acme" in _cards(client)  # not disabled again
    assert restarts == [1]  # and restarted once


# ── Enabled again (spec next-ui-build-3, ticket 04) ─────────────────────────


@pytest.mark.postgres
def test_a_disabled_project_is_enabled_again_as_it_was(client, app_db, restarts, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    support = _project(db, "Acme", "Support")
    db.insert_manual_time_row(_customer(db, "Acme"), support, "2026-03-02 09:00",
                              "2026-03-02 10:00")
    client.post(f"/api/projects/{support}/disable", json={})

    response = client.post(f"/api/projects/{support}/enable", json={})

    assert (response.status_code, response.json()["enabled"]) == (200, True)
    assert _cards(client)["Acme"] == ["Build", "Support"]
    assert len(db.finished_entries(support, date(2026, 3, 2), date(2026, 3, 2))) == 1  # its time
    assert client.post(f"/api/projects/{support}/disable", json={}).status_code == 200
    assert restarts == []  # a project's enable restarts no tracker connection


@pytest.mark.postgres
def test_a_disabled_customer_is_enabled_again_with_its_projects_as_they_were(
        client, app_db, restarts, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")
    client.post(f"/api/customers/{acme}/disable", json={})

    response = client.post(f"/api/customers/{acme}/enable", json={})

    assert response.status_code == 200
    assert _cards(client)["Acme"] == ["Build", "Support"]  # Old stays disabled
    assert _enabled(db, "Acme") == {"Build": True, "Old": False, "Support": True}
    assert restarts == [1, 1]  # the disable's and the enable's


# ── Each user's own ─────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_another_users_project_and_customer_are_not_found(client, app_db, hosted, restarts,
                                                          tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    ada = {ACCESS_HEADER: token(sub=ADA)}

    project = client.post(f"/api/projects/{_project(db, 'Acme', 'Build')}/disable", headers=ada,
                          json={})
    customer = client.post(f"/api/customers/{_customer(db, 'Acme')}/disable", headers=ada,
                           json={})

    assert (project.status_code, project.json()) == (404, {"detail": "No such project"})
    assert (customer.status_code, customer.json()) == (404, {"detail": "No such customer"})
    assert _enabled(db, "Acme") == {"Build": True, "Old": False, "Support": True}
    assert "Acme" in set(db.get_current_customer_names()["customer_name"])
    assert restarts == []


@pytest.mark.postgres
def test_each_user_disables_their_own_and_their_request_ids_are_theirs(
        client, app_db, hosted, restarts, tmp_path):
    ada = {ACCESS_HEADER: token(sub=ADA)}
    bob = {ACCESS_HEADER: token(sub=BOB, email="bob@example.com")}
    her_key = client.get("/api/me", headers=ada).json()["user_key"]
    his_key = client.get("/api/me", headers=bob).json()["user_key"]
    hers, his = _data_layer(her_key, tmp_path), _data_layer(his_key, tmp_path)
    for db in (hers, his):
        db.insert_customer("Acme", "2026-01-01", 500)
        db.insert_customer("Globex", "2026-01-01", 500)
    same = "5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a"

    first = client.post(f"/api/customers/{_customer(hers, 'Acme')}/disable", headers=ada,
                        json={"request_id": same})
    second = client.post(f"/api/customers/{_customer(his, 'Globex')}/disable", headers=bob,
                         json={"request_id": same})

    assert (first.status_code, second.status_code) == (200, 200)
    assert second.json()["name"] == "Globex"  # not Ada's answer
    assert list(_cards(client, **ada)) == ["Globex"]
    assert list(_cards(client, **bob)) == ["Acme"]
    assert restarts == [her_key, his_key]  # each their own connection


@pytest.mark.postgres
def test_cross_site_disables_are_refused(client, app_db, restarts, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    cross = {"Sec-Fetch-Site": "cross-site"}

    project = client.post(f"/api/projects/{_project(db, 'Acme', 'Build')}/disable",
                          headers=cross, json={})
    customer = client.post(f"/api/customers/{_customer(db, 'Acme')}/disable", headers=cross,
                           json={})

    assert (project.status_code, customer.status_code) == (403, 403)
    assert _cards(client)["Acme"] == ["Build", "Support"]
    assert restarts == []


def test_the_disable_routes_need_a_sign_in(client, hosted, restarts):
    for response in (client.post("/api/projects/1/disable", json={}),
                     client.post("/api/customers/1/disable", json={})):
        assert response.status_code == 401
        assert response.json() == {"detail": "Not signed in"}
    assert restarts == []


# ── The data layer ──────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_niceguis_disable_project_and_customer_are_as_they_were(app_db, tmp_path):
    """The new rule is in disable_idle_project and disable_idle_customer
    (spec C5, decision 36): NiceGUI's disables still go through while a timer
    runs."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    db.start_timer(_project(db, "Acme", "Build"))

    db.disable_project("Acme", "Build")
    db.disable_customer("Acme")

    assert _enabled(db, "Acme")["Build"] is False
    assert "Acme" in set(db.get_disabled_customer_names()["customer_name"])
