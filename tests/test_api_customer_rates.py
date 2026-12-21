"""The customer form's rates (spec next-ui-build-2, ticket 05; decision 31):
POST /api/customers/{id}/rate-preview tells what a rate from a day would
re-price and changes nothing, PUT /api/customers/{id} saves one with the rest
in one transaction, and POST /api/customers/{id}/rates/remove gives a rate
change's days the earlier period's rate (the first period has none: 409).

A rate applies from its day until the next change after it, as NiceGUI's
set_customer_rate sets it: in the middle, before the first period, on an
existing period's day, or the same rate (no change). The finished entries
dated where the rate changes are re-priced, and /api/time's totals follow; a
running timer has no cost yet and is not counted (it takes the new rate when
it stops). Request ids make a repeat count once; row-level security makes
another user's customer not found. NiceGUI's preview_customer_rate and
set_customer_rate are as they were (C5).

A stop, an added entry or an edit of an entry's times at the same time as a
rate change or removal takes turns with it (spec next-ui-build-3, ticket 17):
whichever comes second waits on the customer's row, and the entry ends up at
the new rate, its cost and bonus never cleared. So does NiceGUI's Start from
past time and a pasted import on a customer that exists (ticket 18): the new
entries end up at the rate in force on their days.

The app is put together as main.py does it (main.install_routes) on a plain
FastAPI app; its users live on throwaway databases of the dev Postgres, hosted
ones carrying simulated Access tokens (tests/_access.py).
"""

import logging
import threading
import time
from datetime import date, datetime
from decimal import Decimal

import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, CONFIG, token, verifier
from src import api, auth
from src import globals as wt_globals
from src.api import routes_customers
from src.api.requests import RequestIds
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.paste_import import Entry
from src.pg_database import KEEP_COLOR


class _App(FastAPI):
    """The app as NiceGUI gives it: FastAPI plus on_startup (the heartbeat's)."""

    def on_startup(self, handler):
        self.startup = handler


@pytest.fixture
def restarts(monkeypatch) -> list[int]:
    """The users whose tracker connection the API restarted; none is really started."""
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


def _data_layer(user_key: int, tmp_path):
    """The user's shared data layer, the one the API and their tabs use."""
    return wt_globals.QueryEngine(str(tmp_path / "data" / "worktimer.db"),
                                  logging.getLogger("worktimer.tests"), user_key=user_key).db


THREE_PERIODS = [
    {"valid_from": "2026-01-01", "valid_to": "2026-05-31", "wage": 1000},
    {"valid_from": "2026-06-01", "valid_to": "2026-09-30", "wage": 1200},
    {"valid_from": "2026-10-01", "valid_to": None, "wage": 1300},
]


def _seed(db) -> None:
    """A 10 % bonus. Acme in SEK in three periods (1000 from 2026-01-01, 1200
    from 2026-06-01, 1300 from 2026-10-01) with Build's entries: 2 h on
    2025-12-15 (before the first period, priced at it), 2 h on 2026-03-02, 2 h
    on 2026-07-01, 1.5 h on 2026-07-15 and 2 h on 2026-10-05. Globex in EUR
    without entries."""
    db.insert_bonus("2025-01-01", 10)
    db.insert_customer("Acme", "2026-01-01", 1000)
    db.insert_customer("Acme", "2026-06-01", 1200)
    db.insert_customer("Acme", "2026-10-01", 1300)
    db.insert_project("Acme", "Build")
    build = _ids(db, "Acme", "Build")
    for start, end in (("2025-12-15 09:00", "2025-12-15 11:00"),
                       ("2026-03-02 09:00", "2026-03-02 11:00"),
                       ("2026-07-01 09:00", "2026-07-01 11:00"),
                       ("2026-07-15 09:00", "2026-07-15 10:30"),
                       ("2026-10-05 09:00", "2026-10-05 11:00")):
        db.insert_manual_time_row(*build, start, end)
    db.insert_customer("Globex", "2025-01-01", 120, currency="EUR")
    db.insert_project("Globex", "Ops")


