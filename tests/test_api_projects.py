"""The project form's routes (spec next-ui-build-2, ticket 02): GET
/api/projects (a customer's projects, enabled or not), POST /api/projects
(add, or enable a disabled one of that name again; an enabled one's name is a
409) and PUT /api/projects/{id} (rename, set or clear the default work item;
another project's name is a 409), and POST /api/projects/{id}/enable (spec
next-ui-build-3, ticket 04: Add project's list and the card ⋮'s "Enable a
project"; an enabled one answers as it is, a disabled customer's is a 409),
with request ids that make a repeat count once, per user, and row-level
security: another user's customer or project is not found.

The app is put together as main.py does it (main.install_routes) on a plain
FastAPI app; its users live on throwaway databases of the dev Postgres, hosted
ones carrying simulated Access tokens (tests/_access.py).
"""

import logging

import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, BOB, CONFIG, token, verifier
from src import api, auth
from src import globals as wt_globals
from src.api import routes_projects
from src.api.requests import RequestIds
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app


class _App(FastAPI):
    """The app as NiceGUI gives it: FastAPI plus on_startup (the heartbeat's)."""

    def on_startup(self, handler):
        self.startup = handler


@pytest.fixture
def client(monkeypatch) -> TestClient:
    """The app as main.py sets it up, with the switch on, and no request ids
    kept from another test."""
    monkeypatch.setenv(api.SWITCH, "1")
    monkeypatch.setattr(routes_projects, "REQUESTS", RequestIds())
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
    """Acme with Build (work item 4812) and Support, and Old, disabled; Globex
    with Ops; Initech, disabled."""
    db.insert_customer("Acme", "2025-01-01", 1000)
    db.insert_project("Acme", "Build", git_id=4812)
    db.insert_project("Acme", "Support")
    db.insert_project("Acme", "Old", git_id=77)
    db.disable_project("Acme", "Old")
    db.insert_customer("Globex", "2025-01-01", 120, currency="EUR")
    db.insert_project("Globex", "Ops")
    db.insert_customer("Initech", "2025-01-01", 900)
    db.disable_customer("Initech")


def _customer(db, name: str) -> int:
    df = db.get_data_input_list()
    return int(df[df.customer_name == name].iloc[0].customer_id)


def _projects(db, customer: str) -> dict[str, tuple[int, bool, int | None]]:
    """{name: (key, enabled, default work item)} of the customer's projects."""
    return {p.project_name: (p.project_id, p.enabled, p.work_item_id)
            for p in db.get_customer_projects(_customer(db, customer))}


def _card(client, customer: str, **headers) -> list[str]:
    """The names on the customer's card in the Time Tracker."""
    view = client.get("/api/time", params={"span": "Day"}, headers=headers).json()
    return next([p["name"] for p in c["projects"]] for c in view["customers"]
                if c["name"] == customer)


# ── GET /api/projects ───────────────────────────────────────────────────────


