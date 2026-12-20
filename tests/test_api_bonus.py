"""The Bonus drawer's API (spec next-ui-build-3, ticket 08; decision 42):
GET /api/bonus answers the current bonus (the period that covers today on the
user's calendar) and every period, POST
/api/bonus/preview tells what a bonus from a day would re-price and changes
nothing, POST /api/bonus saves it, and POST /api/bonus/remove gives a change's
days to the period before it (the first period has none: 409).

A change from a day ends the open period the day before; each finished entry
dated from then whose bonus it changes gets the new bonus_pct_snapshot and a
user_bonus from its own wage snapshot, so NiceGUI's Time Tracker, which sums
user_bonus (get_customer_ui_list), shows what the preview said, per currency.
A running timer takes the new bonus but is not counted. A date on or before
the latest period's start and the bonus it already is are 409s, the refusal
naming a later period as one that starts; a percent outside 0 to 100 a 422.
A removal changes only the removed change's days: a gap before it keeps no
bonus. A start or a stop at the same time as a change or a removal takes
turns with it (review of 2026-12-20): whichever comes second waits, and the
entry ends up with the new bonus either way. Request ids make a repeat count
once; row-level security keeps each user's bonus and entries their own.
NiceGUI's insert_bonus is as it was (C4).

The app is put together as main.py does it (main.install_routes) on a plain
FastAPI app; its users live on throwaway databases of the dev Postgres, hosted
ones carrying simulated Access tokens (tests/_access.py).
"""

import logging
import threading
import time
from collections import defaultdict
from datetime import date, datetime, timezone
from decimal import Decimal

import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, CONFIG, token, verifier
from src import api, auth, clock
from src import globals as wt_globals
from src.api import routes_bonus
from src.api.requests import RequestIds
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.pg_database import InvalidBonus


class _App(FastAPI):
    """The app as NiceGUI gives it: FastAPI plus on_startup (the heartbeat's)."""

    def on_startup(self, handler):
        self.startup = handler


@pytest.fixture
def client(monkeypatch) -> TestClient:
    """The app as main.py sets it up, with the switch on, no tracker engine
    and no request ids kept from another test."""
    monkeypatch.setenv(api.SWITCH, "1")
    monkeypatch.setattr(routes_bonus, "REQUESTS", RequestIds())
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


SEED_PERIODS = [
    {"valid_from": "2026-06-01", "valid_to": None, "percent": 10.0},
    {"valid_from": "2026-01-01", "valid_to": "2026-05-31", "percent": 8.0},
]
"""The seed's bonus periods, newest first."""


def _seed(db, bonus: bool = True) -> None:
    """With `bonus`: 8 % from 2026-01-01 and 10 % from 2026-06-01, as NiceGUI
    adds them. Acme in SEK at 1000/h, its Build's entries: 2 h on 2026-05-20
    (at 8 %: 160 SEK of bonus), 1 h on 2026-06-15 (100), 2 h on 2026-07-01
    (200) and 1.5 h on 2026-08-03 (150). Globex in EUR at 100/h, its Ops' 3 h
    on 2026-07-15 (30 EUR)."""
    if bonus:
        db.insert_bonus("2026-01-01", 8)
        db.insert_bonus("2026-06-01", 10)
    db.insert_customer("Acme", "2025-01-01", 1000)
    db.insert_project("Acme", "Build")
    for start, end in (("2026-05-20 09:00", "2026-05-20 11:00"),
                       ("2026-06-15 09:00", "2026-06-15 10:00"),
                       ("2026-07-01 09:00", "2026-07-01 11:00"),
                       ("2026-08-03 09:00", "2026-08-03 10:30")):
        db.insert_manual_time_row(*_ids(db, "Acme", "Build"), start, end)
    db.insert_customer("Globex", "2025-01-01", 100, currency="EUR")
    db.insert_project("Globex", "Ops")
    db.insert_manual_time_row(*_ids(db, "Globex", "Ops"), "2026-07-15 09:00", "2026-07-15 12:00")


def _ids(db, customer: str, project: str) -> tuple[int, int]:
    df = db.get_data_input_list()
    row = df[(df.customer_name == customer) & (df.project_name == project)].iloc[0]
    return int(row.customer_id), int(row.project_id)


