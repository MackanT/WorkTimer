"""The customer form's routes (spec next-ui-build-2, ticket 04; decisions 31
and 32): GET /api/customers (every customer, enabled or not), GET
/api/customers/{id} (the form's customer), POST /api/customers (add, in SEK;
any existing name a 409), PUT /api/customers/{id} (rename and settings, the
colour left out kept as stored; another customer's name a 409, also one a
racing save took), POST /api/customers/{id}/enable, and the
tracker section's GET /api/trackers and GET /api/trackers/{name}/projects
(C7: a ready engine's projects, else those the customers on the tracker use;
never connecting).

The user's tracker connection restarts after an add with a tracker, an
update that touches it and an enable (C8), and not otherwise; request ids
make a repeat count once, per user; row-level security makes another user's
customer not found. NiceGUI's insert_customer is as it was (C5). A rename
carries the customer's contacts, assignees and default assignee to the new
name in the signed-in user's devops_contacts.yml (spec next-ui-build-8 D3);
a refused one moves nothing, and a new name with contacts of its own keeps
them, with a warning.

The app is put together as main.py does it (main.install_routes) on a plain
FastAPI app; its users live on throwaway databases of the dev Postgres, hosted
ones carrying simulated Access tokens (tests/_access.py). The tracker restart
itself is tests/test_tracker_startup.py's: here it is only counted.
"""

import logging
import threading
import time
from datetime import date

import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, BOB, CONFIG, token, verifier
from src import api, auth
from src import globals as wt_globals
from src import work_item_settings as wis
from src.api import routes_customers
from src.api.requests import RequestIds
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app

ACME_EXISTS = "Acme already exists. To change its rate, use Update customer in its menu."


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
    """The app as main.py sets it up, with the switch on, no tracker engine
    and no request ids kept from another test."""
    monkeypatch.setenv(api.SWITCH, "1")
    monkeypatch.setattr(routes_customers, "REQUESTS", RequestIds())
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


class _Engine:
    """A ready tracker engine: the projects its connections list, per customer."""

    def __init__(self, listed: dict):
        self.listed = listed

    def get_available_projects(self) -> dict:
        return self.listed

    def stop_scheduled_updates(self):
        pass


def _data_layer(user_key: int, tmp_path):
    """The user's shared data layer, the one the API and their tabs use."""
    return wt_globals.QueryEngine(str(tmp_path / "data" / "worktimer.db"),
                                  logging.getLogger("worktimer.tests"), user_key=user_key).db


def _seed(db) -> None:
    """Trackers Board (Azure DevOps), Demo board and Jira (no tokens: never
    connected here). Acme on Board (main Web, more Shared and Infra; a raise
    from 2026-06-01), Globex in EUR without a tracker, Initech on Board too
    (main Data), and Old, disabled, on Board (main Legacy)."""
    db.insert_tracker("Board", "devops", org_url="https://dev.azure.com/acme")
    db.insert_tracker("Demo board", "demo", org_url="https://demo.invalid")
    db.insert_tracker("Jira", "jira", org_url="https://acme.atlassian.net")
    db.insert_customer("Acme", "2025-01-01", 1000, tracker_name="Board", tracker_project="Web",
                       color="#38BDF8", expected_work_pct=40)
    db.update_customer("Acme", "Acme", extra_tracker_projects=["Shared", "Infra"])
    db.insert_customer("Acme", "2026-06-01", 1100)
    db.insert_project("Acme", "Build")
    db.insert_customer("Globex", "2025-01-01", 120, currency="EUR")
    db.insert_project("Globex", "Ops")
    db.insert_customer("Initech", "2025-01-01", 900, tracker_name="Board",
                       tracker_project="Data")
    db.insert_customer("Old", "2025-01-01", 700, tracker_name="Board", tracker_project="Legacy",
                       color="#a3e635")
    db.disable_customer("Old")


def _customer(db, name: str) -> int:
    df = db.get_data_input_list()
    return int(df[df.customer_name == name].iloc[0].customer_id)


def _cards(client, **headers) -> list[str]:
    """The customers on the Time Tracker, in order."""
    view = client.get("/api/time", params={"span": "Day"}, headers=headers).json()
    return [c["name"] for c in view["customers"]]


def _update(db, customer: str, **changes) -> dict:
    """A PUT body: the customer's settings as the form holds them, then
    `changes`. The colour only when `changes` has one, as the form sends it
    only once one is picked."""
    details = db.get_customer_details(_customer(db, customer))
    body = {"name": details.customer_name,
            "expected_work_pct": details.expected_work_pct, "tracker": details.tracker_name,
            "tracker_project": details.tracker_project,
            "extra_tracker_projects": list(details.extra_tracker_projects)}
    return {**body, **changes}


def _store(admin: str, customer: str, **columns) -> None:
    """The customer's `columns` written as given, past the data layer's
    tidying: what NiceGUI's update_customer keeps as typed, or an import
    left. `admin` is the database's admin conninfo (app_db)."""
    import psycopg
    from psycopg import sql

    assignments = sql.SQL(", ").join(sql.SQL("{} = %s").format(sql.Identifier(c))
                                     for c in columns)
    with psycopg.connect(admin) as conn:
        conn.execute(sql.SQL("update customers set {} where customer_name = %s")
                     .format(assignments), (*columns.values(), customer))