@pytest.mark.postgres
def test_a_customers_projects_enabled_or_not_with_their_work_items(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")
    ids = {name: key for name, (key, _, _) in _projects(db, "Acme").items()}

    response = client.get("/api/projects", params={"customer_id": acme})

    assert response.status_code == 200
    assert response.json() == {"projects": [
        {"id": ids["Build"], "customer_id": acme, "name": "Build", "enabled": True,
         "work_item_id": 4812},
        {"id": ids["Old"], "customer_id": acme, "name": "Old", "enabled": False,
         "work_item_id": 77},
        {"id": ids["Support"], "customer_id": acme, "name": "Support", "enabled": True,
         "work_item_id": None},
    ]}  # the user's order, here by name: none is sorted yet


@pytest.mark.postgres
def test_a_customer_without_projects_has_none_and_one_it_cannot_find_is_404(client, app_db,
                                                                            tmp_path):
    db = _data_layer(1, tmp_path)
    db.insert_customer("Umbrella", "2025-01-01", 500)

    assert client.get("/api/projects", params={"customer_id": _customer(db, "Umbrella")}
                      ).json() == {"projects": []}
    missing = client.get("/api/projects", params={"customer_id": 999_999})
    assert (missing.status_code, missing.json()) == (404, {"detail": "No such customer"})


# ── POST /api/projects ──────────────────────────────────────────────────────


@pytest.mark.postgres
def test_an_add_makes_the_project_with_its_work_item(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.post("/api/projects", json={
        "customer_id": _customer(db, "Acme"), "name": "  Migration ", "work_item_id": 1207})

    assert response.status_code == 201
    added = response.json()
    assert added == {"id": added["id"], "enabled_again": False}
    assert _projects(db, "Acme")["Migration"] == (added["id"], True, 1207)  # the name trimmed
    assert "Migration" in _card(client, "Acme")


@pytest.mark.postgres
def test_an_add_without_a_work_item_has_none(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.post("/api/projects", json={"customer_id": _customer(db, "Globex"),
                                                  "name": "Audit"})

    assert response.status_code == 201
    assert _projects(db, "Globex")["Audit"] == (response.json()["id"], True, None)


@pytest.mark.postgres
def test_a_disabled_projects_name_enables_it_again_with_its_own_work_item(client, app_db,
                                                                          tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    old, _, _ = _projects(db, "Acme")["Old"]

    response = client.post("/api/projects", json={
        "customer_id": _customer(db, "Acme"), "name": "Old", "work_item_id": 5})

    assert (response.status_code, response.json()) == (201, {"id": old, "enabled_again": True})
    assert _projects(db, "Acme")["Old"] == (old, True, 77)  # as it was, not 5
    assert len(_projects(db, "Acme")) == 3  # none added
    assert "Old" in _card(client, "Acme")


@pytest.mark.postgres
def test_an_enabled_projects_name_is_refused(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    before = _projects(db, "Acme")

    response = client.post("/api/projects", json={"customer_id": _customer(db, "Acme"),
                                                  "name": "Build", "work_item_id": 9})

    assert (response.status_code, response.json()) == (409, {"detail": "Build already exists"})
    assert _projects(db, "Acme") == before


@pytest.mark.postgres
def test_the_same_name_on_another_customer_is_another_project(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.post("/api/projects", json={"customer_id": _customer(db, "Globex"),
                                                  "name": "Build"})

    assert response.status_code == 201
    assert "Build" in _projects(db, "Globex")


@pytest.mark.postgres
def test_an_add_to_a_disabled_customer_is_refused_and_to_one_it_cannot_find_is_404(
        client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    disabled = client.post("/api/projects", json={"customer_id": _customer(db, "Initech"),
                                                  "name": "Reports"})
    missing = client.post("/api/projects", json={"customer_id": 999_999, "name": "Reports"})

    assert (disabled.status_code, disabled.json()) == (409, {"detail": "Initech is disabled"})
    assert (missing.status_code, missing.json()) == (404, {"detail": "No such customer"})
    assert _projects(db, "Initech") == {}


@pytest.mark.postgres
@pytest.mark.parametrize("body", [
    {"name": ""}, {"name": "   "}, {"name": "X", "work_item_id": 0},
    {"name": "X", "work_item_id": -3}, {"name": "X", "work_item_id": 2**63},
    {"name": "X", "work_item_id": "abc"},
])
def test_an_add_with_a_bad_value_is_422(client, app_db, tmp_path, body):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.post("/api/projects", json={"customer_id": _customer(db, "Acme"), **body})

    assert response.status_code == 422
    assert len(_projects(db, "Acme")) == 3


@pytest.mark.postgres
def test_a_repeated_add_with_the_same_request_id_counts_once(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    body = {"customer_id": _customer(db, "Acme"), "name": "Migration",
            "request_id": "6f1e0c2a-1b3d-4e5f-8a9b-0c1d2e3f4a5b"}

    first = client.post("/api/projects", json=body)
    again = client.post("/api/projects", json=body)

    assert (first.status_code, again.status_code) == (201, 201)
    assert again.json() == first.json()  # the first answer, not "Migration already exists"
    assert client.post("/api/projects", json={**body, "request_id": None}).status_code == 409
    assert list(_projects(db, "Acme")).count("Migration") == 1


# ── PUT /api/projects/{id} ──────────────────────────────────────────────────


@pytest.mark.postgres
def test_an_update_renames_the_project_and_sets_its_work_item(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")
    support, _, _ = _projects(db, "Acme")["Support"]

    response = client.put(f"/api/projects/{support}",
                          json={"name": " Helpdesk ", "work_item_id": 3301})

    assert response.status_code == 200
    assert response.json() == {"id": support, "customer_id": acme, "name": "Helpdesk",
                               "enabled": True, "work_item_id": 3301}
    assert _projects(db, "Acme")["Helpdesk"] == (support, True, 3301)
    assert "Support" not in _projects(db, "Acme")
    assert _card(client, "Acme") == ["Build", "Helpdesk"]


@pytest.mark.postgres
def test_an_update_with_null_clears_the_work_item(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    build, _, _ = _projects(db, "Acme")["Build"]

    response = client.put(f"/api/projects/{build}", json={"name": "Build", "work_item_id": None})

    assert response.status_code == 200
    assert response.json()["work_item_id"] is None
    assert _projects(db, "Acme")["Build"] == (build, True, None)


@pytest.mark.postgres
def test_an_update_keeping_the_name_changes_only_the_work_item(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    build, _, _ = _projects(db, "Acme")["Build"]

    response = client.put(f"/api/projects/{build}", json={"name": "Build", "work_item_id": 99})

    assert response.status_code == 200
    assert _projects(db, "Acme")["Build"] == (build, True, 99)


@pytest.mark.postgres
def test_an_update_needs_the_work_item_said_null_to_clear_it(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    build, _, _ = _projects(db, "Acme")["Build"]

    response = client.put(f"/api/projects/{build}", json={"name": "Build"})

    assert response.status_code == 422
    assert _projects(db, "Acme")["Build"] == (build, True, 4812)


@pytest.mark.postgres
@pytest.mark.parametrize("name, detail", [
    ("Support", "Support already exists"),
    ("Old", "A disabled project of Acme is named Old"),
])
def test_another_projects_name_is_refused(client, app_db, tmp_path, name, detail):
    db = _data_layer(1, tmp_path)
    _seed(db)
    before = _projects(db, "Acme")
    build, _, _ = before["Build"]

    response = client.put(f"/api/projects/{build}", json={"name": name, "work_item_id": None})

    assert (response.status_code, response.json()) == (409, {"detail": detail})
    assert _projects(db, "Acme") == before


@pytest.mark.postgres
def test_another_customers_project_name_is_free(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    ops, _, _ = _projects(db, "Globex")["Ops"]

    response = client.put(f"/api/projects/{ops}", json={"name": "Build", "work_item_id": None})

    assert response.status_code == 200
    assert "Build" in _projects(db, "Globex")


@pytest.mark.postgres
@pytest.mark.parametrize("body", [
    {"name": "", "work_item_id": None}, {"name": "  ", "work_item_id": None},
    {"name": "X", "work_item_id": 0}, {"name": "X", "work_item_id": -1},
])
def test_an_update_with_a_bad_value_is_422(client, app_db, tmp_path, body):
    db = _data_layer(1, tmp_path)
    _seed(db)
    before = _projects(db, "Acme")

    response = client.put(f"/api/projects/{before['Build'][0]}", json=body)

    assert response.status_code == 422
    assert _projects(db, "Acme") == before


@pytest.mark.postgres
def test_an_update_of_a_project_it_cannot_find_is_404(client, app_db, tmp_path):
    _seed(_data_layer(1, tmp_path))

    response = client.put("/api/projects/999999", json={"name": "X", "work_item_id": None})

    assert (response.status_code, response.json()) == (404, {"detail": "No such project"})


@pytest.mark.postgres
def test_a_repeated_update_with_the_same_request_id_counts_once(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    build, _, _ = _projects(db, "Acme")["Build"]
    body = {"name": "Platform", "work_item_id": 1,
            "request_id": "a5b4c3d2-e1f0-4a1b-9c8d-7e6f5a4b3c2d"}

    first = client.put(f"/api/projects/{build}", json=body)
    client.put(f"/api/projects/{build}", json={"name": "Core", "work_item_id": 2})
    again = client.put(f"/api/projects/{build}", json=body)

    assert (first.status_code, again.status_code) == (200, 200)
    assert again.json() == first.json()  # the first answer...
    assert _projects(db, "Acme")["Core"] == (build, True, 2)  # ...and nothing changed again


# ── POST /api/projects/{id}/enable ──────────────────────────────────────────


@pytest.mark.postgres
def test_an_enable_brings_a_disabled_project_back_with_its_work_item(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")
    old, _, _ = _projects(db, "Acme")["Old"]
    assert "Old" not in _card(client, "Acme")

    response = client.post(f"/api/projects/{old}/enable", json={})

    assert (response.status_code, response.json()) == (200, {
        "id": old, "customer_id": acme, "name": "Old", "enabled": True, "work_item_id": 77})
    assert _projects(db, "Acme")["Old"] == (old, True, 77)
    assert _card(client, "Acme") == ["Build", "Old", "Support"]


@pytest.mark.postgres
def test_an_enabled_project_answers_as_it_is(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    before = _projects(db, "Acme")
    build, _, _ = before["Build"]

    response = client.post(f"/api/projects/{build}/enable", json={})

    assert response.status_code == 200
    assert response.json() == {"id": build, "customer_id": _customer(db, "Acme"),
                               "name": "Build", "enabled": True, "work_item_id": 4812}
    assert _projects(db, "Acme") == before


@pytest.mark.postgres
def test_an_enable_of_a_disabled_customers_project_is_refused(client, app_db, tmp_path):
    """As an add to a disabled customer is, and as NiceGUI's enable_project
    changes nothing then: the project would stay off the Time Tracker."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    db.enable_customer("Initech")
    db.insert_project("Initech", "Reports")
    db.disable_project("Initech", "Reports")
    db.disable_customer("Initech")
    reports, _, _ = _projects(db, "Initech")["Reports"]

    response = client.post(f"/api/projects/{reports}/enable", json={})

    assert (response.status_code, response.json()) == (409, {"detail": "Initech is disabled"})
    assert _projects(db, "Initech")["Reports"][1] is False


@pytest.mark.postgres
def test_an_enable_of_a_project_it_cannot_find_is_404(client, app_db, tmp_path):
    _seed(_data_layer(1, tmp_path))

    response = client.post("/api/projects/999999/enable", json={})

    assert (response.status_code, response.json()) == (404, {"detail": "No such project"})


@pytest.mark.postgres
def test_a_repeated_enable_with_the_same_request_id_counts_once(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    old, _, _ = _projects(db, "Acme")["Old"]
    body = {"request_id": "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a"}

    first = client.post(f"/api/projects/{old}/enable", json=body)
    db.disable_project("Acme", "Old")  # disabled again, on the Data Input page
    again = client.post(f"/api/projects/{old}/enable", json=body)

    assert (first.status_code, again.status_code) == (200, 200)
    assert again.json() == first.json()  # the first answer...
    assert _projects(db, "Acme")["Old"][1] is False  # ...and nothing enabled again
    assert client.post(f"/api/projects/{old}/enable", json={}).status_code == 200
    assert _projects(db, "Acme")["Old"][1] is True


@pytest.mark.postgres
@pytest.mark.parametrize("request_id", ["", "x" * 101])
def test_an_enable_with_a_bad_request_id_is_422(client, app_db, tmp_path, request_id):
    db = _data_layer(1, tmp_path)
    _seed(db)
    old, _, _ = _projects(db, "Acme")["Old"]

    response = client.post(f"/api/projects/{old}/enable", json={"request_id": request_id})

    assert response.status_code == 422
    assert _projects(db, "Acme")["Old"][1] is False


# ── Each user's own ─────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_another_users_customer_and_project_are_not_found(client, app_db, hosted, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")
    build, _, _ = _projects(db, "Acme")["Build"]
    before = _projects(db, "Acme")
    ada = {ACCESS_HEADER: token(sub=ADA)}

    old, _, _ = before["Old"]

    listed = client.get("/api/projects", headers=ada, params={"customer_id": acme})
    added = client.post("/api/projects", headers=ada, json={"customer_id": acme, "name": "X"})
    updated = client.put(f"/api/projects/{build}", headers=ada,
                         json={"name": "X", "work_item_id": None})
    enabled = client.post(f"/api/projects/{old}/enable", headers=ada, json={})

    assert (listed.status_code, listed.json()) == (404, {"detail": "No such customer"})
    assert (added.status_code, added.json()) == (404, {"detail": "No such customer"})
    assert (updated.status_code, updated.json()) == (404, {"detail": "No such project"})
    assert (enabled.status_code, enabled.json()) == (404, {"detail": "No such project"})
    assert _projects(db, "Acme") == before  # Old still disabled


@pytest.mark.postgres
def test_each_user_adds_to_their_own_customers_and_their_request_ids_are_theirs(
        client, app_db, hosted, tmp_path):
    ada = {ACCESS_HEADER: token(sub=ADA)}
    bob = {ACCESS_HEADER: token(sub=BOB, email="bob@example.com")}
    hers = _data_layer(client.get("/api/me", headers=ada).json()["user_key"], tmp_path)
    his = _data_layer(client.get("/api/me", headers=bob).json()["user_key"], tmp_path)
    hers.insert_customer("Acme", "2026-01-01", 500)
    his.insert_customer("Acme", "2026-01-01", 700)
    same = "0b8e5c1a-7d2f-4e3a-9b6c-1d0e2f3a4b5c"

    first = client.post("/api/projects", headers=ada, json={
        "customer_id": _customer(hers, "Acme"), "name": "Design", "request_id": same})
    second = client.post("/api/projects", headers=bob, json={
        "customer_id": _customer(his, "Acme"), "name": "Reports", "request_id": same})

    assert (first.status_code, second.status_code) == (201, 201)
    assert second.json()["id"] != first.json()["id"]  # not Ada's answer
    assert list(_projects(hers, "Acme")) == ["Design"]
    assert list(_projects(his, "Acme")) == ["Reports"]
    assert _card(client, "Acme", **ada) == ["Design"]


@pytest.mark.postgres
def test_each_user_enables_their_own_and_their_request_ids_are_theirs(
        client, app_db, hosted, tmp_path):
    ada = {ACCESS_HEADER: token(sub=ADA)}
    bob = {ACCESS_HEADER: token(sub=BOB, email="bob@example.com")}
    hers = _data_layer(client.get("/api/me", headers=ada).json()["user_key"], tmp_path)
    his = _data_layer(client.get("/api/me", headers=bob).json()["user_key"], tmp_path)
    for db, project in ((hers, "Design"), (his, "Reports")):
        db.insert_customer("Acme", "2026-01-01", 500)
        db.insert_project("Acme", project)
        db.disable_project("Acme", project)
    same = "2e1d0c9b-8a7f-4e6d-9c5b-4a3f2e1d0c9b"

    first = client.post(f"/api/projects/{_projects(hers, 'Acme')['Design'][0]}/enable",
                        headers=ada, json={"request_id": same})
    second = client.post(f"/api/projects/{_projects(his, 'Acme')['Reports'][0]}/enable",
                         headers=bob, json={"request_id": same})

    assert (first.status_code, second.status_code) == (200, 200)
    assert second.json()["name"] == "Reports"  # not Ada's answer
    assert _card(client, "Acme", **ada) == ["Design"]
    assert _card(client, "Acme", **bob) == ["Reports"]


@pytest.mark.postgres
def test_cross_site_writes_are_refused(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    before = _projects(db, "Acme")
    cross = {"Sec-Fetch-Site": "cross-site"}

    added = client.post("/api/projects", headers=cross,
                        json={"customer_id": _customer(db, "Acme"), "name": "X"})
    updated = client.put(f"/api/projects/{before['Build'][0]}", headers=cross,
                         json={"name": "X", "work_item_id": None})
    enabled = client.post(f"/api/projects/{before['Old'][0]}/enable", headers=cross, json={})

    assert (added.status_code, updated.status_code, enabled.status_code) == (403, 403, 403)
    assert _projects(db, "Acme") == before


def test_the_project_routes_need_a_sign_in(client, hosted):
    for response in (client.get("/api/projects", params={"customer_id": 1}),
                     client.post("/api/projects", json={"customer_id": 1, "name": "X"}),
                     client.put("/api/projects/1", json={"name": "X", "work_item_id": None}),
                     client.post("/api/projects/1/enable", json={})):
        assert response.status_code == 401
        assert response.json() == {"detail": "Not signed in"}


# ── The data layer ──────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_niceguis_insert_and_update_project_are_as_they_were(app_db, tmp_path):
    """The new rules are in add_project and change_project (spec C5): NiceGUI's
    update_project still leaves the work item on None and clears it on 0."""
    db = _data_layer(1, tmp_path)
    _seed(db)

    db.update_project("Acme", "Build", "Build", None)
    assert _projects(db, "Acme")["Build"][2] == 4812
    db.update_project("Acme", "Build", "Build", 0)
    assert _projects(db, "Acme")["Build"][2] is None
    assert db.insert_project("Acme", "Old") is True  # enabled again, as add_project


@pytest.mark.postgres
def test_niceguis_enable_project_is_as_it_was(app_db, tmp_path):
    """The new rules are in enable_project_again (spec next-ui-build-3 C4):
    NiceGUI's enable_project still goes by names, and still changes nothing
    for a disabled customer's project."""
    db = _data_layer(1, tmp_path)
    _seed(db)

    db.enable_project("Acme", "Old")
    assert _projects(db, "Acme")["Old"][1] is True

    db.enable_customer("Initech")
    db.insert_project("Initech", "Reports")
    db.disable_project("Initech", "Reports")
    db.disable_customer("Initech")
    db.enable_project("Initech", "Reports")
    assert _projects(db, "Initech")["Reports"][1] is False
