"""The Trackers drawer's routes (spec next-ui-build-3, ticket 05; decisions 39
and 40): GET /api/trackers with each tracker's address, token state, expiry,
customers, disabled customers (decision 49, Q21) and Jira email (C9); POST
/api/trackers (add), PUT /api/trackers/{name} (change), POST
/api/trackers/{name}/delete, and POST /api/trackers/test (Test connection,
C6), the Demo tracker answering it in demo mode (C7).

The review's fixes (ticket 14): a token the server can't encrypt is a 503
that saves nothing and is not kept for its request id; a stored token the
key can't read lists as none, logs one WARNING per process and is asked for
again on a change; Test connection runs on threads of its own, one test per
user at a time, Jira's calls waiting TEST_SECONDS at most.

Each write restarts the user's tracker connection (C5), counted here, not
run (tests/test_tracker_startup.py covers the restart); request ids make a
repeat count once; row-level security makes another user's tracker not
found. A rename carries the tracker's form defaults to the new name in the
signed-in user's tracker_defaults.yml (spec next-ui-build-8 D3); a refused
one moves nothing, and a new name with defaults of its own keeps them, with
a warning. A token never comes back (C3): token-shaped values go through every
write and a failing Test connection, and neither the answers nor the
captured log hold them. Test connection never reaches a network: the
providers' connect() is replaced, except the Demo tracker's, which has none.

The app is put together as main.py does it (main.install_routes) on a plain
FastAPI app; its users live on throwaway databases of the dev Postgres, hosted
ones carrying simulated Access tokens (tests/_access.py).
"""

import asyncio
import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from types import SimpleNamespace

import psycopg
import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, BOB, CONFIG, token, verifier
from src import api, auth, pg_database
from src import globals as wt_globals
from src import work_item_settings as wis
from src.api import routes_tracker
from src.api.requests import RequestIds
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.trackers.azure import AzureDevOpsProvider
from src.trackers.jira import JiraProvider

# Token-shaped values: an Azure DevOps PAT's 52 characters, a Jira API token.
DEVOPS_TOKEN = "q7m2x9k4c1v8b5n3z6l0p4w7e2r9t5y8u1i3o6a0s4d7f2g5h8j1"
NEW_DEVOPS_TOKEN = "z3k8p1m6c9v2b7n4x0l5q8w3e6r1t4y9u2i7o0a5s8d3f6g9h2j4"
JIRA_TOKEN = "ATATT3xFfGF0aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV1wX2yZ3=C0FFEE12"
NEW_JIRA_TOKEN = "ATATT3xFfGF0zY9xW8vU7tS6rQ5pO4nM3lK2jI1hG0fE9dC8bA7=BEEF3456"
TYPED_TOKEN = "t4y9u2i7o0a5s8d3f6g9h2j4z3k8p1m6c9v2b7n4x0l5q8w3e6r1"
ODD_TOKEN = "a-jira-token-stored-without-its-email-0123456789abcdef"
TOKENS = (DEVOPS_TOKEN, NEW_DEVOPS_TOKEN, JIRA_TOKEN, NEW_JIRA_TOKEN, TYPED_TOKEN, ODD_TOKEN)

BOARD = {"name": "Board", "type": "devops", "address": "acme", "has_token": True,
         "token_expires": "2027-01-31", "customers": ["Acme", "Initech"],
         "disabled_customers": ["Old"], "email": None}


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
    """The app as main.py sets it up, with the switch on, the Demo tracker
    off, no tracker engine, and no request ids, Test connection threads or
    slots kept from another test."""
    monkeypatch.setenv(api.SWITCH, "1")
    monkeypatch.delenv("WORKTIMER_DEMO", raising=False)
    monkeypatch.setattr(routes_tracker, "REQUESTS", RequestIds())
    monkeypatch.setattr(core_app, "_tracker_engines", {})
    pool = routes_tracker.new_test_pool()
    monkeypatch.setattr(routes_tracker, "TEST_POOL", pool)
    monkeypatch.setattr(routes_tracker, "TEST_SLOTS", routes_tracker.ConnectionTestSlots())
    app = _App()
    main.install_routes(app)
    yield TestClient(app)
    pool.shutdown(wait=False, cancel_futures=True)


@pytest.fixture
def app_db(pg_schema_db, pg_logins, tmp_path, monkeypatch):
    """A fresh database as the app's DATABASE_URL, single-user; the data
    folder (and its token key) and user 1's settings in tmp_path. Yields the
    admin conninfo."""
    from psycopg.conninfo import make_conninfo

    url = make_conninfo(pg_schema_db, user="worktimer_app", password=pg_logins["worktimer_app"])
    (tmp_path / "data").mkdir()  # the token key goes there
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
def connects(monkeypatch) -> list[tuple]:
    """Azure DevOps and Jira connect without a network: what each connect()
    got, and whether it ran on an event loop. Both list projects."""
    seen = []

    def devops(self):
        seen.append(("devops", self.organization_url, self.personal_access_token,
                     _on_an_event_loop()))
        self.available_projects = ["Web", "Shared", "Infra", "Data", "Mobile", "Ops", "Legacy"]

    def jira(self):
        seen.append(("jira", self.site, self.email, self.api_token, _on_an_event_loop()))
        self.available_projects = ["GLX"]

    monkeypatch.setattr(AzureDevOpsProvider, "connect", devops)
    monkeypatch.setattr(JiraProvider, "connect", jira)
    return seen


def _on_an_event_loop() -> bool:
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return False
    return True


def _data_layer(user_key: int, tmp_path):
    """The user's shared data layer, the one the API and their tabs use."""
    return wt_globals.QueryEngine(str(tmp_path / "data" / "worktimer.db"),
                                  logging.getLogger("worktimer.tests"), user_key=user_key).db


def _seed(db) -> None:
    """As NiceGUI's tracker dialog adds them: Board (Azure DevOps, organisation
    acme, expiring 2027-01-31) for Acme, Initech and Old (disabled); Jira
    (site acme.atlassian.net) for Globex; the Demo tracker; Bare (Azure
    DevOps, no token)."""
    db.insert_tracker("Board", "devops", org_url="acme", pat_token=DEVOPS_TOKEN,
                      token_expires="2027-01-31")
    db.insert_tracker("Jira", "jira", jira_site="acme.atlassian.net",
                      jira_email="ada@acme.example", jira_api_token=JIRA_TOKEN)
    db.insert_tracker("Demo tracker", "demo", org_url="https://demo.invalid",
                      pat_token="no token needed")
    db.insert_tracker("Bare", "devops", org_url="bare")
    for customer in ("Acme", "Initech", "Old"):
        db.insert_customer(customer, "2025-01-01", 1000, tracker_name="Board",
                           tracker_project="Web")
    db.disable_customer("Old")
    db.insert_customer("Globex", "2025-01-01", 120, tracker_name="Jira",
                       tracker_project="GLX")


def _listed(client, **headers) -> dict:
    """The user's trackers by name, as GET /api/trackers answers them."""
    return {t["name"]: t for t in client.get("/api/trackers", headers=headers)
            .json()["trackers"]}