def _wait_for_a_lock_wait(admin: str) -> None:
    """Until a statement on the database waits for a lock (for at most 10 s)."""
    import psycopg

    with psycopg.connect(admin, autocommit=True) as conn:
        deadline = time.monotonic() + 10
        while not conn.execute("select exists (select from pg_stat_activity where datname = "
                               "current_database() and wait_event_type = 'Lock')").fetchone()[0]:
            assert time.monotonic() < deadline, "no statement waits for a lock"
            time.sleep(0.05)


def _add(**changes) -> dict:
    """A POST body for Hooli at 950 SEK from 2026-03-01, then `changes`."""
    return {"name": "Hooli", "wage": 950, "valid_from": "2026-03-01", **changes}


# ── GET /api/customers, GET /api/customers/{id} ─────────────────────────────


@pytest.mark.postgres
def test_the_list_holds_every_customer_enabled_or_not_with_its_colour(client, app_db,
                                                                      tmp_path):
    """Each with its colour as a card's dot (GET /api/time), the disabled Old's
    too: Add customer's disabled rows show it (decision 49, Q22)."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    colors = {"Acme": "#38bdf8", "Globex": None, "Initech": None, "Old": "#a3e635"}

    response = client.get("/api/customers")

    assert response.status_code == 200
    assert response.json() == {"customers": [
        {"id": _customer(db, name), "name": name, "enabled": name != "Old",
         "color": colors[name]}
        for name in ("Acme", "Globex", "Initech", "Old")]}


@pytest.mark.postgres
def test_a_stored_colour_that_is_not_a_cards_is_none_in_the_list(client, app_db, tmp_path):
    """As GET /api/time shows it: #rrggbb in lower case, else none (C14)."""
    _seed(_data_layer(1, tmp_path))
    _store(app_db, "Globex", color="teal")
    _store(app_db, "Old", color=" #A3E635 ")

    listed = {c["name"]: c["color"] for c in client.get("/api/customers").json()["customers"]}

    assert (listed["Globex"], listed["Old"]) == (None, "#a3e635")
    view = client.get("/api/time", params={"span": "Day"}).json()
    time_colors = {c["name"]: c["color"] for c in view["customers"]}
    assert listed["Globex"] == time_colors["Globex"]