def _entries(db) -> list[tuple]:
    """(date, bonus snapshot, user_bonus) of every entry, oldest first;
    user_bonus None while it runs."""
    df = db.fetch_query("select fk_date, bonus_pct_snapshot, user_bonus from time_entries "
                        "where deleted_at is null order by started_at")
    return [(int(d), round(float(b), 4), None if u != u else float(u))
            for d, b, u in df.itertuples(index=False)]


def _on(db, day: int) -> tuple:
    """The one entry dated `day`, as _entries gives it."""
    (entry,) = [e for e in _entries(db) if e[0] == day]
    return entry


def _niceguis_bonus(db, first: str, last: str) -> dict[str, float]:
    """The bonus per currency between two days, as NiceGUI's Time Tracker
    sums it (get_customer_ui_list: user_bonus, per project)."""
    totals = defaultdict(float)
    for row in db.get_customer_ui_list(first.replace("-", ""), last.replace("-", "")
                                       ).itertuples():
        totals[row.currency] += float(row.user_bonus)
    return {currency: round(total, 2) for currency, total in totals.items()}


def _periods(client) -> list[dict]:
    return client.get("/api/bonus").json()["periods"]


# ── GET /api/bonus ──────────────────────────────────────────────────────────


def _freeze(monkeypatch, instant: datetime) -> None:
    """Now is `instant` (UTC), on every user's own clock."""
    monkeypatch.setattr(clock, "now_in",
                        lambda tz: instant.astimezone(tz).replace(tzinfo=None))


MID_SEPTEMBER = datetime(2026, 9, 15, 10, 0, tzinfo=timezone.utc)
"""A day in the seed's 10 % period."""


@pytest.mark.postgres
def test_the_current_bonus_is_the_period_that_covers_today(client, app_db, tmp_path,
                                                           monkeypatch):
    _seed(_data_layer(1, tmp_path))
    _freeze(monkeypatch, MID_SEPTEMBER)

    response = client.get("/api/bonus")

    assert response.status_code == 200
    assert response.json() == {"current": {"percent": 10.0, "valid_from": "2026-06-01"},
                               "periods": SEED_PERIODS}


@pytest.mark.postgres
def test_without_a_bonus_there_is_none(client, app_db, tmp_path):
    _seed(_data_layer(1, tmp_path), bonus=False)

    assert client.get("/api/bonus").json() == {"current": None, "periods": []}


@pytest.mark.postgres
def test_a_change_dated_next_month_leaves_the_current_bonus_at_todays(client, app_db,
                                                                      tmp_path, monkeypatch):
    """What a timer started today gets, as _snapshots looks it up: the Bonus
    button shows that, not next month's."""
    _seed(_data_layer(1, tmp_path))
    _freeze(monkeypatch, MID_SEPTEMBER)

    saved = client.post("/api/bonus", json={"percent": 12, "valid_from": "2026-10-01"})
    body = client.get("/api/bonus").json()

    assert saved.status_code == 200
    assert body["current"] == {"percent": 10.0, "valid_from": "2026-06-01"}
    assert body["periods"] == [
        {"valid_from": "2026-10-01", "valid_to": None, "percent": 12.0},  # the future one first
        {"valid_from": "2026-06-01", "valid_to": "2026-09-30", "percent": 10.0},
        SEED_PERIODS[1]]


@pytest.mark.postgres
def test_a_last_period_that_has_ended_is_no_current_bonus(client, app_db, tmp_path,
                                                          monkeypatch):
    """The importer copies 5.x's end dates as they are: an ended last period
    leaves no bonus today."""
    _data_layer(1, tmp_path).import_export({"tables": {"bonuses": [
        {"key_bonus": 7, "bonus_pct": "0.0800", "valid_from": "2026-01-01",
         "valid_to": "2026-03-31"}]}})
    _freeze(monkeypatch, MID_SEPTEMBER)

    assert client.get("/api/bonus").json() == {
        "current": None,
        "periods": [{"valid_from": "2026-01-01", "valid_to": "2026-03-31", "percent": 8.0}]}