def _customer_tracker(db, customer: str) -> str | None:
    df = db.get_data_input_list()
    key = int(df[df.customer_name == customer].iloc[0].customer_id)
    return db.get_customer_details(key).tracker_name


def _stored_tokens(admin: str) -> list[str]:
    """Every tracker's pat_token as the table holds it (`admin`: app_db)."""
    with psycopg.connect(admin) as conn:
        return [row[0] for row in conn.execute("select coalesce(pat_token, '') from trackers")]


def _update(**changes) -> dict:
    """A PUT body for Board as the form holds it, then `changes`."""
    return {"name": "Board", "address": "acme", "token": "", "token_expires": "2027-01-31",
            **changes}


# ── GET /api/trackers ───────────────────────────────────────────────────────


@pytest.mark.postgres
def test_the_list_says_each_trackers_address_token_expiry_customers_and_jira_email(
        client, app_db, tmp_path):
    _seed(_data_layer(1, tmp_path))

    response = client.get("/api/trackers")

    assert response.status_code == 200
    assert response.json() == {"trackers": [
        {"name": "Bare", "type": "devops", "address": "bare", "has_token": False,
         "token_expires": None, "customers": [], "disabled_customers": [], "email": None},
        BOARD,  # Old is disabled: among the disabled customers, not the customers
        {"name": "Demo tracker", "type": "demo", "address": "https://demo.invalid",
         "has_token": True, "token_expires": None, "customers": [], "disabled_customers": [],
         "email": None},
        {"name": "Jira", "type": "jira", "address": "acme.atlassian.net", "has_token": True,
         "token_expires": None, "customers": ["Globex"], "disabled_customers": [],
         "email": "ada@acme.example"}]}
    assert not [t for t in TOKENS if t in response.text]


@pytest.mark.postgres
def test_the_list_names_the_disabled_customers_a_delete_takes_it_off(client, app_db,
                                                                     tmp_path):
    """Delete tracker's question names every customer that loses it
    (decision 49, Q21): the enabled ones, as the customer form uses them,
    and the disabled ones apart, in the Time Tracker's order."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    db.disable_customer("Acme")

    board = _listed(client)["Board"]
    deleted = client.post("/api/trackers/Board/delete", json={}).json()

    assert (board["customers"], board["disabled_customers"]) == (["Initech"], ["Acme", "Old"])
    assert sorted(deleted["customers"]) == sorted(board["customers"] +
                                                  board["disabled_customers"])


@pytest.mark.postgres
def test_a_jira_token_stored_without_its_email_is_not_taken_for_one(client, app_db, tmp_path):
    """The email is the part before a ":": credentials without one are a bare
    token, never answered."""
    _data_layer(1, tmp_path).insert_tracker("Odd", "jira", org_url="odd.atlassian.net",
                                            pat_token=ODD_TOKEN)

    response = client.get("/api/trackers")

    assert response.json()["trackers"][0]["email"] is None
    assert response.json()["trackers"][0]["has_token"] is True
    assert ODD_TOKEN not in response.text


def _lose_the_key(tmp_path, monkeypatch) -> None:
    """The data folder without the key its tokens were stored with, as a
    backup restored without its .pat_key: a new key is made, which reads
    none of them. No warning about it logged yet in this process."""
    from src import pat_crypto

    (tmp_path / "data" / ".pat_key").unlink()
    monkeypatch.setattr(pat_crypto, "_fernets", {})
    monkeypatch.setattr(pg_database, "_unreadable_token_warned", False)


@pytest.mark.postgres
def test_a_token_the_key_cannot_read_lists_as_none_and_jira_without_an_email(
        client, app_db, tmp_path, monkeypatch):
    """So the form asks for the token (ticket 14): every type, Jira's email too."""
    _seed(_data_layer(1, tmp_path))
    _lose_the_key(tmp_path, monkeypatch)

    listed = _listed(client)

    assert {name: (t["has_token"], t["email"]) for name, t in listed.items()} == {
        "Bare": (False, None), "Board": (False, None), "Demo tracker": (False, None),
        "Jira": (False, None)}
    assert listed["Board"]["customers"] == ["Acme", "Initech"]  # the rest as before


@pytest.mark.postgres
def test_a_token_the_key_cannot_read_logs_one_warning_per_process_and_no_error(
        client, app_db, tmp_path, monkeypatch, caplog):
    _seed(_data_layer(1, tmp_path))
    _lose_the_key(tmp_path, monkeypatch)
    caplog.set_level(logging.DEBUG)

    for _ in range(3):
        assert client.get("/api/trackers").status_code == 200

    assert [r for r in caplog.records if r.levelno >= logging.ERROR] == []
    warnings = [r.getMessage() for r in caplog.records
                if r.getMessage().startswith(pg_database.UNREADABLE_TOKEN_WARNING)]
    assert len(warnings) == 1
    assert ".pat_key" in warnings[0]
    assert not [t for t in TOKENS if t in caplog.text]


@pytest.mark.postgres
@pytest.mark.parametrize("tracker, body", [
    ("Board", _update()),
    ("Jira", {"name": "Jira", "address": "acme.atlassian.net", "token_expires": None}),
    ("Jira", {"name": "Jira", "address": "acme.atlassian.net", "email": "ada@acme.example",
              "token": "", "token_expires": None}),
], ids=["devops", "jira", "jira-email-typed"])
def test_an_update_that_keeps_a_token_the_key_cannot_read_is_422(
        client, app_db, restarts, tmp_path, monkeypatch, tracker, body):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _lose_the_key(tmp_path, monkeypatch)
    before = _stored_tokens(app_db)

    response = client.put(f"/api/trackers/{tracker}", json=body)

    assert (response.status_code, response.json()) == (
        422, {"detail": "Paste the token again: the stored one can't be read here."})
    assert _stored_tokens(app_db) == before
    assert restarts == []


@pytest.mark.postgres
def test_a_token_pasted_again_replaces_the_one_the_key_cannot_read(client, app_db, restarts,
                                                                  tmp_path, monkeypatch):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _lose_the_key(tmp_path, monkeypatch)

    devops = client.put("/api/trackers/Board", json=_update(token=NEW_DEVOPS_TOKEN))
    jira_no_email = client.put("/api/trackers/Jira", json={
        "name": "Jira", "address": "acme.atlassian.net", "token": NEW_JIRA_TOKEN,
        "token_expires": None})
    jira = client.put("/api/trackers/Jira", json={
        "name": "Jira", "address": "acme.atlassian.net", "email": "ada@acme.example",
        "token": NEW_JIRA_TOKEN, "token_expires": None})

    assert (devops.status_code, devops.json()["has_token"]) == (200, True)
    assert (jira_no_email.status_code, jira_no_email.json()) == (
        422, {"detail": "A Jira tracker needs the account email"})  # the form shows none
    assert (jira.status_code, jira.json()["email"]) == (200, "ada@acme.example")
    assert db.get_tracker_credentials("Board")[2] == NEW_DEVOPS_TOKEN
    assert db.get_tracker_credentials("Jira")[2] == f"ada@acme.example:{NEW_JIRA_TOKEN}"
    assert restarts == [1, 1]