@pytest.mark.postgres
def test_a_customer_comes_with_its_settings_tracker_and_rate_periods(client, app_db,
                                                                      tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")

    response = client.get(f"/api/customers/{acme}")

    assert response.status_code == 200
    assert response.json() == {
        "id": acme, "name": "Acme", "enabled": True,
        "color": "#38bdf8",  # as a card shows it: lower case (C14)
        "expected_work_pct": 40.0, "currency": "SEK",
        "tracker": "Board", "tracker_project": "Web",
        "extra_tracker_projects": ["Shared", "Infra"],
        "rates": [{"valid_from": "2025-01-01", "valid_to": "2026-05-31", "wage": 1000},
                  {"valid_from": "2026-06-01", "valid_to": None, "wage": 1100}],
    }


@pytest.mark.postgres
def test_a_customer_without_settings_has_nulls_and_a_colour_that_is_not_hex_none(
        client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    db.update_customer("Globex", "Globex", color="red")

    body = client.get(f"/api/customers/{_customer(db, 'Globex')}").json()

    assert {k: body[k] for k in ("color", "expected_work_pct", "currency", "tracker",
                                 "tracker_project", "extra_tracker_projects")} == {
        "color": None, "expected_work_pct": None, "currency": "EUR", "tracker": None,
        "tracker_project": None, "extra_tracker_projects": []}


@pytest.mark.postgres
def test_a_customer_it_cannot_find_is_404(client, app_db, tmp_path):
    _seed(_data_layer(1, tmp_path))

    for response in (client.get("/api/customers/999999"),
                     client.put("/api/customers/999999", json={
                         "name": "X", "color": None, "expected_work_pct": None, "tracker": None,
                         "tracker_project": None, "extra_tracker_projects": []}),
                     client.post("/api/customers/999999/enable", json={})):
        assert (response.status_code, response.json()) == (404, {"detail": "No such customer"})


# ── POST /api/customers ─────────────────────────────────────────────────────


@pytest.mark.postgres
def test_an_add_makes_a_customer_in_sek_with_its_first_rate(client, app_db, restarts, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.post("/api/customers", json=_add(color="#FB7185", expected_work_pct=12.5))

    assert response.status_code == 201
    hooli = _customer(db, "Hooli")
    assert response.json() == {"id": hooli, "name": "Hooli", "enabled": True,
                               "tracker_restarts": False}
    details = client.get(f"/api/customers/{hooli}").json()
    assert details == {
        "id": hooli, "name": "Hooli", "enabled": True, "color": "#fb7185",
        "expected_work_pct": 12.5, "currency": "SEK", "tracker": None, "tracker_project": None,
        "extra_tracker_projects": [],
        "rates": [{"valid_from": "2026-03-01", "valid_to": None, "wage": 950}]}
    assert "Hooli" in _cards(client)  # a card of its own
    assert restarts == []  # no tracker: nothing to restart


@pytest.mark.postgres
def test_an_add_with_a_tracker_keeps_its_project_and_restarts_the_connection(
        client, app_db, restarts, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.post("/api/customers", json=_add(
        tracker="Demo board", tracker_project=" Webshop ",
        extra_tracker_projects=["Data Platform", " Ops ", "Webshop", "Data Platform"]))

    assert (response.status_code, response.json()["tracker_restarts"]) == (201, True)
    details = db.get_customer_details(_customer(db, "Hooli"))
    assert (details.tracker_name, details.tracker_project) == ("Demo board", "Webshop")
    # Each once, without the main one.
    assert details.extra_tracker_projects == ("Data Platform", "Ops")
    assert restarts == [1]


@pytest.mark.postgres
def test_an_add_without_a_tracker_keeps_no_tracker_projects(client, app_db, restarts,
                                                            tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    client.post("/api/customers", json=_add(tracker_project="Web",
                                            extra_tracker_projects=["Shared"]))

    details = db.get_customer_details(_customer(db, "Hooli"))
    assert (details.tracker_project, details.extra_tracker_projects) == (None, ())
    assert restarts == []


@pytest.mark.postgres
def test_an_enabled_customers_name_is_refused_and_its_rate_stays(client, app_db, restarts,
                                                                 tmp_path):
    """insert_customer would have taken it as a raise from that day (decision
    32: a raise goes through Change rate now)."""
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.post("/api/customers", json=_add(name=" Acme ", wage=2000,
                                                        valid_from="2026-09-01"))

    assert (response.status_code, response.json()) == (409, {"detail": ACME_EXISTS})
    rates = db.get_customer_details(_customer(db, "Acme")).rates
    assert [p.wage for p in rates] == [1000, 1100]
    assert restarts == []


@pytest.mark.postgres
def test_a_disabled_customers_name_is_refused_and_it_stays_disabled(client, app_db, restarts,
                                                                    tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.post("/api/customers", json=_add(name="Old"))

    assert (response.status_code, response.json()) == (
        409, {"detail": "Old is disabled. Enable it again instead of adding it."})
    assert db.get_customer_details(_customer(db, "Old")).enabled is False
    assert [c["name"] for c in client.get("/api/customers").json()["customers"]].count("Old") == 1
    assert restarts == []


@pytest.mark.postgres
def test_names_count_as_typed_apart_from_spaces_around_them(client, app_db, tmp_path):
    """The schema's own rule (unique per user, letter case as typed): "acme"
    is not Acme's name, as the project form counts project names."""
    db = _data_layer(1, tmp_path)
    _seed(db)

    assert client.post("/api/customers", json=_add(name="acme")).status_code == 201
    assert "acme" in [c["name"] for c in client.get("/api/customers").json()["customers"]]


@pytest.mark.postgres
@pytest.mark.parametrize("change", [
    {"wage": -1}, {"wage": 10.5}, {"name": "  "}, {"color": "red"}, {"color": "#12345"},
    {"expected_work_pct": -1}, {"expected_work_pct": 1000}, {"valid_from": "someday"},
    {"tracker_project": " "}, {"extra_tracker_projects": [" "]}, {"request_id": ""},
])
def test_an_add_with_a_bad_value_is_422_and_adds_nothing(client, app_db, tmp_path, change):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.post("/api/customers", json=_add(**change))

    assert response.status_code == 422
    assert "Hooli" not in set(db.get_data_input_list()["customer_name"])


@pytest.mark.postgres
def test_an_add_on_a_tracker_the_user_does_not_have_is_422(client, app_db, restarts, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.post("/api/customers", json=_add(tracker="Nowhere"))

    assert (response.status_code, response.json()) == (
        422, {"detail": "No tracker named Nowhere"})
    assert "Hooli" not in set(db.get_data_input_list()["customer_name"])
    assert restarts == []


@pytest.mark.postgres
def test_a_repeated_add_with_the_same_request_id_counts_once(client, app_db, restarts,
                                                             tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    body = _add(tracker="Board", request_id="0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0")

    first = client.post("/api/customers", json=body)
    again = client.post("/api/customers", json=body)

    assert (first.status_code, again.status_code) == (201, 201)  # not "already exists"
    assert again.json() == first.json()
    names = list(db.get_data_input_list()["customer_name"])
    assert names.count("Hooli") == 1
    assert restarts == [1]  # restarted once
    assert client.post("/api/customers", json={**body, "request_id": None}).status_code == 409


# ── POST /api/customers/{id}/enable ─────────────────────────────────────────


@pytest.mark.postgres
def test_an_enable_brings_a_disabled_customer_back_as_it_was(client, app_db, restarts,
                                                             tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    old = _customer(db, "Old")
    before = db.get_customer_details(old)

    response = client.post(f"/api/customers/{old}/enable", json={})

    assert response.status_code == 200
    assert response.json() == {"id": old, "name": "Old", "enabled": True,
                               "tracker_restarts": True}
    after = db.get_customer_details(old)
    assert after.enabled is True
    assert (after.rates, after.color, after.tracker_name, after.tracker_project) == (
        before.rates, before.color, before.tracker_name, before.tracker_project)
    assert "Old" in _cards(client)
    assert restarts == [1]


@pytest.mark.postgres
def test_a_repeated_enable_with_the_same_request_id_counts_once(client, app_db, restarts,
                                                                tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    old = _customer(db, "Old")
    body = {"request_id": "6e5d4c3b-2a19-4807-96f5-e4d3c2b1a0f9"}

    first = client.post(f"/api/customers/{old}/enable", json=body)
    db.disable_customer("Old")  # disabled again on the Data Input page
    again = client.post(f"/api/customers/{old}/enable", json=body)

    assert again.json() == first.json()
    assert "Old" not in _cards(client)  # not enabled again
    assert restarts == [1]


# ── PUT /api/customers/{id} ─────────────────────────────────────────────────


@pytest.mark.postgres
def test_an_update_renames_and_sets_each_setting_and_keeps_currency_and_rates(
        client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    globex = _customer(db, "Globex")
    rates = db.get_customer_details(globex).rates

    response = client.put(f"/api/customers/{globex}", json={
        "name": " Globex Corp ", "color": "#E879F9", "expected_work_pct": 25,
        "tracker": "Jira", "tracker_project": "GLX", "extra_tracker_projects": []})

    assert response.status_code == 200
    assert response.json() == {"id": globex, "name": "Globex Corp", "enabled": True,
                               "tracker_restarts": True, "entries_repriced": 0}
    after = db.get_customer_details(globex)
    assert (after.customer_name, after.color, after.expected_work_pct, after.tracker_name,
            after.tracker_project) == ("Globex Corp", "#e879f9", 25.0, "Jira", "GLX")
    assert (after.currency, after.rates) == ("EUR", rates)


@pytest.mark.postgres
def test_an_update_clears_what_is_null(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")

    client.put(f"/api/customers/{acme}", json=_update(
        db, "Acme", color=None, expected_work_pct=None, tracker=None, tracker_project=None,
        extra_tracker_projects=[]))

    after = db.get_customer_details(acme)
    assert (after.color, after.expected_work_pct, after.tracker_name, after.tracker_project,
            after.extra_tracker_projects) == (None, None, None, None, ())
    assert [p.wage for p in after.rates] == [1000, 1100]


@pytest.mark.postgres
def test_more_tracker_projects_are_kept_each_once_without_the_main_one(client, app_db,
                                                                       tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")

    client.put(f"/api/customers/{acme}", json=_update(
        db, "Acme", tracker_project="Infra",
        extra_tracker_projects=["Shared", "Infra", " Shared ", "Ops"]))

    after = db.get_customer_details(acme)
    assert (after.tracker_project, after.extra_tracker_projects) == ("Infra", ("Shared", "Ops"))


@pytest.mark.postgres
@pytest.mark.parametrize("customer, change, restarted", [
    ("Globex", {"tracker_project": "GLX", "extra_tracker_projects": ["Ops"]}, False),
    ("Acme", {"tracker": None}, True),  # its tracker projects go with it
])
def test_an_update_without_a_tracker_keeps_no_tracker_projects(client, app_db, restarts,
                                                               tmp_path, customer, change,
                                                               restarted):
    """As an add keeps them: without a tracker, the projects sent are not kept."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    key = _customer(db, customer)

    response = client.put(f"/api/customers/{key}", json=_update(db, customer, **change))

    assert (response.status_code, response.json()["tracker_restarts"]) == (200, restarted)
    after = db.get_customer_details(key)
    assert (after.tracker_name, after.tracker_project, after.extra_tracker_projects) == (
        None, None, ())


@pytest.mark.postgres
@pytest.mark.parametrize("change, stored", [
    ({}, "red"),  # left out: the form sends a colour only once one is picked
    ({"color": None}, None),  # None picked
    ({"color": "#FB7185"}, "#fb7185"),  # another colour picked
])
def test_a_colour_left_out_stays_as_stored_also_one_that_is_not_hex(client, app_db, tmp_path,
                                                                    change, stored):
    """A stored "red" shows as no colour (C14), so the form has none to send
    back: a rename leaves it out and the colour stays."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    db.update_customer("Globex", "Globex", color="red")
    globex = _customer(db, "Globex")

    response = client.put(f"/api/customers/{globex}",
                          json=_update(db, "Globex", name="Globex Corp", **change))

    assert response.status_code == 200
    after = db.get_customer_details(globex)
    assert (after.customer_name, after.color) == ("Globex Corp", stored)
    # C14 still decides what is shown: "red" is no colour on the card and in the form.
    shown = None if stored == "red" else stored
    assert client.get(f"/api/customers/{globex}").json()["color"] == shown


@pytest.mark.postgres
def test_an_expected_work_above_100_is_saved_and_kept_by_an_update(client, app_db, tmp_path):
    """0 to 999.99, as the column holds and NiceGUI takes (parity, decision
    28): a customer saved with 120 can be updated."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    db.update_customer("Globex", "Globex", expected_work_pct=120)
    globex = _customer(db, "Globex")

    renamed = client.put(f"/api/customers/{globex}", json=_update(db, "Globex", name="Globex AB"))
    added = client.post("/api/customers", json=_add(expected_work_pct=999.99))
    raised = client.put(f"/api/customers/{globex}",
                        json=_update(db, "Globex AB", expected_work_pct=150.5))

    assert (renamed.status_code, added.status_code, raised.status_code) == (200, 201, 200)
    assert db.get_customer_details(_customer(db, "Hooli")).expected_work_pct == 999.99
    assert db.get_customer_details(globex).expected_work_pct == 150.5
    assert client.get(f"/api/customers/{globex}").json()["expected_work_pct"] == 150.5


@pytest.mark.postgres
@pytest.mark.parametrize("name, detail", [
    ("Globex", "Another customer is named Globex."),
    ("Old", "A disabled customer is named Old."),
])
def test_a_rename_onto_another_customers_name_is_409(client, app_db, restarts, tmp_path,
                                                      name, detail):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")

    response = client.put(f"/api/customers/{acme}", json=_update(db, "Acme", name=name))

    assert (response.status_code, response.json()) == (409, {"detail": detail})
    assert db.get_customer_details(acme).customer_name == "Acme"
    assert restarts == []


@pytest.mark.postgres
def test_a_rename_racing_another_save_of_the_name_is_409(client, app_db, restarts, tmp_path):
    """Another save takes the name after the rename's check and before its
    update: the unique name refuses it, a 409 as the check's would be, and
    nothing of it is saved. Forced here: the other save has not committed
    when the rename checks, so the rename's update waits for it."""
    import psycopg

    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")
    body = _update(db, "Acme", name="Hooli", color="#fbbf24")
    answers = []

    with psycopg.connect(app_db) as other:
        other.execute("insert into customers (fk_user, customer_name) values (1, 'Hooli')")
        rename = threading.Thread(
            target=lambda: answers.append(client.put(f"/api/customers/{acme}", json=body)))
        rename.start()
        _wait_for_a_lock_wait(app_db)  # the rename's update, on the other save's name
        other.commit()
    rename.join(timeout=30)

    assert [(r.status_code, r.json()) for r in answers] == [
        (409, {"detail": "Another customer is named Hooli."})]
    after = db.get_customer_details(acme)
    assert (after.customer_name, after.color) == ("Acme", "#38BDF8")  # rolled back
    assert restarts == []


@pytest.mark.postgres
def test_an_update_keeping_its_own_name_is_no_conflict(client, app_db, restarts, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.put(f"/api/customers/{_customer(db, 'Acme')}",
                          json=_update(db, "Acme", expected_work_pct=50))

    assert (response.status_code, response.json()["tracker_restarts"]) == (200, False)
    assert restarts == []


@pytest.mark.postgres
@pytest.mark.parametrize("customer, change, restarted", [
    # A customer on a tracker: what the connection is made of restarts it...
    ("Acme", {"tracker": "Demo board"}, True),
    ("Acme", {"tracker": None, "tracker_project": None, "extra_tracker_projects": []}, True),
    ("Acme", {"tracker_project": "Shared"}, True),
    ("Acme", {"extra_tracker_projects": ["Shared"]}, True),
    ("Acme", {"extra_tracker_projects": ["Shared", "Infra", "Ops"]}, True),
    ("Acme", {"name": "Acme AB"}, True),  # the connections are per customer name
    # ...the rest does not.
    ("Acme", {}, False),
    ("Acme", {"color": "#fbbf24"}, False),
    ("Acme", {"expected_work_pct": 10}, False),
    ("Acme", {"extra_tracker_projects": ["Shared", "Infra", "Web"]}, False),  # main left out
    # A customer without one: only getting one restarts it.
    ("Globex", {"tracker": "Board", "tracker_project": "GLX"}, True),
    ("Globex", {"name": "Globex Corp"}, False),
    ("Globex", {"tracker_project": "GLX"}, False),
])
def test_an_update_restarts_the_tracker_connection_only_when_it_touches_it(
        client, app_db, restarts, tmp_path, customer, change, restarted):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.put(f"/api/customers/{_customer(db, customer)}",
                          json=_update(db, customer, **change))

    assert response.status_code == 200
    assert response.json()["tracker_restarts"] is restarted
    assert restarts == ([1] if restarted else [])


@pytest.mark.postgres
@pytest.mark.parametrize("stored", [
    {"tracker_project": " Web "},  # NiceGUI's update_customer keeps it as typed
    {"extra_tracker_projects": ["Shared", "Infra", "Shared"]},  # a more one twice
    {"extra_tracker_projects": ["Shared", " Infra ", "Web"]},  # padded, and the main one
])
def test_a_colour_change_on_untidy_stored_tracker_projects_restarts_nothing(
        client, app_db, restarts, tmp_path, stored):
    """The stored ones count as the new ones are stored, so what the form
    sends back for them is no change to the tracker connection."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    _store(app_db, "Acme", **stored)

    response = client.put(f"/api/customers/{_customer(db, 'Acme')}",
                          json=_update(db, "Acme", color="#fbbf24"))

    assert (response.status_code, response.json()["tracker_restarts"]) == (200, False)
    assert restarts == []
    after = db.get_customer_details(_customer(db, "Acme"))
    assert (after.color, after.tracker_project, after.extra_tracker_projects) == (
        "#fbbf24", "Web", ("Shared", "Infra"))  # stored tidy from now on


@pytest.mark.postgres
def test_an_update_on_a_tracker_the_user_does_not_have_is_422(client, app_db, restarts,
                                                              tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")

    response = client.put(f"/api/customers/{acme}",
                          json=_update(db, "Acme", tracker="Nowhere", color=None))

    assert (response.status_code, response.json()) == (
        422, {"detail": "No tracker named Nowhere"})
    after = db.get_customer_details(acme)
    assert (after.tracker_name, after.color) == ("Board", "#38BDF8")  # nothing saved
    assert restarts == []


@pytest.mark.postgres
@pytest.mark.parametrize("change", [
    {"name": ""}, {"color": "blue"}, {"expected_work_pct": 1000},
    {"expected_work_pct": 999.995},  # past the column's 999.99 once rounded to 2 decimals
    {"extra_tracker_projects": [""]}, {"extra_tracker_projects": None},
])
def test_an_update_with_a_bad_value_is_422(client, app_db, tmp_path, change):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.put(f"/api/customers/{_customer(db, 'Acme')}",
                          json=_update(db, "Acme", **change))

    assert response.status_code == 422


@pytest.mark.postgres
def test_an_update_must_say_every_setting(client, app_db, tmp_path):
    """No setting is cleared by leaving it out: the body names each but the
    colour, which stays as stored when left out."""
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.put(f"/api/customers/{_customer(db, 'Acme')}", json={"name": "Acme"})

    assert response.status_code == 422
    assert db.get_customer_details(_customer(db, "Acme")).color == "#38BDF8"


@pytest.mark.postgres
def test_a_repeated_update_with_the_same_request_id_counts_once(client, app_db, restarts,
                                                                tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")
    body = _update(db, "Acme", tracker_project="Shared",
                   request_id="9a8b7c6d-5e4f-4321-a0b9-c8d7e6f5a4b3")

    first = client.put(f"/api/customers/{acme}", json=body)
    db.update_customer("Acme", "Acme", tracker_project="Web")  # changed back elsewhere
    again = client.put(f"/api/customers/{acme}", json=body)

    assert again.json() == first.json()
    assert db.get_customer_details(acme).tracker_project == "Web"  # not changed again
    assert restarts == [1]


# ── A rename carries the contacts (spec next-ui-build-8 D3) ────────────────


def _contacts_of(user_key: int, customer: str) -> wis.Contacts:
    """The customer's contacts, assignees and default in the user's own
    devops_contacts.yml, read fresh."""
    return wis.customer_contacts(core_app.get_config_loader(user_key), customer)


def _give_contacts(user_key: int, customer: str, *people: str) -> None:
    """Each of `people` as the customer's contact and assignee, the first its
    default assignee, in the user's own file."""
    loader = core_app.get_config_loader(user_key)
    wis.add_people(loader, customer, "contacts", people)
    wis.add_people(loader, customer, "assignees", people)
    wis.set_default_assignee(loader, customer, people[0])


@pytest.mark.postgres
def test_a_rename_carries_the_customers_contacts_assignees_and_default(client, app_db,
                                                                       tmp_path, caplog):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _give_contacts(1, "Acme", "ada@acme.test", "bo@acme.test")
    _give_contacts(1, "Globex", "gus@globex.test")
    acme, globex = _contacts_of(1, "Acme"), _contacts_of(1, "Globex")

    response = client.put(f"/api/customers/{_customer(db, 'Acme')}",
                          json=_update(db, "Acme", name=" Acme AB "))

    assert (response.status_code, response.json()["name"]) == (200, "Acme AB")
    assert _contacts_of(1, "Acme AB") == acme  # under the name as stored
    assert _contacts_of(1, "Acme") == wis.Contacts()
    assert _contacts_of(1, "Globex") == globex
    cached = core_app.get_config_loader(1).get("devops_contacts").customers  # NiceGUI's copy
    assert (cached["Acme AB"].default_assignee, "Acme" in cached) == ("ada@acme.test", False)
    assert not [r for r in caplog.records if r.name.startswith("Settings.")]  # no warning


@pytest.mark.postgres
def test_an_update_keeping_the_name_moves_nothing(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _give_contacts(1, "Acme", "ada@acme.test")
    path = core_app.get_config_loader(1).user_path(wis.CONTACTS_FILE)
    before = path.read_text("utf-8")

    response = client.put(f"/api/customers/{_customer(db, 'Acme')}",
                          json=_update(db, "Acme", expected_work_pct=50))

    assert response.status_code == 200
    assert path.read_text("utf-8") == before


@pytest.mark.postgres
@pytest.mark.parametrize("name", ["Globex", "Old"])  # another customer's, enabled or not
def test_a_refused_rename_moves_no_contacts(client, app_db, tmp_path, name):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _give_contacts(1, "Acme", "ada@acme.test")
    path = core_app.get_config_loader(1).user_path(wis.CONTACTS_FILE)
    before = path.read_text("utf-8")

    response = client.put(f"/api/customers/{_customer(db, 'Acme')}",
                          json=_update(db, "Acme", name=name))

    assert response.status_code == 409
    assert path.read_text("utf-8") == before
    assert _contacts_of(1, "Acme").assignees == ("ada@acme.test",)


@pytest.mark.postgres
def test_a_new_name_with_contacts_of_its_own_keeps_them_and_the_rename_is_done(
        client, app_db, tmp_path, caplog):
    """Contacts left under a name no customer has now (Hooli, renamed away
    before): the rename is done, nothing is merged, and the user's log
    says why the contacts stayed."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    _give_contacts(1, "Acme", "ada@acme.test")
    _give_contacts(1, "Hooli", "hal@hooli.test")
    acme, hooli = _contacts_of(1, "Acme"), _contacts_of(1, "Hooli")

    response = client.put(f"/api/customers/{_customer(db, 'Acme')}",
                          json=_update(db, "Acme", name="Hooli"))

    assert (response.status_code, response.json()["name"]) == (200, "Hooli")
    assert (_contacts_of(1, "Hooli"), _contacts_of(1, "Acme")) == (hooli, acme)
    assert [(r.levelno, r.getMessage()) for r in caplog.records
            if r.name == "Settings.user1"] == [
        (logging.WARNING,
         "Customer renamed to 'Hooli', but 'Hooli' has contacts and assignees of its own: they "
         "are kept, and those of 'Acme' stay under 'Acme' in devops_contacts.yml")]


@pytest.mark.postgres
def test_a_rename_moves_the_signed_in_users_own_contacts(client, app_db, hosted, tmp_path):
    ada = {ACCESS_HEADER: token(sub=ADA)}
    her_key = client.get("/api/me", headers=ada).json()["user_key"]
    hers = _data_layer(her_key, tmp_path)
    hers.insert_customer("Acme", "2026-01-01", 500)
    _seed(_data_layer(1, tmp_path))
    _give_contacts(her_key, "Acme", "ada@hers.test")
    _give_contacts(1, "Acme", "ada@acme.test")
    owners = core_app.get_config_loader(1).user_path(wis.CONTACTS_FILE).read_text("utf-8")

    response = client.put(f"/api/customers/{_customer(hers, 'Acme')}", headers=ada,
                          json=_update(hers, "Acme", name="Acme AB"))

    assert response.status_code == 200
    assert _contacts_of(her_key, "Acme AB").assignees == ("ada@hers.test",)
    assert _contacts_of(her_key, "Acme") == wis.Contacts()
    assert core_app.get_config_loader(1).user_path(wis.CONTACTS_FILE).read_text(
        "utf-8") == owners  # user 1's Acme keeps its own


# ── GET /api/trackers, GET /api/trackers/{name}/projects ────────────────────


@pytest.mark.postgres
def test_the_trackers_are_listed_by_name_with_their_type(client, app_db, tmp_path):
    """What the customer form reads; the Trackers drawer's fields beside them
    are tests/test_api_trackers.py's."""
    _seed(_data_layer(1, tmp_path))

    response = client.get("/api/trackers")

    assert response.status_code == 200
    assert [{"name": t["name"], "type": t["type"]} for t in response.json()["trackers"]] == [
        {"name": "Board", "type": "devops"}, {"name": "Demo board", "type": "demo"},
        {"name": "Jira", "type": "jira"}]


@pytest.mark.postgres
def test_without_a_ready_connection_the_projects_are_those_its_customers_use(
        client, app_db, tmp_path):
    """Acme's main and more, Initech's main; not Old's, which is disabled."""
    _seed(_data_layer(1, tmp_path))

    response = client.get("/api/trackers/Board/projects")

    assert response.status_code == 200
    assert response.json() == {"projects": ["Data", "Infra", "Shared", "Web"], "live": False}


@pytest.mark.postgres
def test_a_tracker_no_customer_uses_has_no_projects_yet(client, app_db, tmp_path):
    _seed(_data_layer(1, tmp_path))

    response = client.get("/api/trackers/Jira/projects")

    assert response.json() == {"projects": [], "live": False}


@pytest.mark.postgres
def test_a_ready_connection_lists_the_trackers_projects(client, app_db, tmp_path, monkeypatch):
    """The first of its customers, in the Time Tracker's order, that the
    engine lists projects for: Acme's connection lists none, Initech's does."""
    _seed(_data_layer(1, tmp_path))
    engine = _Engine({"Acme": [], "Initech": ["Data", "Web", "Mobile"],
                      "Globex": ["Not Board's"]})
    monkeypatch.setitem(core_app._tracker_engines, 1, engine)

    live = client.get("/api/trackers/Board/projects").json()
    other = client.get("/api/trackers/Jira/projects").json()

    assert live == {"projects": ["Data", "Web", "Mobile"], "live": True}
    assert other == {"projects": [], "live": False}  # no connection of its customers


@pytest.mark.postgres
def test_the_projects_never_start_a_connection(client, app_db, tmp_path, monkeypatch):
    _seed(_data_layer(1, tmp_path))
    started = []
    monkeypatch.setattr(core_app, "start_tracker_engine_in_background",
                        lambda *args: started.append(args) or True)

    response = client.get("/api/trackers/Board/projects")

    assert response.json()["live"] is False
    assert started == []
    assert core_app.get_tracker_engine(1) is None


@pytest.mark.postgres
def test_a_tracker_name_with_a_slash_or_spaces_is_found(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    db.insert_tracker("Ops / Board", "devops", org_url="https://dev.azure.com/ops")
    db.insert_customer("Acme", "2025-01-01", 1000, tracker_name="Ops / Board",
                       tracker_project="Web")

    response = client.get("/api/trackers/Ops%20%2F%20Board/projects")

    assert (response.status_code, response.json()) == (200, {"projects": ["Web"],
                                                             "live": False})


@pytest.mark.postgres
def test_a_tracker_it_cannot_find_is_404(client, app_db, tmp_path):
    _seed(_data_layer(1, tmp_path))

    response = client.get("/api/trackers/Nowhere/projects")

    assert (response.status_code, response.json()) == (404, {"detail": "No such tracker"})


# ── Each user's own ─────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_another_users_customer_and_tracker_are_not_found(client, app_db, hosted, restarts,
                                                          tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    ada = {ACCESS_HEADER: token(sub=ADA)}
    acme, old = _customer(db, "Acme"), _customer(db, "Old")

    listed = client.get("/api/customers", headers=ada)
    read = client.get(f"/api/customers/{acme}", headers=ada)
    update = client.put(f"/api/customers/{acme}", headers=ada,
                        json=_update(db, "Acme", name="Taken"))
    enable = client.post(f"/api/customers/{old}/enable", headers=ada, json={})
    trackers = client.get("/api/trackers", headers=ada)
    projects = client.get("/api/trackers/Board/projects", headers=ada)

    assert listed.json() == {"customers": []}
    for response in (read, update, enable):
        assert (response.status_code, response.json()) == (404, {"detail": "No such customer"})
    assert trackers.json() == {"trackers": []}
    assert (projects.status_code, projects.json()) == (404, {"detail": "No such tracker"})
    assert db.get_customer_details(acme).customer_name == "Acme"
    assert db.get_customer_details(old).enabled is False
    assert restarts == []


@pytest.mark.postgres
def test_each_user_adds_their_own_names_and_their_request_ids_are_theirs(
        client, app_db, hosted, restarts, tmp_path):
    ada = {ACCESS_HEADER: token(sub=ADA)}
    bob = {ACCESS_HEADER: token(sub=BOB, email="bob@example.com")}
    her_key = client.get("/api/me", headers=ada).json()["user_key"]
    his_key = client.get("/api/me", headers=bob).json()["user_key"]
    _data_layer(her_key, tmp_path).insert_customer("Acme", "2026-01-01", 500)
    same = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"

    hers = client.post("/api/customers", headers=ada,
                       json=_add(name="Hooli", request_id=same))
    his = client.post("/api/customers", headers=bob, json=_add(name="Acme", request_id=same))

    assert (hers.status_code, his.status_code) == (201, 201)  # Acme is only Ada's name
    assert his.json()["name"] == "Acme"  # not Ada's answer
    assert _cards(client, **ada) == ["Acme", "Hooli"]
    assert _cards(client, **bob) == ["Acme"]


@pytest.mark.postgres
def test_cross_site_writes_are_refused(client, app_db, restarts, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    cross = {"Sec-Fetch-Site": "cross-site"}
    acme, old = _customer(db, "Acme"), _customer(db, "Old")

    add = client.post("/api/customers", headers=cross, json=_add())
    update = client.put(f"/api/customers/{acme}", headers=cross,
                        json=_update(db, "Acme", name="Acme AB"))
    enable = client.post(f"/api/customers/{old}/enable", headers=cross, json={})

    assert (add.status_code, update.status_code, enable.status_code) == (403, 403, 403)
    assert _cards(client) == ["Acme", "Globex", "Initech"]
    assert restarts == []


def test_the_customer_and_tracker_routes_need_a_sign_in(client, hosted, restarts):
    for response in (client.get("/api/customers"),
                     client.get("/api/customers/1"),
                     client.post("/api/customers", json=_add()),
                     client.put("/api/customers/1", json={"name": "X"}),
                     client.post("/api/customers/1/enable", json={}),
                     client.get("/api/trackers"),
                     client.get("/api/trackers/Board/projects")):
        assert response.status_code == 401
        assert response.json() == {"detail": "Not signed in"}
    assert restarts == []


# ── The data layer ──────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_niceguis_insert_customer_and_update_customer_are_as_they_were(app_db, tmp_path):
    """The new rules are in add_customer and change_customer (spec C5):
    NiceGUI's Add customer with an existing name is still a raise from that
    day, and its update leaves what it is not given."""
    db = _data_layer(1, tmp_path)
    _seed(db)

    db.insert_customer("Acme", "2026-09-01", 1200)
    db.update_customer("Acme", "Acme", expected_work_pct=30)

    acme = db.get_customer_details(_customer(db, "Acme"))
    assert [(p.valid_from, p.wage) for p in acme.rates][-1] == (date(2026, 9, 1), 1200)
    assert (acme.color, acme.expected_work_pct, acme.tracker_name) == ("#38BDF8", 30.0, "Board")