def _ids(db, customer: str, project: str) -> tuple[int, int]:
    df = db.get_data_input_list()
    row = df[(df.customer_name == customer) & (df.project_name == project)].iloc[0]
    return int(row.customer_id), int(row.project_id)


def _customer(db, name: str) -> int:
    df = db.get_data_input_list()
    return int(df[df.customer_name == name].iloc[0].customer_id)


def _rates(client, customer_id: int) -> list[dict]:
    return client.get(f"/api/customers/{customer_id}").json()["rates"]


def _costs(db) -> list[tuple]:
    """(date, wage snapshot, cost) of every entry, oldest first; cost None while running."""
    df = db.fetch_query("select fk_date, wage_snapshot, cost from time_entries "
                        "where deleted_at is null order by started_at")
    return [(int(d), int(w), None if c != c else float(c))
            for d, w, c in df.itertuples(index=False)]


def _update(db, customer: str, **changes) -> dict:
    """A PUT body: the customer's settings as the form holds them, then `changes`."""
    details = db.get_customer_details(_customer(db, customer))
    body = {"name": details.customer_name, "color": details.color,
            "expected_work_pct": details.expected_work_pct, "tracker": details.tracker_name,
            "tracker_project": details.tracker_project,
            "extra_tracker_projects": list(details.extra_tracker_projects)}
    return {**body, **changes}


def _bonus(client, start: str, end: str, customer: str = "Acme") -> float:
    """The customer's bonus in the range, as the Time Tracker totals it."""
    view = client.get("/api/time", params={"start": start, "end": end}).json()
    card = next(c for c in view["customers"] if c["name"] == customer)
    return round(sum(p["bonus"] for p in card["projects"]), 2)


# ── POST /api/customers/{id}/rate-preview ───────────────────────────────────