@pytest.mark.postgres
@pytest.mark.parametrize("zone, current", [
    # 00:30 on 1 Jul in Stockholm, while UTC is still 30 Jun: the user's day.
    ("Europe/Stockholm", {"percent": 12.0, "valid_from": "2026-07-01"}),
    # 18:30 on 30 Jun in New York at that instant: still June there.
    ("America/New_York", {"percent": 10.0, "valid_from": "2026-06-01"}),
])
def test_today_is_the_users_near_midnight(client, app_db, tmp_path, monkeypatch, zone,
                                          current):
    db = _data_layer(1, tmp_path)
    _seed(db)
    db.change_bonus(12, "2026-07-01")
    db.set_user_timezone(zone)
    _freeze(monkeypatch, datetime(2026, 6, 30, 22, 30, tzinfo=timezone.utc))

    assert client.get("/api/bonus").json()["current"] == current


# ── POST /api/bonus/preview ─────────────────────────────────────────────────


@pytest.mark.postgres
def test_the_preview_tells_what_a_bonus_from_a_past_day_re_prices_per_currency(
        client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    entries = _entries(db)

    response = client.post("/api/bonus/preview", json={"percent": 12, "valid_from": "2026-07-01"})

    assert response.status_code == 200
    assert response.json() == {
        "percent": 12.0, "valid_from": "2026-07-01",
        "before": SEED_PERIODS,
        # The open period ends the day before.
        "after": [{"valid_from": "2026-07-01", "valid_to": None, "percent": 12.0},
                  {"valid_from": "2026-06-01", "valid_to": "2026-06-30", "percent": 10.0},
                  SEED_PERIODS[1]],
        "entries": 3, "first_day": "2026-07-01", "last_day": "2026-08-03",
        "amounts": [{"currency": "EUR", "entries": 1, "before": 30.0, "after": 36.0},
                    {"currency": "SEK", "entries": 2, "before": 350.0, "after": 420.0}],
    }
    assert _periods(client) == SEED_PERIODS  # nothing changed
    assert _entries(db) == entries


@pytest.mark.postgres
def test_the_preview_of_a_day_ahead_re_prices_nothing(client, app_db, tmp_path):
    _seed(_data_layer(1, tmp_path))

    body = client.post("/api/bonus/preview",
                       json={"percent": 12.5, "valid_from": "2026-12-01"}).json()

    assert body["after"][0] == {"valid_from": "2026-12-01", "valid_to": None, "percent": 12.5}
    assert (body["entries"], body["first_day"], body["last_day"], body["amounts"]) == (
        0, None, None, [])


@pytest.mark.postgres
@pytest.mark.parametrize("path", ["/api/bonus/preview", "/api/bonus"])
@pytest.mark.parametrize("percent, valid_from, detail", [
    (12, "2026-06-01", "Pick a date after 1 Jun 2026, when 10 % started."),  # its start
    (12, "2026-03-01", "Pick a date after 1 Jun 2026, when 10 % started."),  # before it
    (10, "2026-07-01", "Your bonus is 10 % already."),
])
def test_a_day_on_or_before_the_current_bonus_and_the_same_percent_are_409(
        client, app_db, tmp_path, path, percent, valid_from, detail):
    db = _data_layer(1, tmp_path)
    _seed(db)
    entries = _entries(db)

    response = client.post(path, json={"percent": percent, "valid_from": valid_from})

    assert (response.status_code, response.json()) == (409, {"detail": detail})
    assert _periods(client) == SEED_PERIODS
    assert _entries(db) == entries


@pytest.mark.postgres
@pytest.mark.parametrize("path", ["/api/bonus/preview", "/api/bonus"])
@pytest.mark.parametrize("zone, now, detail", [
    # 15 Sep: 12 % from 1 Oct is still to come.
    ("Europe/Stockholm", MID_SEPTEMBER, "Pick a date after 1 Oct 2026, when 12 % starts."),
    # 00:30 on 1 Oct in Stockholm, while UTC is still 30 Sep: it starts today, so it started.
    ("Europe/Stockholm", datetime(2026, 9, 30, 22, 30, tzinfo=timezone.utc),
     "Pick a date after 1 Oct 2026, when 12 % started."),
    # 18:30 on 30 Sep in New York at that instant: still to come there.
    ("America/New_York", datetime(2026, 9, 30, 22, 30, tzinfo=timezone.utc),
     "Pick a date after 1 Oct 2026, when 12 % starts."),
])
def test_the_refusal_names_a_period_after_today_as_one_that_starts(
        client, app_db, tmp_path, monkeypatch, path, zone, now, detail):
    db = _data_layer(1, tmp_path)
    _seed(db)
    db.change_bonus(12, "2026-10-01")
    db.set_user_timezone(zone)
    _freeze(monkeypatch, now)
    periods = _periods(client)

    response = client.post(path, json={"percent": 14, "valid_from": "2026-09-20"})

    assert (response.status_code, response.json()) == (409, {"detail": detail})
    assert _periods(client) == periods


@pytest.mark.postgres
@pytest.mark.parametrize("path", ["/api/bonus/preview", "/api/bonus"])
@pytest.mark.parametrize("body", [
    {"percent": -1, "valid_from": "2026-07-01"},
    {"percent": 100.5, "valid_from": "2026-07-01"},
    {"percent": "ten", "valid_from": "2026-07-01"},
    {"percent": 12, "valid_from": "2026-13-01"},
    {"percent": 12},
    {"valid_from": "2026-07-01"},
])
def test_a_bad_value_is_422_and_changes_nothing(client, app_db, tmp_path, path, body):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.post(path, json=body)

    assert response.status_code == 422
    assert _periods(client) == SEED_PERIODS


# ── POST /api/bonus ─────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_a_change_does_what_the_preview_said_and_niceguis_totals_follow(client, app_db,
                                                                        tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    preview = client.post("/api/bonus/preview",
                          json={"percent": 12, "valid_from": "2026-07-01"}).json()
    totals = _niceguis_bonus(db, preview["first_day"], preview["last_day"])

    response = client.post("/api/bonus", json={"percent": 12, "valid_from": "2026-07-01"})

    assert (response.status_code, response.json()) == (200, preview)
    assert client.get("/api/bonus").json() == {
        "current": {"percent": 12.0, "valid_from": "2026-07-01"}, "periods": preview["after"]}
    assert _entries(db) == [(20260520, 0.08, 160.0), (20260615, 0.1, 100.0),
                            (20260701, 0.12, 240.0), (20260715, 0.12, 36.0),
                            (20260803, 0.12, 180.0)]
    # What NiceGUI's /time sums from user_bonus, per currency, is the preview's.
    amounts = {a["currency"]: a for a in preview["amounts"]}
    assert totals == {currency: a["before"] for currency, a in amounts.items()}
    assert _niceguis_bonus(db, preview["first_day"], preview["last_day"]) == {
        currency: a["after"] for currency, a in amounts.items()}


@pytest.mark.postgres
def test_with_no_bonus_yet_any_day_starts_the_first_period(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db, bonus=False)

    body = client.post("/api/bonus", json={"percent": 5, "valid_from": "2020-01-01"}).json()

    assert (body["before"], body["after"]) == (
        [], [{"valid_from": "2020-01-01", "valid_to": None, "percent": 5.0}])
    assert body["entries"] == 5
    assert body["amounts"] == [
        {"currency": "EUR", "entries": 1, "before": 0.0, "after": 15.0},
        {"currency": "SEK", "entries": 4, "before": 0.0, "after": 325.0}]
    assert [b for _, b, _ in _entries(db)] == [0.05] * 5


@pytest.mark.postgres
def test_after_a_period_that_has_ended_the_same_percent_starts_again(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db, bonus=False)
    db.insert_bonus("2026-01-01", 8)
    db.execute_query("update bonuses set valid_to = '2026-03-31'")

    body = client.post("/api/bonus", json={"percent": 8, "valid_from": "2026-06-01"}).json()

    assert body["after"] == [
        {"valid_from": "2026-06-01", "valid_to": None, "percent": 8.0},
        {"valid_from": "2026-01-01", "valid_to": "2026-03-31", "percent": 8.0}]  # kept
    # The entries from June had no bonus; the one in May, in the gap, still has none.
    assert (body["entries"], body["first_day"]) == (4, "2026-06-15")
    assert [b for _, b, _ in _entries(db)] == [0.0, 0.08, 0.08, 0.08, 0.08]


@pytest.mark.postgres
def test_a_running_timer_takes_the_new_bonus_but_is_not_counted(client, app_db, tmp_path):
    """A running timer has no user_bonus yet: it takes the new bonus, and is
    priced at it when it stops."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    build = _ids(db, "Acme", "Build")
    db.insert_timer_start_row(*build, "2026-07-20 09:00")

    preview = client.post("/api/bonus/preview",
                          json={"percent": 12, "valid_from": "2026-07-01"}).json()
    saved = client.post("/api/bonus", json={"percent": 12, "valid_from": "2026-07-01"}).json()

    assert saved == preview
    assert (saved["entries"], saved["last_day"]) == (3, "2026-08-03")
    assert saved["amounts"][1] == {"currency": "SEK", "entries": 2, "before": 350.0,
                                   "after": 420.0}
    assert _on(db, 20260720) == (20260720, 0.12, None)  # still running, at the new bonus
    db.insert_time_row(*build, end_time="2026-07-20 11:00")
    assert _on(db, 20260720) == (20260720, 0.12, 240.0)


@pytest.mark.postgres
def test_a_repeated_change_with_the_same_request_id_counts_once(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    body = {"percent": 12, "valid_from": "2026-07-01",
            "request_id": "6b1d0c2e-5f4a-4e39-8d27-1c0b9a876543"}

    first = client.post("/api/bonus", json=body)
    db.remove_bonus_change("2026-07-01")  # taken back elsewhere
    again = client.post("/api/bonus", json=body)

    assert (first.status_code, again.json()) == (200, first.json())
    assert _periods(client) == SEED_PERIODS  # not changed again


# ── POST /api/bonus/remove ──────────────────────────────────────────────────


@pytest.mark.postgres
def test_removing_a_change_gives_its_days_back_to_the_period_before(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    entries = _entries(db)
    saved = client.post("/api/bonus", json={"percent": 12, "valid_from": "2026-07-01"}).json()

    response = client.post("/api/bonus/remove", json={"valid_from": "2026-07-01"})

    assert response.status_code == 200
    assert response.json() == {
        "percent": 10.0, "valid_from": "2026-07-01",
        "before": saved["after"], "after": SEED_PERIODS,
        "entries": 3, "first_day": "2026-07-01", "last_day": "2026-08-03",
        "amounts": [{"currency": "EUR", "entries": 1, "before": 36.0, "after": 30.0},
                    {"currency": "SEK", "entries": 2, "before": 420.0, "after": 350.0}],
    }
    assert _periods(client) == SEED_PERIODS
    assert _entries(db) == entries  # re-priced back
    # The removed period is kept as history.
    assert db.fetch_query("select valid_from from bonuses where deleted_at is not null"
                          ).valid_from.tolist() == [date(2026, 7, 1)]


@pytest.mark.postgres
def test_removing_a_change_in_the_middle_gives_the_period_before_its_days_only(
        client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    client.post("/api/bonus", json={"percent": 12, "valid_from": "2026-07-01"})

    body = client.post("/api/bonus/remove", json={"valid_from": "2026-06-01"}).json()

    assert body["after"] == [
        {"valid_from": "2026-07-01", "valid_to": None, "percent": 12.0},
        {"valid_from": "2026-01-01", "valid_to": "2026-06-30", "percent": 8.0}]
    assert (body["entries"], body["first_day"], body["last_day"]) == (
        1, "2026-06-15", "2026-06-15")
    assert body["amounts"] == [{"currency": "SEK", "entries": 1, "before": 100.0,
                                "after": 80.0}]
    assert [b for _, b, _ in _entries(db)] == [0.08, 0.08, 0.12, 0.12, 0.12]


@pytest.mark.postgres
def test_removing_a_change_after_a_gap_re_prices_only_its_own_days(client, app_db, tmp_path):
    """Imported 5.x data can leave a gap between periods: 10 % to 31 March,
    no bonus in April, 12 % from 1 May. Removing May's change gives its days
    the earlier 10 %, as a period of their own; April keeps no bonus."""
    db = _data_layer(1, tmp_path)
    db.insert_bonus("2026-01-01", 10)
    db.execute_query("update bonuses set valid_to = '2026-03-31'")
    db.insert_bonus("2026-05-01", 12)
    db.insert_customer("Acme", "2025-01-01", 1000)
    db.insert_project("Acme", "Build")
    build = _ids(db, "Acme", "Build")
    db.insert_manual_time_row(*build, "2026-04-15 09:00", "2026-04-15 11:00")  # 2 h, no bonus
    db.insert_manual_time_row(*build, "2026-05-20 09:00", "2026-05-20 11:00")  # 2 h at 12 %
    march = {"valid_from": "2026-01-01", "valid_to": "2026-03-31", "percent": 10.0}

    response = client.post("/api/bonus/remove", json={"valid_from": "2026-05-01"})

    assert response.status_code == 200
    assert response.json() == {
        "percent": 10.0, "valid_from": "2026-05-01",
        "before": [{"valid_from": "2026-05-01", "valid_to": None, "percent": 12.0}, march],
        "after": [{"valid_from": "2026-05-01", "valid_to": None, "percent": 10.0}, march],
        "entries": 1, "first_day": "2026-05-20", "last_day": "2026-05-20",  # May's, not April's
        "amounts": [{"currency": "SEK", "entries": 1, "before": 240.0, "after": 200.0}],
    }
    assert _periods(client) == response.json()["after"]
    assert _entries(db) == [(20260415, 0.0, 0.0),  # unchanged: still no bonus
                            (20260520, 0.1, 200.0)]
    # The removed period is kept as history.
    assert db.fetch_query("select valid_from, bonus_pct::float8 as bonus from bonuses "
                          "where deleted_at is not null").to_dict("records") == [
        {"valid_from": date(2026, 5, 1), "bonus": 0.12}]


@pytest.mark.postgres
@pytest.mark.parametrize("valid_from, detail", [
    ("2026-01-01", "The first bonus can't be removed: no earlier bonus takes its place."),
    ("2026-07-01", "No bonus change starts on 1 Jul 2026."),
])
def test_the_first_period_and_a_day_no_period_starts_on_are_not_removable(
        client, app_db, tmp_path, valid_from, detail):
    db = _data_layer(1, tmp_path)
    _seed(db)
    entries = _entries(db)

    response = client.post("/api/bonus/remove", json={"valid_from": valid_from})

    assert (response.status_code, response.json()) == (409, {"detail": detail})
    assert _periods(client) == SEED_PERIODS
    assert _entries(db) == entries


@pytest.mark.postgres
def test_a_repeated_removal_with_the_same_request_id_counts_once(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    body = {"valid_from": "2026-06-01", "request_id": "a0b1c2d3-e4f5-4a6b-9c8d-7e6f5a4b3c2d"}

    first = client.post("/api/bonus/remove", json=body)
    db.change_bonus(10, "2026-06-01")  # the change made again elsewhere
    again = client.post("/api/bonus/remove", json=body)

    assert (first.status_code, again.json()) == (200, first.json())
    assert _periods(client) == SEED_PERIODS  # not removed again


# ── Each user's own, sign-in and the cross-site guard ───────────────────────


@pytest.mark.postgres
def test_another_users_bonus_and_entries_are_untouched(client, app_db, hosted, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    ada = {ACCESS_HEADER: token(sub=ADA)}
    entries = _entries(db)
    bonus = db.get_bonus()

    hers = client.get("/api/bonus", headers=ada)
    remove = client.post("/api/bonus/remove", headers=ada, json={"valid_from": "2026-06-01"})
    # User 1's periods are not hers: with no bonus yet, any day starts her first.
    change = client.post("/api/bonus", headers=ada,
                         json={"percent": 12, "valid_from": "2026-01-01"})

    assert hers.json() == {"current": None, "periods": []}
    assert (remove.status_code, remove.json()) == (
        409, {"detail": "No bonus change starts on 1 Jun 2026."})
    assert change.status_code == 200
    assert (change.json()["before"], change.json()["entries"]) == ([], 0)  # none of user 1's
    assert client.get("/api/bonus", headers=ada).json()["periods"] == [
        {"valid_from": "2026-01-01", "valid_to": None, "percent": 12.0}]
    assert db.get_bonus() == bonus
    assert _entries(db) == entries


@pytest.mark.postgres
def test_cross_site_bonus_requests_are_refused(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    cross = {"Sec-Fetch-Site": "cross-site"}
    entries = _entries(db)

    responses = (
        client.post("/api/bonus/preview", headers=cross,
                    json={"percent": 12, "valid_from": "2026-07-01"}),
        client.post("/api/bonus", headers=cross, json={"percent": 12, "valid_from": "2026-07-01"}),
        client.post("/api/bonus/remove", headers=cross, json={"valid_from": "2026-06-01"}),
    )

    assert [r.status_code for r in responses] == [403, 403, 403]
    assert _periods(client) == SEED_PERIODS
    assert _entries(db) == entries


def test_the_bonus_routes_need_a_sign_in(client, hosted):
    for response in (client.get("/api/bonus"),
                     client.post("/api/bonus/preview",
                                 json={"percent": 12, "valid_from": "2026-07-01"}),
                     client.post("/api/bonus", json={"percent": 12, "valid_from": "2026-07-01"}),
                     client.post("/api/bonus/remove", json={"valid_from": "2026-06-01"})):
        assert response.status_code == 401
        assert response.json() == {"detail": "Not signed in"}


# ── A start or a stop at the same time ──────────────────────────────────────
#
# Each write runs in a thread of its own, on its own connection from the
# user's pool. The first is held inside its transaction, after the step that
# writes, until the second waits on the user's row: the bonus writes hold it
# for no key update, the starts and stops for share.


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


def _waits_on_the_users_row(admin: str) -> bool:
    """Whether a statement on the user's row waits for a lock, within 10 s."""
    import psycopg

    with psycopg.connect(admin, autocommit=True) as conn:
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if conn.execute("select exists (select from pg_stat_activity "
                            "where datname = current_database() and wait_event_type = 'Lock' "
                            "and query like '%from users%')").fetchone()[0]:
                return True
            time.sleep(0.05)
    return False


def _one_then_the_other(admin, monkeypatch, db, first, step: str, second) -> tuple:
    """`first()` held after its `step`, then `second()`, which must wait on
    the user's row; then both done. Their answers."""
    held, release = _held_after(monkeypatch, db, step)
    one, first_done = _thread(first)
    assert held.wait(10), f"the first write never reached {step}"
    other, second_done = _thread(second)
    try:
        waited = _waits_on_the_users_row(admin)
    finally:
        release.set()
        one.join(30)
        other.join(30)
    for answer in (*first_done, *second_done):
        if isinstance(answer, Exception):
            raise answer
    assert waited, "the second write did not wait for the first"
    return first_done[0], second_done[0]


BONUS_WRITES = {
    # 12 % from 1 Jul: the entry on 20 Jul at 12 %; 2 h at 1000 SEK, 240 of
    # bonus. The finished entries it re-prices: 1 Jul, 15 Jul (Globex), 3 Aug.
    "a change": (lambda db: db.change_bonus(12, "2026-07-01"), 0.12, 240.0, 3),
    # The change on 1 Jun removed: 8 % from 1 Jan on; 160. Re-prices 15 Jun too.
    "a removal": (lambda db: db.remove_bonus_change("2026-06-01"), 0.08, 160.0, 4),
}
"""How the bonus is written: (the write, the snapshot and user_bonus of a
2-hour entry on 20 Jul after it, how many finished entries it re-prices
without that one)."""

STOPS = {
    "the API's stop": lambda db, cid, pid: db.stop_timer(pid, end_time=datetime(2026, 7, 20, 11)),
    "NiceGUI's stop": lambda db, cid, pid: db.insert_time_row(cid, pid,
                                                               end_time="2026-07-20 11:00"),
}
"""A stop at 11:00 of the timer started at 09:00 on 20 Jul."""

STARTS = {
    "the API's start": lambda db, cid, pid: db.start_timer(
        pid, datetime(2026, 7, 20, 7, 0, tzinfo=timezone.utc)),
    "NiceGUI's start": lambda db, cid, pid: db.insert_timer_start_row(cid, pid,
                                                                       "2026-07-20 09:00"),
}
"""A timer started at 09:00 on 20 Jul, in Stockholm."""


@pytest.mark.postgres
@pytest.mark.parametrize("write", BONUS_WRITES)
@pytest.mark.parametrize("stop", STOPS)
@pytest.mark.parametrize("first", ["the bonus", "the stop"])
def test_a_stop_and_a_bonus_write_at_the_same_time_take_turns(app_db, tmp_path, monkeypatch,
                                                               first, stop, write):
    """Either way the stopped entry has the new bonus and its user_bonus: a
    stop that comes second prices it at the new snapshot, and a bonus write
    that comes second re-prices the ended entry (and counts it) instead of
    clearing its user_bonus."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    build = _ids(db, "Acme", "Build")
    db.insert_timer_start_row(*build, "2026-07-20 09:00")  # at 10 %
    bonus_write, snapshot, user_bonus, repriced = BONUS_WRITES[write]

    def write_bonus():
        return bonus_write(db)

    def stopping():
        return STOPS[stop](db, *build)

    if first == "the bonus":
        plan, _ = _one_then_the_other(app_db, monkeypatch, db, write_bonus,
                                      "_apply_bonus_plan", stopping)
    else:
        _, plan = _one_then_the_other(app_db, monkeypatch, db, stopping, "_stop", write_bonus)

    assert _on(db, 20260720) == (20260720, snapshot, user_bonus)
    # A running timer is not counted; the entry stopped before the bonus write is.
    assert plan.entries == repriced + (first == "the stop")


@pytest.mark.postgres
@pytest.mark.parametrize("write", BONUS_WRITES)
@pytest.mark.parametrize("start", STARTS)
@pytest.mark.parametrize("first", ["the bonus", "the start"])
def test_a_start_and_a_bonus_write_at_the_same_time_take_turns(app_db, tmp_path, monkeypatch,
                                                                first, start, write):
    """Either way the started timer has the new bonus: a start that comes
    second reads the new periods, and a bonus write that comes second sees
    the new entry and gives it the new snapshot."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    build = _ids(db, "Acme", "Build")
    bonus_write, snapshot, _, repriced = BONUS_WRITES[write]

    def write_bonus():
        return bonus_write(db)

    def starting():
        return STARTS[start](db, *build)

    if first == "the bonus":
        plan, _ = _one_then_the_other(app_db, monkeypatch, db, write_bonus,
                                      "_apply_bonus_plan", starting)
    else:
        _, plan = _one_then_the_other(app_db, monkeypatch, db, starting, "_start", write_bonus)

    assert _on(db, 20260720) == (20260720, snapshot, None)  # running, at the new bonus
    assert plan.entries == repriced


# ── The data layer ──────────────────────────────────────────────────────────


@pytest.mark.postgres
@pytest.mark.parametrize("percent", [-1, 100.01, float("nan"), "ten"])
def test_the_data_layer_refuses_a_percent_outside_0_to_100(app_db, tmp_path, percent):
    db = _data_layer(1, tmp_path)
    _seed(db)

    for method in (db.preview_bonus_change, db.change_bonus):
        with pytest.raises(InvalidBonus, match="from 0 to 100"):
            method(percent, "2026-07-01")
    assert len(db.get_bonus().periods) == 2


@pytest.mark.postgres
def test_a_percent_with_decimals_is_kept_and_named_as_it_is(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    saved = db.change_bonus(12.5, "2026-07-01")
    again = client.post("/api/bonus/preview", json={"percent": 12.5, "valid_from": "2026-08-01"})

    assert saved.percent == Decimal("12.50")
    assert (again.status_code, again.json()) == (409, {"detail": "Your bonus is 12.5 % already."})


@pytest.mark.postgres
def test_niceguis_insert_bonus_is_as_it_was(client, app_db, tmp_path):
    """The new rules are in change_bonus (C4): NiceGUI's insert_bonus still
    closes the open period and re-prices nothing."""
    db = _data_layer(1, tmp_path)
    _seed(db)
    entries = _entries(db)

    db.insert_bonus("2026-07-01", 12)

    assert _periods(client)[:2] == [
        {"valid_from": "2026-07-01", "valid_to": None, "percent": 12.0},
        {"valid_from": "2026-06-01", "valid_to": "2026-06-30", "percent": 10.0}]
    assert _entries(db) == entries