# ── POST /api/trackers ──────────────────────────────────────────────────────


@pytest.mark.postgres
def test_an_add_stores_an_azure_devops_tracker_with_its_token_encrypted(
        client, app_db, restarts, tmp_path):
    db = _data_layer(1, tmp_path)

    response = client.post("/api/trackers", json={
        "name": " Company DevOps ", "type": "devops", "address": " made-up ",
        "token": f" {DEVOPS_TOKEN}\n", "token_expires": "2027-02-28"})

    assert response.status_code == 201
    assert response.json() == {"name": "Company DevOps", "type": "devops",
                               "address": "made-up", "has_token": True,
                               "token_expires": "2027-02-28", "customers": [],
                               "disabled_customers": [], "email": None}
    assert db.get_tracker_credentials("Company DevOps") == ("devops", "made-up", DEVOPS_TOKEN)
    assert all(t.startswith("enc:") for t in _stored_tokens(app_db))
    assert restarts == [1]


@pytest.mark.postgres
def test_an_add_stores_a_jira_tracker_as_email_and_token(client, app_db, restarts, tmp_path):
    db = _data_layer(1, tmp_path)

    response = client.post("/api/trackers", json={
        "name": "Company Jira", "type": "jira", "address": "made-up.atlassian.net",
        "email": "ada@made-up.example", "token": JIRA_TOKEN})

    assert response.status_code == 201
    assert response.json()["email"] == "ada@made-up.example"
    assert response.json()["token_expires"] is None
    assert db.get_tracker_credentials("Company Jira") == (
        "jira", "made-up.atlassian.net", f"ada@made-up.example:{JIRA_TOKEN}")
    assert restarts == [1]


@pytest.mark.postgres
@pytest.mark.parametrize("body, message", [
    ({"type": "devops", "token": DEVOPS_TOKEN}, "An Azure DevOps tracker needs its organisation"),
    ({"type": "devops", "address": "  ", "token": DEVOPS_TOKEN},
     "An Azure DevOps tracker needs its organisation"),
    ({"type": "devops", "address": "acme"}, "A new tracker needs its token"),
    ({"type": "devops", "address": "acme", "token": " "}, "A new tracker needs its token"),
    ({"type": "jira", "email": "a@b.example", "token": JIRA_TOKEN}, "A Jira tracker needs its site"),
    ({"type": "jira", "address": "b.atlassian.net", "token": JIRA_TOKEN},
     "A Jira tracker needs the account email"),
    ({"type": "jira", "address": "b.atlassian.net", "email": "a@b.example"},
     "A new tracker needs its token"),
], ids=["devops-no-organisation", "devops-blank-organisation", "devops-no-token",
        "devops-blank-token", "jira-no-site", "jira-no-email", "jira-no-token"])
def test_an_add_without_a_value_its_type_needs_is_422(client, app_db, restarts, tmp_path, body,
                                                      message):
    response = client.post("/api/trackers", json={"name": "New", **body})

    assert (response.status_code, response.json()) == (422, {"detail": message})
    assert _data_layer(1, tmp_path).get_tracker_list() == []
    assert restarts == []


@pytest.mark.postgres
@pytest.mark.parametrize("change", [{"type": "demo"}, {"type": "gitlab"}, {"name": " "},
                                    {"token_expires": "soon"}],
                         ids=["demo", "gitlab", "no-name", "expiry-not-a-date"])
def test_an_add_with_a_bad_value_is_422_and_adds_nothing(client, app_db, restarts, tmp_path,
                                                         change):
    """The Demo tracker is only seeded (C7): it is not one to add."""
    response = client.post("/api/trackers", json={
        "name": "New", "type": "devops", "address": "acme", "token": DEVOPS_TOKEN, **change})

    assert response.status_code == 422
    assert _data_layer(1, tmp_path).get_tracker_list() == []
    assert restarts == []