@pytest.mark.postgres
def test_the_preview_tells_what_a_rate_in_the_middle_re_prices_and_changes_nothing(
        client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")
    costs = _costs(db)

    response = client.post(f"/api/customers/{acme}/rate-preview",
                           json={"wage": 1100, "valid_from": "2026-07-01"})

    assert response.status_code == 200
    assert response.json() == {
        "currency": "SEK", "wage": 1100, "valid_from": "2026-07-01",
        "before": THREE_PERIODS,
        # Until the next change after it: October's stays.
        "after": [{"valid_from": "2026-01-01", "valid_to": "2026-05-31", "wage": 1000},
                  {"valid_from": "2026-06-01", "valid_to": "2026-06-30", "wage": 1200},
                  {"valid_from": "2026-07-01", "valid_to": "2026-09-30", "wage": 1100},
                  {"valid_from": "2026-10-01", "valid_to": None, "wage": 1300}],
        "entries": 2, "first_day": "2026-07-01", "last_day": "2026-07-15",
        "cost_before": 4200.0,  # 3.5 h at 1200
        "cost_after": 3850.0,  # at 1100
    }
    assert _rates(client, acme) == THREE_PERIODS  # nothing changed
    assert _costs(db) == costs


@pytest.mark.postgres
def test_the_preview_of_a_rate_before_the_first_period_starts_the_history(
        client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    body = client.post(f"/api/customers/{_customer(db, 'Acme')}/rate-preview",
                       json={"wage": 900, "valid_from": "2025-12-01"}).json()

    assert body["after"] == [
        {"valid_from": "2025-12-01", "valid_to": "2025-12-31", "wage": 900}, *THREE_PERIODS]
    # The entry before the first period was priced at it.
    assert (body["entries"], body["first_day"], body["last_day"]) == (
        1, "2025-12-15", "2025-12-15")
    assert (body["cost_before"], body["cost_after"]) == (2000.0, 1800.0)


@pytest.mark.postgres
def test_the_preview_of_a_rate_on_an_existing_periods_day_replaces_that_period(
        client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    body = client.post(f"/api/customers/{_customer(db, 'Acme')}/rate-preview",
                       json={"wage": 1250, "valid_from": "2026-06-01"}).json()

    assert body["after"] == [
        THREE_PERIODS[0], {"valid_from": "2026-06-01", "valid_to": "2026-09-30", "wage": 1250},
        THREE_PERIODS[2]]
    assert (body["entries"], body["cost_before"], body["cost_after"]) == (2, 4200.0, 4375.0)


@pytest.mark.postgres
def test_the_preview_of_the_rate_already_in_force_changes_nothing(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    body = client.post(f"/api/customers/{_customer(db, 'Acme')}/rate-preview",
                       json={"wage": 1200, "valid_from": "2026-07-01"}).json()

    assert body["after"] == body["before"] == THREE_PERIODS
    assert (body["entries"], body["first_day"], body["last_day"]) == (0, None, None)
    assert (body["cost_before"], body["cost_after"]) == (0.0, 0.0)


@pytest.mark.postgres
@pytest.mark.parametrize("body", [
    {"wage": -1, "valid_from": "2026-07-01"},
    {"wage": 10.5, "valid_from": "2026-07-01"},
    {"wage": 1100, "valid_from": "2026-13-01"},
    {"wage": 1100},
])
def test_a_preview_with_a_bad_value_is_422(client, app_db, tmp_path, body):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.post(f"/api/customers/{_customer(db, 'Acme')}/rate-preview", json=body)

    assert response.status_code == 422


# ── PUT /api/customers/{id} with a rate ─────────────────────────────────────


@pytest.mark.postgres
def test_an_update_saves_the_rate_with_the_rest_and_re_prices_its_entries(
        client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")
    preview = client.post(f"/api/customers/{acme}/rate-preview",
                          json={"wage": 1100, "valid_from": "2026-07-01"}).json()
    july = _bonus(client, "2026-07-01", "2026-07-31")

    response = client.put(f"/api/customers/{acme}", json=_update(
        db, "Acme", color="#fbbf24", rate={"wage": 1100, "valid_from": "2026-07-01"}))

    assert response.status_code == 200
    assert response.json() == {"id": acme, "name": "Acme", "enabled": True,
                               "tracker_restarts": False, "entries_repriced": 2}
    assert _rates(client, acme) == preview["after"]
    assert db.get_customer_details(acme).color == "#fbbf24"  # the rest saved with it
    assert _costs(db) == [(20251215, 1000, 2000.0), (20260302, 1000, 2000.0),
                          (20260701, 1100, 2200.0), (20260715, 1100, 1650.0),
                          (20261005, 1300, 2600.0)]
    # The Time Tracker's totals follow: the bonus is 10 % of the new cost.
    assert (july, _bonus(client, "2026-07-01", "2026-07-31")) == (
        round(0.1 * preview["cost_before"], 2), round(0.1 * preview["cost_after"], 2))


@pytest.mark.postgres
def test_an_update_with_a_rate_before_the_first_period_starts_the_history(
        client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")

    response = client.put(f"/api/customers/{acme}", json=_update(
        db, "Acme", rate={"wage": 900, "valid_from": "2025-12-01"}))

    assert response.json()["entries_repriced"] == 1
    assert _rates(client, acme) == [
        {"valid_from": "2025-12-01", "valid_to": "2025-12-31", "wage": 900}, *THREE_PERIODS]
    assert _costs(db)[0] == (20251215, 900, 1800.0)


@pytest.mark.postgres
def test_an_update_with_a_rate_on_an_existing_periods_day_replaces_it(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")

    response = client.put(f"/api/customers/{acme}", json=_update(
        db, "Acme", rate={"wage": 1250, "valid_from": "2026-06-01"}))

    assert response.json()["entries_repriced"] == 2
    assert [p["wage"] for p in _rates(client, acme)] == [1000, 1250, 1300]


@pytest.mark.postgres
def test_an_update_with_the_rate_already_in_force_changes_no_rate(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")
    costs = _costs(db)

    response = client.put(f"/api/customers/{acme}", json=_update(
        db, "Acme", rate={"wage": 1200, "valid_from": "2026-07-01"}))

    assert (response.status_code, response.json()["entries_repriced"]) == (200, 0)
    assert _rates(client, acme) == THREE_PERIODS
    assert _costs(db) == costs


@pytest.mark.postgres
def test_an_update_without_a_rate_keeps_the_rates(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")

    response = client.put(f"/api/customers/{acme}", json=_update(db, "Acme", rate=None))

    assert (response.status_code, response.json()["entries_repriced"]) == (200, 0)
    assert _rates(client, acme) == THREE_PERIODS


@pytest.mark.postgres
def test_an_update_with_a_negative_rate_is_422_and_saves_nothing(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")

    response = client.put(f"/api/customers/{acme}", json=_update(
        db, "Acme", color="#fbbf24", rate={"wage": -1, "valid_from": "2026-07-01"}))

    assert response.status_code == 422
    assert _rates(client, acme) == THREE_PERIODS
    assert db.get_customer_details(acme).color is None


@pytest.mark.postgres
def test_a_refused_update_saves_no_rate_either(client, app_db, tmp_path):
    """One transaction: a name another customer has refuses the rate too."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")

    response = client.put(f"/api/customers/{acme}", json=_update(
        db, "Acme", name="Globex", rate={"wage": 1100, "valid_from": "2026-07-01"}))

    assert (response.status_code, response.json()) == (
        409, {"detail": "Another customer is named Globex."})
    assert _rates(client, acme) == THREE_PERIODS


@pytest.mark.postgres
def test_a_running_timer_is_not_re_priced(client, app_db, tmp_path):
    """A running timer has no cost yet: neither counted nor priced. It takes
    the new rate, and is priced at it when it stops."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")
    db.insert_timer_start_row(*_ids(db, "Acme", "Build"), "2026-07-20 09:00")

    preview = client.post(f"/api/customers/{acme}/rate-preview",
                          json={"wage": 1100, "valid_from": "2026-07-01"}).json()
    saved = client.put(f"/api/customers/{acme}", json=_update(
        db, "Acme", rate={"wage": 1100, "valid_from": "2026-07-01"})).json()

    assert (preview["entries"], preview["last_day"]) == (2, "2026-07-15")
    assert (preview["cost_before"], preview["cost_after"]) == (4200.0, 3850.0)
    assert saved["entries_repriced"] == 2
    running = _costs(db)[4]
    assert running == (20260720, 1100, None)  # still running, without a cost
    assert client.get("/api/timers").json()["timers"][0]["start_local"] == (
        "2026-07-20 09:00:00")


@pytest.mark.postgres
def test_a_repeated_update_with_a_rate_counts_once(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")
    body = _update(db, "Acme", rate={"wage": 1100, "valid_from": "2026-07-01"},
                   request_id="3c2b1a09-8f7e-4d6c-b5a4-938271605f4e")

    first = client.put(f"/api/customers/{acme}", json=body)
    db.set_customer_rate("Acme", 1200, "2026-07-01")  # changed back elsewhere
    again = client.put(f"/api/customers/{acme}", json=body)

    assert again.json() == first.json()
    assert _rates(client, acme) == THREE_PERIODS  # not set again


# ── POST /api/customers/{id}/rates/remove ───────────────────────────────────


@pytest.mark.postgres
def test_removing_a_change_gives_its_days_the_earlier_rate(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")
    # What the form's confirmation shows first: the earlier rate from that day.
    preview = client.post(f"/api/customers/{acme}/rate-preview",
                          json={"wage": 1000, "valid_from": "2026-06-01"}).json()

    response = client.post(f"/api/customers/{acme}/rates/remove",
                           json={"valid_from": "2026-06-01"})

    assert response.status_code == 200
    assert response.json() == preview  # what it said, it did
    assert preview["after"] == [
        {"valid_from": "2026-01-01", "valid_to": "2026-09-30", "wage": 1000}, THREE_PERIODS[2]]
    assert (preview["entries"], preview["cost_before"], preview["cost_after"]) == (
        2, 4200.0, 3500.0)
    assert _rates(client, acme) == preview["after"]
    assert [w for _, w, _ in _costs(db)] == [1000, 1000, 1000, 1000, 1300]


@pytest.mark.postgres
def test_removing_the_last_change_lets_the_earlier_rate_run_on(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")

    body = client.post(f"/api/customers/{acme}/rates/remove",
                       json={"valid_from": "2026-10-01"}).json()

    assert body["after"] == [THREE_PERIODS[0],
                             {"valid_from": "2026-06-01", "valid_to": None, "wage": 1200}]
    assert (body["entries"], body["first_day"]) == (1, "2026-10-05")


@pytest.mark.postgres
@pytest.mark.parametrize("valid_from, detail", [
    ("2026-01-01", "The first rate can't be removed: no earlier rate takes its place."),
    ("2026-07-01", "No rate change starts on 1 Jul 2026."),
])
def test_the_first_period_and_a_day_no_period_starts_on_are_not_removable(
        client, app_db, tmp_path, valid_from, detail):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")
    costs = _costs(db)

    response = client.post(f"/api/customers/{acme}/rates/remove",
                           json={"valid_from": valid_from})

    assert (response.status_code, response.json()) == (409, {"detail": detail})
    assert _rates(client, acme) == THREE_PERIODS
    assert _costs(db) == costs


@pytest.mark.postgres
def test_a_repeated_removal_with_the_same_request_id_counts_once(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")
    body = {"valid_from": "2026-06-01", "request_id": "0f1e2d3c-4b5a-4968-8776-655443322110"}

    first = client.post(f"/api/customers/{acme}/rates/remove", json=body)
    db.set_customer_rate("Acme", 1200, "2026-06-01")  # the change made again elsewhere
    again = client.post(f"/api/customers/{acme}/rates/remove", json=body)

    assert (first.status_code, again.json()) == (200, first.json())
    assert _rates(client, acme) == THREE_PERIODS  # not removed again


# ── Each user's own, sign-in and the cross-site guard ───────────────────────


@pytest.mark.postgres
def test_another_users_customer_is_not_found(client, app_db, hosted, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    ada = {ACCESS_HEADER: token(sub=ADA)}
    acme = _customer(db, "Acme")
    costs = _costs(db)

    preview = client.post(f"/api/customers/{acme}/rate-preview", headers=ada,
                          json={"wage": 1100, "valid_from": "2026-07-01"})
    update = client.put(f"/api/customers/{acme}", headers=ada, json=_update(
        db, "Acme", rate={"wage": 1100, "valid_from": "2026-07-01"}))
    remove = client.post(f"/api/customers/{acme}/rates/remove", headers=ada,
                         json={"valid_from": "2026-06-01"})

    for response in (preview, update, remove):
        assert (response.status_code, response.json()) == (404, {"detail": "No such customer"})
    assert [(p.valid_from, p.wage) for p in db.get_customer_details(acme).rates] == [
        (date(2026, 1, 1), 1000), (date(2026, 6, 1), 1200), (date(2026, 10, 1), 1300)]
    assert _costs(db) == costs


@pytest.mark.postgres
def test_cross_site_rate_requests_are_refused(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    cross = {"Sec-Fetch-Site": "cross-site"}
    acme = _customer(db, "Acme")

    preview = client.post(f"/api/customers/{acme}/rate-preview", headers=cross,
                          json={"wage": 1100, "valid_from": "2026-07-01"})
    update = client.put(f"/api/customers/{acme}", headers=cross, json=_update(
        db, "Acme", rate={"wage": 1100, "valid_from": "2026-07-01"}))
    remove = client.post(f"/api/customers/{acme}/rates/remove", headers=cross,
                         json={"valid_from": "2026-06-01"})

    assert (preview.status_code, update.status_code, remove.status_code) == (403, 403, 403)
    assert _rates(client, acme) == THREE_PERIODS


def test_the_rate_routes_need_a_sign_in(client, hosted):
    for response in (client.post("/api/customers/1/rate-preview",
                                 json={"wage": 1100, "valid_from": "2026-07-01"}),
                     client.post("/api/customers/1/rates/remove",
                                 json={"valid_from": "2026-06-01"})):
        assert response.status_code == 401
        assert response.json() == {"detail": "Not signed in"}


# ── A stop, an added entry or an edit at the same time ──────────────────────
#
# Each write runs in a thread of its own, on its own connection from the
# user's pool, as tests/test_api_bonus.py's do. The first is held inside its
# transaction, after the step that writes, until the second waits on the
# customer's row: the rate writes lock it for update, the stops, added
# entries and edits hold it for share.


def _thread(work) -> tuple[threading.Thread, list]:
    """`work()` in a thread of its own; the list gets its answer, or what it raised."""
    done = []

    def run():
        try:
            done.append(work())
        except Exception as e:  # handed to the test
            done.append(e)

    thread = threading.Thread(target=run)
    thread.start()
    return thread, done


def _held_after(monkeypatch, db, step: str) -> tuple[threading.Event, threading.Event]:
    """db's `step` runs, then waits inside its write's transaction, its locks
    held, until released: (held, release)."""
    held, release = threading.Event(), threading.Event()
    real = getattr(db, step)

    def step_then_wait(*args, **kwargs):
        answer = real(*args, **kwargs)
        held.set()
        release.wait(30)
        return answer

    monkeypatch.setattr(db, step, step_then_wait)
    return held, release


def _waits_on_a_customers_row(admin: str) -> bool:
    """Whether a statement on a customer's row waits for a lock, within 10 s."""
    import psycopg

    with psycopg.connect(admin, autocommit=True) as conn:
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if conn.execute("select exists (select from pg_stat_activity "
                            "where datname = current_database() and wait_event_type = 'Lock' "
                            "and query like '%from customers%')").fetchone()[0]:
                return True
            time.sleep(0.05)
    return False


def _one_then_the_other(admin, monkeypatch, db, first, step: str, second) -> tuple:
    """`first()` held after its `step`, then `second()`; then both done. Their
    answers, and whether the second waited on the customer's row (checked
    by the test after what they wrote, so that without the lock the test
    shows what went wrong)."""
    held, release = _held_after(monkeypatch, db, step)
    one, first_done = _thread(first)
    assert held.wait(10), f"the first write never reached {step}"
    other, second_done = _thread(second)
    try:
        waited = _waits_on_a_customers_row(admin)
    finally:
        release.set()
        one.join(30)
        other.join(30)
    for answer in (*first_done, *second_done):
        if isinstance(answer, Exception):
            raise answer
    return first_done[0], second_done[0], waited


def _number(value):
    return None if value is None or value != value else float(value)


def _priced(db, day: int) -> tuple:
    """(wage snapshot, cost, user_bonus) of the one entry dated `day`; cost
    and user_bonus None while it runs."""
    df = db.fetch_query("select wage_snapshot, cost, user_bonus from time_entries "
                        "where deleted_at is null and fk_date = %s", (day,))
    [(wage, cost, user_bonus)] = df.itertuples(index=False)
    return int(wage), _number(cost), _number(user_bonus)


RATE_WRITES = {
    # Build 2's Change rate: 1100 from 1 Jul. Re-prices 1 Jul and 15 Jul.
    "a change": (lambda db, acme: db.change_customer(
        acme, "Acme", KEEP_COLOR, None, None, None, [], 1100, "2026-07-01").entries_repriced,
        (1100, 2200.0, 220.0), False),
    # The change on 1 Jun removed: 1000 up to 30 Sep. Re-prices 1 Jul and 15 Jul.
    "a removal": (lambda db, acme: db.remove_rate_change(acme, "2026-06-01").entries,
                  (1000, 2000.0, 200.0), False),
    # NiceGUI's rate: 1100 from 1 Jul, as "a change".
    "NiceGUI's rate": (lambda db, acme: db.set_customer_rate(
        "Acme", 1100, "2026-07-01")["entries"], (1100, 2200.0, 220.0), True),
}
"""How the rate is written: (the write, answering how many entries it
re-priced; a 2-hour entry on 20 Jul after it, as _priced gives it; whether
the count includes a running timer, as NiceGUI's always has)."""

STOPS = {
    "the API's stop": lambda db, cid, pid: db.stop_timer(pid, end_time=datetime(2026, 7, 20, 11)),
    "NiceGUI's stop": lambda db, cid, pid: db.insert_time_row(cid, pid,
                                                               end_time="2026-07-20 11:00"),
}
"""A stop at 11:00 of the timer started at 09:00 on 20 Jul."""


@pytest.mark.postgres
@pytest.mark.parametrize("write", RATE_WRITES)
@pytest.mark.parametrize("stop", STOPS)
@pytest.mark.parametrize("first", ["the rate", "the stop"])
def test_a_stop_and_a_rate_write_at_the_same_time_take_turns(app_db, tmp_path, monkeypatch,
                                                             first, stop, write):
    """Either way the stopped entry has the new rate's cost and its bonus: a
    stop that comes second waits and prices it at the new wage snapshot, and
    a rate write that comes second waits and re-prices the ended entry (and
    counts it) instead of clearing its cost and user_bonus as a running
    timer's."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme, build = _customer(db, "Acme"), _ids(db, "Acme", "Build")
    db.insert_timer_start_row(*build, "2026-07-20 09:00")  # at 1200
    rate_write, priced, counts_running = RATE_WRITES[write]

    def write_rate():
        return rate_write(db, acme)

    def stopping():
        return STOPS[stop](db, *build)

    if first == "the rate":
        repriced, _, waited = _one_then_the_other(app_db, monkeypatch, db, write_rate,
                                                  "_apply_rate_plan", stopping)
    else:
        _, repriced, waited = _one_then_the_other(app_db, monkeypatch, db, stopping, "_stop",
                                                  write_rate)

    assert _priced(db, 20260720) == priced
    # The entry stopped before the rate write is counted; a running timer only by NiceGUI's.
    assert repriced == 2 + (first == "the stop" or counts_running)
    assert waited, "the second write did not wait on the customer's row"


PRICED_WRITES = {
    "the API's edit": (lambda db, cid, pid, tid: db.edit_finished_entry(
        tid, datetime(2026, 7, 15, 9), datetime(2026, 7, 15, 11)),
        "_edit_time_entry", 20260715, False),
    "NiceGUI's edit": (lambda db, cid, pid, tid: db.update_time_entry(
        tid, "2026-07-15 09:00", "2026-07-15 11:00"), "_edit_time_entry", 20260715, False),
    "the API's add": (lambda db, cid, pid, tid: db.add_time_entry(
        pid, datetime(2026, 7, 20, 9), datetime(2026, 7, 20, 11)), "_stop", 20260720, True),
    "NiceGUI's add": (lambda db, cid, pid, tid: db.insert_manual_time_row(
        cid, pid, "2026-07-20 09:00", "2026-07-20 11:00"), "_stop", 20260720, True),
}
"""The other writes that price an entry: (the write, given Build's ids and
the key of the 1.5-hour entry on 15 Jul, which the edits make 2 hours long;
the step after which it has written; the day of its 2-hour entry; whether
that entry is a new one)."""


@pytest.mark.postgres
@pytest.mark.parametrize("entry_write", PRICED_WRITES)
@pytest.mark.parametrize("first", ["the rate", "the entry"])
def test_an_edit_or_an_added_entry_and_a_rate_change_take_turns(app_db, tmp_path, monkeypatch,
                                                                first, entry_write):
    """As with a stop: the 2-hour entry ends up at the new rate, 1100, with
    its bonus, whichever comes first. A rate change that comes second
    re-prices the edited entry's new times, or the new entry (and counts
    it)."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme, build = _customer(db, "Acme"), _ids(db, "Acme", "Build")
    edited = int(db.fetch_query("select key_time_entry from time_entries "
                                "where fk_date = 20260715").iloc[0, 0])
    write, step, day, new = PRICED_WRITES[entry_write]
    rate_write, priced, _ = RATE_WRITES["a change"]

    def write_rate():
        return rate_write(db, acme)

    def pricing():
        return write(db, *build, edited)

    if first == "the rate":
        repriced, _, waited = _one_then_the_other(app_db, monkeypatch, db, write_rate,
                                                  "_apply_rate_plan", pricing)
    else:
        _, repriced, waited = _one_then_the_other(app_db, monkeypatch, db, pricing, step,
                                                  write_rate)

    assert _priced(db, day) == priced
    assert repriced == 2 + (first == "the entry" and new)
    assert waited, "the second write did not wait on the customer's row"


@pytest.mark.postgres
@pytest.mark.parametrize("write", RATE_WRITES)
@pytest.mark.parametrize("first", ["the rate", "the start"])
def test_a_start_from_a_past_time_and_a_rate_write_take_turns(app_db, tmp_path, monkeypatch,
                                                              first, write):
    """NiceGUI's Start from past time (insert_timer_start_row) on 20 Jul at
    the same time as a rate change or removal (spec next-ui-build-3, ticket
    18): the running timer ends up with the rate in force on its start day,
    whichever comes first. A start that comes second waits and reads the new
    wage; a rate write that comes second waits and re-prices the new entry
    (counted only by NiceGUI's, which counts a running timer)."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme, build = _customer(db, "Acme"), _ids(db, "Acme", "Build")
    rate_write, (wage, _, _), counts_running = RATE_WRITES[write]

    def write_rate():
        return rate_write(db, acme)

    def starting():
        return db.insert_timer_start_row(*build, "2026-07-20 09:00")

    if first == "the rate":
        repriced, _, waited = _one_then_the_other(app_db, monkeypatch, db, write_rate,
                                                  "_apply_rate_plan", starting)
    else:
        _, repriced, waited = _one_then_the_other(app_db, monkeypatch, db, starting, "_start",
                                                  write_rate)

    assert _priced(db, 20260720) == (wage, None, None)
    assert repriced == 2 + (first == "the start" and counts_running)
    assert waited, "the second write did not wait on the customer's row"


def _pasted(*rows):
    """Entries as src/paste_import.parse makes them: (day, customer, project,
    hours), each with only hours, so placed from 08:00."""
    return [Entry(n, date.fromisoformat(day), customer, project, Decimal(str(hours)), None, None,
                  "") for n, (day, customer, project, hours) in enumerate(rows, start=2)]


@pytest.mark.postgres
@pytest.mark.parametrize("write", RATE_WRITES)
@pytest.mark.parametrize("first", ["the rate", "the import"])
def test_a_pasted_import_and_a_rate_write_take_turns(app_db, tmp_path, monkeypatch, first,
                                                     write):
    """A pasted import with 2 hours on Acme's Build on 20 Jul, and an entry
    on Initech, which it creates, at the same time as a rate write on Acme
    (spec next-ui-build-3, ticket 18): the imported entry ends up at the new
    rate with its bonus, whichever comes first. An import that comes second
    waits on Acme's row and reads the new wage; a rate write that comes
    second waits and re-prices the imported entry (and counts it)."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer(db, "Acme")
    rate_write, priced, _ = RATE_WRITES[write]
    entries = _pasted(("2026-07-20", "Acme", "Build", 2), ("2026-07-21", "Initech", "Ops", 1))

    def write_rate():
        return rate_write(db, acme)

    def importing():
        return db.import_pasted_entries(entries, rates={"Initech": 900})

    if first == "the rate":
        repriced, imported, waited = _one_then_the_other(
            app_db, monkeypatch, db, write_rate, "_apply_rate_plan", importing)
    else:
        imported, repriced, waited = _one_then_the_other(
            app_db, monkeypatch, db, importing, "_snapshots", write_rate)

    assert (imported["entries"], imported["customers"]) == (2, ["Initech"])
    assert _priced(db, 20260720) == priced
    assert _priced(db, 20260721) == (900, 900.0, 90.0)
    assert repriced == 2 + (first == "the import")
    assert waited, "the second write did not wait on the customer's row"


# ── The data layer ──────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_niceguis_rate_methods_are_as_they_were(app_db, tmp_path):
    """The new methods share set_customer_rate's plan (spec C5): NiceGUI's
    preview still names its keys as before and counts a running timer among
    the entries it re-prices, as it always has."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    db.insert_timer_start_row(*_ids(db, "Acme", "Build"), "2026-07-20 09:00")

    plan = db.preview_customer_rate("Acme", 1100, "2026-07-01")
    done = db.set_customer_rate("Acme", 1000, "2026-06-01")

    assert set(plan) == {"customer_name", "currency", "wage", "valid_from", "before", "after",
                         "entries", "effects", "first_day", "last_day", "cost_before",
                         "cost_after"}
    assert (plan["customer_name"], plan["entries"], plan["last_day"]) == (
        "Acme", 3, date(2026, 7, 20))
    assert done["entries"] == 3
    assert _costs(db)[4] == (20260720, 1000, None)