@pytest.mark.postgres
def test_a_name_the_user_has_is_409_and_the_tracker_stays(client, app_db, restarts, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.post("/api/trackers", json={
        "name": "Board", "type": "devops", "address": "other", "token": NEW_DEVOPS_TOKEN})

    assert (response.status_code, response.json()) == (
        409, {"detail": "A tracker named Board exists already."})
    assert db.get_tracker_credentials("Board") == ("devops", "acme", DEVOPS_TOKEN)
    assert restarts == []


@pytest.mark.postgres
def test_a_repeated_add_with_the_same_request_id_counts_once(client, app_db, restarts,
                                                             tmp_path):
    body = {"name": "New", "type": "devops", "address": "acme", "token": DEVOPS_TOKEN,
            "request_id": "3c2b1a09-8f7e-4d6c-9b5a-4f3e2d1c0b9a"}

    first = client.post("/api/trackers", json=body)
    again = client.post("/api/trackers", json=body)

    assert (first.status_code, again.status_code) == (201, 201)  # not "exists already"
    assert again.json() == first.json()
    assert [t.tracker_name for t in _data_layer(1, tmp_path).get_tracker_list()] == ["New"]
    assert restarts == [1]
    assert client.post("/api/trackers", json={**body, "request_id": None}).status_code == 409


# ── PUT /api/trackers/{name} ────────────────────────────────────────────────


@pytest.mark.postgres
def test_an_update_renames_and_sets_the_address_and_expiry_keeping_the_token(
        client, app_db, restarts, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.put("/api/trackers/Board", json=_update(
        name="Azure board", address="acme-2", token_expires="2027-03-31"))

    assert response.status_code == 200
    assert response.json() == {**BOARD, "name": "Azure board", "address": "acme-2",
                               "token_expires": "2027-03-31"}
    assert db.get_tracker_credentials("Azure board") == ("devops", "acme-2", DEVOPS_TOKEN)
    assert _customer_tracker(db, "Acme") == "Azure board"  # its customers keep it
    assert restarts == [1]


@pytest.mark.postgres
def test_an_update_with_a_token_replaces_it_and_a_null_expiry_clears_it(client, app_db,
                                                                         restarts, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.put("/api/trackers/Board", json=_update(token=NEW_DEVOPS_TOKEN,
                                                              token_expires=None))

    assert response.status_code == 200
    assert response.json()["token_expires"] is None
    assert db.get_tracker_credentials("Board") == ("devops", "acme", NEW_DEVOPS_TOKEN)
    assert NEW_DEVOPS_TOKEN not in response.text
    left_out = {k: v for k, v in _update().items() if k != "token"}
    assert client.put("/api/trackers/Board", json=left_out).status_code == 200
    assert db.get_tracker_credentials("Board")[2] == NEW_DEVOPS_TOKEN  # kept


@pytest.mark.postgres
def test_an_update_must_say_the_expiry(client, app_db, tmp_path):
    _seed(_data_layer(1, tmp_path))
    body = {k: v for k, v in _update().items() if k != "token_expires"}

    assert client.put("/api/trackers/Board", json=body).status_code == 422


@pytest.mark.postgres
def test_a_jira_update_keeps_the_stored_email_and_token_where_the_fields_are_empty(
        client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    body = {"name": "Jira", "address": "acme.atlassian.net", "email": "", "token": "",
            "token_expires": None}

    kept = client.put("/api/trackers/Jira", json=body)
    stored_after_kept = db.get_tracker_credentials("Jira")
    new_token = client.put("/api/trackers/Jira", json={**body, "token": NEW_JIRA_TOKEN})
    stored_after_token = db.get_tracker_credentials("Jira")
    new_email = client.put("/api/trackers/Jira", json={**body, "email": "bob@acme.example"})

    assert kept.json()["email"] == "ada@acme.example"
    assert stored_after_kept[2] == f"ada@acme.example:{JIRA_TOKEN}"
    assert stored_after_token[2] == f"ada@acme.example:{NEW_JIRA_TOKEN}"
    assert new_email.json()["email"] == "bob@acme.example"
    assert db.get_tracker_credentials("Jira")[2] == f"bob@acme.example:{NEW_JIRA_TOKEN}"


@pytest.mark.postgres
def test_a_jira_tracker_without_a_stored_token_needs_the_email_and_token(client, app_db,
                                                                         tmp_path):
    """NiceGUI could add one without credentials: the email is kept with the
    token, so an update needs both."""
    db = _data_layer(1, tmp_path)
    db.insert_tracker("Bare Jira", "jira", jira_site="bare.atlassian.net")
    body = {"name": "Bare Jira", "address": "bare.atlassian.net", "token_expires": None}

    no_email = client.put("/api/trackers/Bare Jira", json=body)
    no_token = client.put("/api/trackers/Bare Jira", json={**body, "email": "a@bare.example"})
    both = client.put("/api/trackers/Bare Jira", json={**body, "email": "a@bare.example",
                                                       "token": JIRA_TOKEN})

    assert (no_email.status_code, no_email.json()) == (
        422, {"detail": "A Jira tracker needs the account email"})
    assert (no_token.status_code, no_token.json()) == (
        422, {"detail": "A Jira tracker needs its API token"})
    assert both.status_code == 200
    assert db.get_tracker_credentials("Bare Jira")[2] == f"a@bare.example:{JIRA_TOKEN}"


@pytest.mark.postgres
@pytest.mark.parametrize("tracker, address, message", [
    ("Board", "", "An Azure DevOps tracker needs its organisation"),
    ("Board", None, "An Azure DevOps tracker needs its organisation"),
    ("Jira", " ", "A Jira tracker needs its site"),
])
def test_an_update_without_the_address_is_422_and_changes_nothing(
        client, app_db, restarts, tmp_path, tracker, address, message):
    db = _data_layer(1, tmp_path)
    _seed(db)
    before = db.get_tracker_credentials(tracker)

    response = client.put(f"/api/trackers/{tracker}", json={
        "name": "Renamed", "address": address, "token_expires": None})

    assert (response.status_code, response.json()) == (422, {"detail": message})
    assert db.get_tracker_credentials(tracker) == before
    assert restarts == []


@pytest.mark.postgres
def test_the_type_never_changes(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.put("/api/trackers/Board", json=_update(type="jira"))

    assert response.json()["type"] == "devops"
    assert db.get_tracker_credentials("Board")[0] == "devops"


@pytest.mark.postgres
def test_the_demo_tracker_changes_its_name_and_expiry_only(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    before = db.get_tracker_credentials("Demo tracker")

    response = client.put("/api/trackers/Demo tracker", json={
        "name": "Demo board", "address": "elsewhere", "token": TYPED_TOKEN,
        "token_expires": "2027-06-30"})

    assert response.status_code == 200
    assert (response.json()["name"], response.json()["token_expires"]) == ("Demo board",
                                                                         "2027-06-30")
    assert db.get_tracker_credentials("Demo board") == before


@pytest.mark.postgres
def test_a_rename_onto_another_trackers_name_is_409(client, app_db, restarts, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.put("/api/trackers/Board", json=_update(name="Bare"))

    assert (response.status_code, response.json()) == (
        409, {"detail": "A tracker named Bare exists already."})
    assert db.get_tracker_credentials("Board") == ("devops", "acme", DEVOPS_TOKEN)
    assert restarts == []


@pytest.mark.postgres
def test_a_tracker_name_with_a_slash_or_spaces_is_found(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    db.insert_tracker("Ops / Board", "devops", org_url="ops", pat_token=DEVOPS_TOKEN)

    update = client.put("/api/trackers/Ops%20%2F%20Board", json={
        "name": "Ops / Board", "address": "ops", "token_expires": "2027-01-01"})
    delete = client.post("/api/trackers/Ops%20%2F%20Board/delete", json={})

    assert (update.status_code, delete.status_code) == (200, 200)
    assert delete.json() == {"name": "Ops / Board", "customers": []}
    assert db.get_tracker_list() == []


@pytest.mark.postgres
def test_an_update_of_a_tracker_it_cannot_find_is_404(client, app_db, restarts, tmp_path):
    _seed(_data_layer(1, tmp_path))

    response = client.put("/api/trackers/Nowhere", json=_update(name="Nowhere"))

    assert (response.status_code, response.json()) == (404, {"detail": "No such tracker"})
    assert restarts == []


@pytest.mark.postgres
def test_a_repeated_update_with_the_same_request_id_counts_once(client, app_db, restarts,
                                                                tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    body = _update(name="Azure board", request_id="8a7b6c5d-4e3f-4a1b-9c8d-7e6f5a4b3c2d")

    first = client.put("/api/trackers/Board", json=body)
    db.update_tracker("Azure board", new_tracker_name="Board")  # renamed back in NiceGUI
    again = client.put("/api/trackers/Board", json=body)

    assert again.json() == first.json()
    assert "Board" in _listed(client)  # not renamed again
    assert restarts == [1]


# ── A rename carries the form defaults (spec next-ui-build-8 D3) ────────────


def _defaults_of(user_key: int) -> dict:
    """The user's own form defaults, tracker_defaults.yml read fresh."""
    return wis.read_form_defaults(core_app.get_config_loader(user_key))


def _defaults_file(user_key: int):
    return core_app.get_config_loader(user_key).user_path(wis.FORM_DEFAULTS_FILE)


@pytest.mark.postgres
def test_a_rename_carries_the_trackers_form_defaults(client, app_db, tmp_path, caplog):
    _seed(_data_layer(1, tmp_path))
    loader = core_app.get_config_loader(1)
    wis.save_form_defaults(loader, "Board", "*", {"priority": 3})
    wis.save_form_defaults(loader, "Board", "Bug", {"state": "New", "contact_person": "Ada"})
    wis.save_form_defaults(loader, "Jira", "*", {"source": "Teams"})
    before = _defaults_of(1)

    response = client.put("/api/trackers/Board", json=_update(name=" Azure board "))

    assert (response.status_code, response.json()["name"]) == (200, "Azure board")
    assert _defaults_of(1) == {"Azure board": before["Board"], "Jira": before["Jira"]}
    assert not [r for r in caplog.records if r.name.startswith("Settings.")]  # no warning


@pytest.mark.postgres
def test_an_update_keeping_the_trackers_name_moves_nothing(client, app_db, tmp_path):
    _seed(_data_layer(1, tmp_path))
    wis.save_form_defaults(core_app.get_config_loader(1), "Board", "*", {"priority": 3})
    before = _defaults_file(1).read_text("utf-8")

    response = client.put("/api/trackers/Board", json=_update(token_expires="2027-03-31"))

    assert response.status_code == 200
    assert _defaults_file(1).read_text("utf-8") == before


@pytest.mark.postgres
@pytest.mark.parametrize("body, status", [
    (_update(name="Bare"), 409),  # another tracker's name
    (_update(name="Azure board", address=""), 422),  # a value it needs
])
def test_a_refused_tracker_rename_moves_no_form_defaults(client, app_db, tmp_path, body, status):
    _seed(_data_layer(1, tmp_path))
    wis.save_form_defaults(core_app.get_config_loader(1), "Board", "*", {"priority": 3})
    before = _defaults_file(1).read_text("utf-8")

    response = client.put("/api/trackers/Board", json=body)

    assert response.status_code == status
    assert _defaults_file(1).read_text("utf-8") == before


@pytest.mark.postgres
def test_a_new_tracker_name_with_form_defaults_of_its_own_keeps_them(client, app_db, tmp_path,
                                                                    caplog):
    """Defaults left under a name no tracker has now: the rename is done,
    nothing is merged, and the user's log says why the defaults stayed."""
    _seed(_data_layer(1, tmp_path))
    loader = core_app.get_config_loader(1)
    wis.save_form_defaults(loader, "Board", "*", {"priority": 3})
    wis.save_form_defaults(loader, "Azure board", "*", {"priority": 1})
    before = _defaults_of(1)

    response = client.put("/api/trackers/Board", json=_update(name="Azure board"))

    assert (response.status_code, response.json()["name"]) == (200, "Azure board")
    assert _defaults_of(1) == before
    assert [(r.levelno, r.getMessage()) for r in caplog.records
            if r.name == "Settings.user1"] == [
        (logging.WARNING,
         "Tracker renamed to 'Azure board', but 'Azure board' has form defaults of its own: "
         "they are kept, and those of 'Board' stay under 'Board' in tracker_defaults.yml")]


@pytest.mark.postgres
def test_a_tracker_rename_moves_the_signed_in_users_own_form_defaults(client, app_db, hosted,
                                                                      tmp_path):
    ada = {ACCESS_HEADER: token(sub=ADA)}
    her_key = client.get("/api/me", headers=ada).json()["user_key"]
    _data_layer(her_key, tmp_path).insert_tracker("Board", "devops", org_url="hers",
                                                  pat_token=TYPED_TOKEN)
    _seed(_data_layer(1, tmp_path))
    wis.save_form_defaults(core_app.get_config_loader(her_key), "Board", "*", {"priority": 4})
    wis.save_form_defaults(core_app.get_config_loader(1), "Board", "*", {"priority": 3})
    owners = _defaults_file(1).read_text("utf-8")

    response = client.put("/api/trackers/Board", headers=ada, json=_update(
        name="Her board", address="hers"))

    assert response.status_code == 200
    assert _defaults_of(her_key) == {"Her board": {"*": {"priority": 4}}}
    assert _defaults_file(1).read_text("utf-8") == owners  # user 1's Board keeps its own


# ── A token the server can't encrypt (ticket 14) ────────────────────────────


@pytest.fixture
def no_encryption(monkeypatch):
    """The server's setup can't encrypt a token (no `cryptography`, no usable
    .pat_key): encrypt_pat hands it back as given, as it then does."""
    monkeypatch.setattr(pg_database, "encrypt_pat", lambda value, db_file, log: value)


@pytest.mark.postgres
@pytest.mark.parametrize("body", [
    {"name": "New", "type": "devops", "address": "acme", "token": TYPED_TOKEN},
    {"name": "New", "type": "jira", "address": "new.atlassian.net", "email": "a@new.example",
     "token": JIRA_TOKEN},
], ids=["devops", "jira"])
def test_an_add_whose_token_cannot_be_encrypted_is_503_and_adds_nothing(
        client, app_db, restarts, tmp_path, no_encryption, caplog, body):
    caplog.set_level(logging.DEBUG)

    response = client.post("/api/trackers", json=body)

    assert (response.status_code, response.json()) == (
        503, {"detail": "The token can't be encrypted here, so the tracker was not saved"})
    assert _data_layer(1, tmp_path).get_tracker_list() == []
    assert restarts == []
    assert not [t for t in TOKENS if t in response.text + caplog.text]


@pytest.mark.postgres
@pytest.mark.parametrize("tracker, body", [
    ("Board", _update(name="Azure board", token=NEW_DEVOPS_TOKEN)),
    ("Jira", {"name": "Jira", "address": "acme.atlassian.net", "token": NEW_JIRA_TOKEN,
              "token_expires": "2027-05-31"}),
    ("Jira", {"name": "Jira", "address": "acme.atlassian.net", "email": "bob@acme.example",
              "token_expires": None}),  # a new email stores the credentials again
], ids=["devops", "jira-token", "jira-email"])
def test_an_update_whose_token_cannot_be_encrypted_is_503_and_changes_nothing(
        client, app_db, restarts, tmp_path, monkeypatch, caplog, tracker, body):
    db = _data_layer(1, tmp_path)
    _seed(db)
    before = (_listed(client), _stored_tokens(app_db))
    monkeypatch.setattr(pg_database, "encrypt_pat", lambda value, db_file, log: value)
    caplog.set_level(logging.DEBUG)

    response = client.put(f"/api/trackers/{tracker}", json=body)

    assert (response.status_code, response.json()) == (
        503, {"detail": "The token can't be encrypted here, so the tracker was not saved"})
    assert (_listed(client), _stored_tokens(app_db)) == before  # the rename and expiry too
    assert restarts == []
    assert not [t for t in TOKENS if t in response.text + caplog.text]


@pytest.mark.postgres
def test_a_503_is_not_kept_for_its_request_id(client, app_db, restarts, tmp_path,
                                             monkeypatch):
    """It changed nothing: once the setup is fixed, its repeat runs and saves."""
    body = {"name": "New", "type": "devops", "address": "acme", "token": TYPED_TOKEN,
            "request_id": "5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a"}
    with monkeypatch.context() as broken:
        broken.setattr(pg_database, "encrypt_pat", lambda value, db_file, log: value)
        first = client.post("/api/trackers", json=body)

    again = client.post("/api/trackers", json=body)

    assert (first.status_code, again.status_code) == (503, 201)
    assert _data_layer(1, tmp_path).get_tracker_credentials("New") == ("devops", "acme",
                                                                       TYPED_TOKEN)
    assert restarts == [1]


# ── POST /api/trackers/{name}/delete ────────────────────────────────────────


@pytest.mark.postgres
def test_a_delete_detaches_its_customers_enabled_or_not(client, app_db, restarts, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.post("/api/trackers/Board/delete", json={})

    assert response.status_code == 200
    assert response.json() == {"name": "Board", "customers": ["Acme", "Initech", "Old"]}
    assert "Board" not in _listed(client)
    assert [_customer_tracker(db, c) for c in ("Acme", "Initech", "Old", "Globex")] == [
        None, None, None, "Jira"]
    assert restarts == [1]


@pytest.mark.postgres
def test_a_delete_of_a_tracker_it_cannot_find_is_404(client, app_db, restarts, tmp_path):
    _seed(_data_layer(1, tmp_path))

    response = client.post("/api/trackers/Nowhere/delete", json={})

    assert (response.status_code, response.json()) == (404, {"detail": "No such tracker"})
    assert restarts == []


@pytest.mark.postgres
def test_a_repeated_delete_with_the_same_request_id_counts_once(client, app_db, restarts,
                                                                tmp_path):
    _seed(_data_layer(1, tmp_path))
    body = {"request_id": "1f2e3d4c-5b6a-4798-8a9b-0c1d2e3f4a5b"}

    first = client.post("/api/trackers/Board/delete", json=body)
    again = client.post("/api/trackers/Board/delete", json=body)

    assert (first.status_code, again.status_code) == (200, 200)  # not "no such tracker"
    assert again.json() == first.json()
    assert restarts == [1]


# ── POST /api/trackers/test ─────────────────────────────────────────────────


@pytest.mark.postgres
def test_a_test_tries_the_forms_values_off_the_event_loop_and_saves_nothing(
        client, app_db, restarts, connects, tmp_path):
    db = _data_layer(1, tmp_path)

    response = client.post("/api/trackers/test", json={
        "type": "devops", "address": "made-up", "token": TYPED_TOKEN})

    assert response.status_code == 200
    assert response.json() == {
        "ok": True, "message": "Connected — projects: Web, Shared, Infra, Data, Mobile … (+2)"}
    assert connects == [("devops", "https://dev.azure.com/made-up", TYPED_TOKEN, False)]
    assert db.get_tracker_list() == []
    assert restarts == []
    assert routes_tracker.TEST_SECONDS == 15


@pytest.mark.postgres
def test_the_stored_token_and_address_fill_the_empty_fields(client, app_db, connects,
                                                            tmp_path):
    """Its own address however typed, as NiceGUI's Test connection compares them."""
    db = _data_layer(1, tmp_path)
    _seed(db)

    empty = client.post("/api/trackers/test", json={
        "type": "devops", "address": "", "token": "", "stored": "Board"})
    typed = client.post("/api/trackers/test", json={
        "type": "devops", "address": "ACME/", "stored": "Board"})

    assert (empty.json()["ok"], typed.json()["ok"]) == (True, True)
    assert [c[1:3] for c in connects] == [("https://dev.azure.com/acme", DEVOPS_TOKEN),
                                          ("https://dev.azure.com/ACME/", DEVOPS_TOKEN)]
    assert DEVOPS_TOKEN not in empty.text + typed.text
    assert db.get_tracker_credentials("Board") == ("devops", "acme", DEVOPS_TOKEN)  # unchanged


@pytest.mark.postgres
def test_a_typed_token_wins_over_the_stored_one(client, app_db, connects, tmp_path):
    _seed(_data_layer(1, tmp_path))

    client.post("/api/trackers/test", json={
        "type": "devops", "address": "acme", "token": TYPED_TOKEN, "stored": "Board"})

    assert connects[0][2] == TYPED_TOKEN


@pytest.mark.postgres
def test_jiras_stored_email_and_token_fill_the_empty_fields(client, app_db, connects, tmp_path):
    _seed(_data_layer(1, tmp_path))

    both = client.post("/api/trackers/test", json={
        "type": "jira", "address": "acme.atlassian.net", "stored": "Jira"})
    email_typed = client.post("/api/trackers/test", json={
        "type": "jira", "address": "", "email": "bob@acme.example", "stored": "Jira"})

    assert both.json() == {"ok": True, "message": "Connected — projects: GLX"}
    assert email_typed.json()["ok"] is True
    assert connects == [
        ("jira", "https://acme.atlassian.net", "ada@acme.example", JIRA_TOKEN, False),
        ("jira", "https://acme.atlassian.net", "bob@acme.example", JIRA_TOKEN, False)]
    assert JIRA_TOKEN not in both.text + email_typed.text


@pytest.mark.postgres
@pytest.mark.parametrize("body", [
    {"type": "devops", "address": "elsewhere", "stored": "Board"},
    {"type": "jira", "address": "acme.atlassian.net", "stored": "Board"},
    {"type": "jira", "address": "evil.atlassian.net", "stored": "Jira"},
], ids=["another-organisation", "another-type", "another-site"])
def test_a_stored_token_is_only_sent_where_it_came_from(client, app_db, connects, tmp_path,
                                                        body):
    _seed(_data_layer(1, tmp_path))

    response = client.post("/api/trackers/test", json=body)

    assert response.json() == {"ok": False, "message": "Fill in the connection fields first"}
    assert connects == []


@pytest.mark.postgres
def test_a_new_trackers_test_needs_its_values(client, app_db, connects):
    response = client.post("/api/trackers/test", json={"type": "jira", "address": "x",
                                                       "token": JIRA_TOKEN})

    assert response.json() == {"ok": False, "message": "Fill in the connection fields first"}
    assert connects == []


@pytest.mark.postgres
def test_a_failing_test_says_the_trackers_message_without_the_token(
        client, app_db, tmp_path, monkeypatch, caplog):
    """The provider's message and its log lines while it connects, the
    token in them taken out (C3)."""
    _seed(_data_layer(1, tmp_path))

    def refused(self):
        self.log.error(f"Refused {self.personal_access_token} at {self.organization_url}")
        self.log.warning("Refused %s", self.personal_access_token)
        self.log.exception("Refused again")
        raise Exception(f"401 Unauthorized: token {self.personal_access_token} was refused")

    monkeypatch.setattr(AzureDevOpsProvider, "connect", refused)
    caplog.set_level(logging.DEBUG)

    stored = client.post("/api/trackers/test", json={"type": "devops", "address": "acme",
                                                     "stored": "Board"})
    typed = client.post("/api/trackers/test", json={"type": "devops", "address": "acme",
                                                    "token": TYPED_TOKEN})

    assert stored.json() == {
        "ok": False, "message": "Connection failed: 401 Unauthorized: token [token] was refused"}
    assert typed.json() == stored.json()
    assert "Refused [token] at https://dev.azure.com/acme" in caplog.text
    assert not [t for t in TOKENS if t in caplog.text + stored.text + typed.text]


@pytest.mark.postgres
def test_a_tracker_that_does_not_answer_in_time_is_a_failed_test(client, app_db, monkeypatch):
    monkeypatch.setattr(routes_tracker, "TEST_SECONDS", 0.2)
    monkeypatch.setattr(AzureDevOpsProvider, "connect", lambda self: time.sleep(0.6))

    response = client.post("/api/trackers/test", json={"type": "devops", "address": "acme",
                                                       "token": TYPED_TOKEN})

    assert response.json() == {"ok": False,
                               "message": "The tracker did not answer within 0.2 seconds"}


@pytest.mark.postgres
def test_the_demo_tracker_answers_in_demo_mode_only(client, app_db, tmp_path, monkeypatch):
    _seed(_data_layer(1, tmp_path))
    body = {"type": "demo", "stored": "Demo tracker"}

    off = client.post("/api/trackers/test", json=body)
    monkeypatch.setenv("WORKTIMER_DEMO", "1")
    on = client.post("/api/trackers/test", json=body)
    unsaved = client.post("/api/trackers/test", json={"type": "demo"})

    assert off.json() == {"ok": False, "message": routes_tracker.DEMO_ONLY}
    assert on.json() == {"ok": True, "message": "Connected — projects: Webshop, Data Platform"}
    assert unsaved.json() == on.json()


@pytest.mark.postgres
def test_a_test_of_a_stored_tracker_it_cannot_find_is_404(client, app_db, connects):
    response = client.post("/api/trackers/test", json={"type": "devops", "address": "acme",
                                                       "stored": "Nowhere"})

    assert (response.status_code, response.json()) == (404, {"detail": "No such tracker"})
    assert connects == []


# ── Test connection's own threads, one test per user (ticket 14) ────────────


HANGS = {"type": "devops", "address": "acme", "token": TYPED_TOKEN}
"""A test whose connect() hangs until released (the `hanging` fixture)."""
ANSWERS = {"type": "devops", "address": "acme", "token": DEVOPS_TOKEN}
"""A test whose connect() answers at once."""


@pytest.fixture
def hanging(monkeypatch):
    """Azure DevOps connects with TYPED_TOKEN hang until `release` is set,
    the others answer at once: the thread each started on, and the hanging
    ones that ended. `send` makes a request in a thread of its own, so the
    test goes on while it hangs."""
    state = SimpleNamespace(started=[], ended=[], release=threading.Event())

    def connect(self):
        state.started.append(threading.current_thread().name)
        if self.personal_access_token == TYPED_TOKEN:
            state.release.wait(10)
            state.ended.append(threading.current_thread().name)
        self.available_projects = ["Web"]

    monkeypatch.setattr(AzureDevOpsProvider, "connect", connect)
    senders = ThreadPoolExecutor(max_workers=4)
    state.send = senders.submit
    yield state
    state.release.set()
    senders.shutdown(wait=True)


def _until(condition, seconds: float = 5.0) -> None:
    """Wait for `condition()`, for `seconds` at most."""
    deadline = time.monotonic() + seconds
    while not condition():
        assert time.monotonic() < deadline, "it did not happen in time"
        time.sleep(0.01)


async def _default_executor(executor) -> None:
    asyncio.get_running_loop().set_default_executor(executor)


@pytest.mark.postgres
def test_two_hanging_tests_leave_the_other_routes_their_threads(client, app_db, hosted,
                                                                hanging):
    """Both of Test connection's threads hang, on threads of its own: an
    ordinary route still answers although the event loop's shared threads
    (the data layer's, asyncio.to_thread) are only two here."""
    ada, bob = {ACCESS_HEADER: token(sub=ADA)}, {ACCESS_HEADER: token(sub=BOB)}
    shared = ThreadPoolExecutor(max_workers=2)
    with client:  # one event loop for every request, as the app has
        client.portal.call(_default_executor, shared)
        tests = [hanging.send(client.post, "/api/trackers/test", headers=who, json=HANGS)
                 for who in (ada, bob)]
        _until(lambda: len(hanging.started) == routes_tracker.TEST_WORKERS)

        listed = hanging.send(client.get, "/api/trackers", headers=ada).result(timeout=5)

        hanging.release.set()
        answers = [t.result(timeout=5) for t in tests]
    shared.shutdown(wait=False)

    assert listed.status_code == 200
    assert all(name.startswith("tracker-test") for name in hanging.started)
    assert [a.json() for a in answers] == [{"ok": True, "message": "Connected — projects: Web"}] * 2


@pytest.mark.postgres
def test_a_user_has_one_test_at_a_time_and_another_users_runs(client, app_db, hosted,
                                                             hanging):
    ada, bob = {ACCESS_HEADER: token(sub=ADA)}, {ACCESS_HEADER: token(sub=BOB)}
    first = hanging.send(client.post, "/api/trackers/test", headers=ada, json=HANGS)
    _until(lambda: len(hanging.started) == 1)

    second = client.post("/api/trackers/test", headers=ada, json=ANSWERS)
    hers = client.post("/api/trackers/test", headers=bob, json=ANSWERS)
    hanging.release.set()
    after = (first.result(timeout=5), client.post("/api/trackers/test", headers=ada,
                                                  json=ANSWERS))

    assert (second.status_code, second.json()) == (
        409, {"detail": "A connection test is still running. Try again when it has finished."})
    assert (hers.status_code, hers.json()["ok"]) == (200, True)  # while Ada's hangs
    assert [(a.status_code, a.json()["ok"]) for a in after] == [(200, True), (200, True)]


@pytest.mark.postgres
def test_a_users_slot_is_held_until_the_thread_ends_not_only_the_answer(
        client, app_db, hanging, monkeypatch):
    monkeypatch.setattr(routes_tracker, "TEST_SECONDS", 0.2)

    timed_out = client.post("/api/trackers/test", json=HANGS)
    meanwhile = client.post("/api/trackers/test", json=ANSWERS)
    hanging.release.set()
    # Once the thread has ended (its slot given back just after), a test runs again.
    _until(lambda: client.post("/api/trackers/test", json=ANSWERS).status_code == 200)

    assert timed_out.json() == {"ok": False,
                                "message": "The tracker did not answer within 0.2 seconds"}
    assert meanwhile.status_code == 409  # its thread still ran
    assert len(hanging.ended) == 1


@pytest.mark.postgres
def test_jiras_calls_in_a_test_wait_test_seconds_at_most(client, app_db, monkeypatch):
    """Jira's provider takes a timeout per instance, Test connection's its
    TEST_SECONDS; the Azure DevOps SDK takes none (the pool and the slot
    bound it)."""
    seen = []

    def connect(self):
        seen.append(self.timeout)
        self.available_projects = ["GLX"]

    monkeypatch.setattr(JiraProvider, "connect", connect)

    response = client.post("/api/trackers/test", json={
        "type": "jira", "address": "acme.atlassian.net", "email": "ada@acme.example",
        "token": JIRA_TOKEN})

    assert response.json()["ok"] is True
    assert seen == [routes_tracker.TEST_SECONDS] == [15]


def test_a_jira_provider_passes_its_own_timeout_to_each_rest_call(monkeypatch):
    from src.trackers import jira as jira_module

    asked = []

    class _Answer:
        text = "{}"

        def raise_for_status(self):
            pass

        def json(self):
            return {}

    def request(method, url, **kwargs):
        asked.append(kwargs["timeout"])
        return _Answer()

    monkeypatch.setattr(jira_module.requests, "request", request)
    log = logging.getLogger("worktimer.tests")
    tested = JiraProvider("ada@acme.example", JIRA_TOKEN, "acme.atlassian.net", log)
    engine = JiraProvider("ada@acme.example", JIRA_TOKEN, "acme.atlassian.net", log)
    tested.timeout = 15

    tested._request("GET", "/rest/api/3/myself")
    engine._request("GET", "/rest/api/3/myself")

    assert asked == [15, 30]


# ── A token never comes back (C3) ───────────────────────────────────────────


@pytest.mark.postgres
def test_no_answer_and_no_log_line_holds_a_token(client, app_db, restarts, tmp_path,
                                                 monkeypatch, caplog):
    """Token-shaped values through every tracker write, its refusals and
    FastAPI's validation errors."""
    _seed(_data_layer(1, tmp_path))
    caplog.set_level(logging.DEBUG)

    def refused(self):
        raise Exception(f"refused {self.personal_access_token}")

    monkeypatch.setattr(AzureDevOpsProvider, "connect", refused)
    new = {"name": "New", "type": "devops", "address": "acme", "token": TYPED_TOKEN}

    responses = [
        client.post("/api/trackers", json=new),
        client.post("/api/trackers", json=new),  # 409
        client.post("/api/trackers", json={**new, "name": "Other", "address": ""}),  # 422
        client.post("/api/trackers", json={**new, "name": None}),  # FastAPI's 422
        client.post("/api/trackers", json={k: v for k, v in new.items() if k != "type"}),
        client.post("/api/trackers", json={**new, "token_expires": TYPED_TOKEN}),
        client.put("/api/trackers/New", json={"name": "New", "address": "acme",
                                               "token": NEW_DEVOPS_TOKEN, "token_expires": None}),
        client.put("/api/trackers/Board", json=_update(name="Bare", token=NEW_DEVOPS_TOKEN)),
        client.put("/api/trackers/Board", json=_update(address="", token=NEW_DEVOPS_TOKEN)),
        client.put("/api/trackers/Board", json={"token": NEW_DEVOPS_TOKEN}),  # FastAPI's 422
        client.put("/api/trackers/Jira", json={"name": "Jira", "address": "acme.atlassian.net",
                                               "token": NEW_JIRA_TOKEN, "token_expires": None}),
        client.post("/api/trackers/test", json={"type": "devops", "address": "acme",
                                                "token": TYPED_TOKEN}),
        client.post("/api/trackers/test", json={"type": "devops", "address": "acme",
                                                "stored": "Board"}),
        client.post("/api/trackers/test", json={"type": "gitlab", "token": TYPED_TOKEN}),
        client.get("/api/trackers"),
        client.post("/api/trackers/New/delete", json={}),
    ]

    assert [r.status_code for r in responses] == [201, 409, 422, 422, 422, 422, 200, 409, 422,
                                                  422, 200, 200, 200, 422, 200, 200]
    for response in responses:
        assert not [t for t in TOKENS if t in response.text], response.text
    assert not [t for t in TOKENS if t in caplog.text]
    assert all(t.startswith("enc:") for t in _stored_tokens(app_db) if t)


# ── Each user's own ─────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_another_users_trackers_are_not_found(client, app_db, hosted, restarts, connects,
                                              tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    ada = {ACCESS_HEADER: token(sub=ADA)}

    listed = client.get("/api/trackers", headers=ada)
    update = client.put("/api/trackers/Board", headers=ada, json=_update(name="Taken"))
    delete = client.post("/api/trackers/Board/delete", headers=ada, json={})
    test = client.post("/api/trackers/test", headers=ada, json={
        "type": "devops", "address": "acme", "stored": "Board"})
    add = client.post("/api/trackers", headers=ada, json={
        "name": "Board", "type": "devops", "address": "hers", "token": TYPED_TOKEN})

    assert listed.json() == {"trackers": []}
    for response in (update, delete, test):
        assert (response.status_code, response.json()) == (404, {"detail": "No such tracker"})
    assert add.status_code == 201  # Board is only user 1's name
    assert connects == []
    assert db.get_tracker_credentials("Board") == ("devops", "acme", DEVOPS_TOKEN)
    assert [t.customers for t in db.get_tracker_list() if t.tracker_name == "Board"] == [
        ("Acme", "Initech")]
    her_key = client.get("/api/me", headers=ada).json()["user_key"]
    assert restarts == [her_key]


@pytest.mark.postgres
def test_cross_site_tracker_writes_are_refused(client, app_db, restarts, connects, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    cross = {"Sec-Fetch-Site": "cross-site"}

    responses = (
        client.post("/api/trackers", headers=cross, json={
            "name": "New", "type": "devops", "address": "acme", "token": TYPED_TOKEN}),
        client.put("/api/trackers/Board", headers=cross, json=_update(name="Taken")),
        client.post("/api/trackers/Board/delete", headers=cross, json={}),
        client.post("/api/trackers/test", headers=cross, json={
            "type": "devops", "address": "acme", "stored": "Board"}),
    )

    assert [r.status_code for r in responses] == [403, 403, 403, 403]
    assert _listed(client)["Board"] == BOARD
    assert "New" not in _listed(client)
    assert (restarts, connects) == ([], [])


def test_the_tracker_routes_need_a_sign_in(client, hosted, restarts, connects):
    for response in (client.get("/api/trackers"),
                     client.post("/api/trackers", json={
                         "name": "New", "type": "devops", "address": "acme",
                         "token": TYPED_TOKEN}),
                     client.put("/api/trackers/Board", json=_update()),
                     client.post("/api/trackers/Board/delete", json={}),
                     client.post("/api/trackers/test", json={
                         "type": "devops", "address": "acme", "token": TYPED_TOKEN})):
        assert response.status_code == 401
        assert response.json() == {"detail": "Not signed in"}
    assert (restarts, connects) == ([], [])


# ── The data layer ──────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_niceguis_tracker_methods_are_as_they_were(app_db, tmp_path):
    """The new rules are in add_tracker, change_tracker and remove_tracker
    (C4): NiceGUI's update_tracker still leaves what it is not given, an
    empty expiry included, and its delete_tracker still says ValueError."""
    db = _data_layer(1, tmp_path)
    _seed(db)

    db.update_tracker("Board", org_url="acme-2", token_expires="")

    assert db.get_tracker_credentials("Board") == ("devops", "acme-2", DEVOPS_TOKEN)
    assert db.get_tracker_expiries().set_index("tracker_name").loc["Board", "token_expires"] \
        == "2027-01-31"
    with pytest.raises(ValueError, match="not found"):
        db.delete_tracker("Nowhere")
    assert date(2027, 1, 31) == [t for t in db.get_tracker_list()
                                 if t.tracker_name == "Board"][0].token_expires
