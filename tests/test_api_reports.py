"""GET /api/reports, the new front end's Reports (spec next-ui-build-4 D1–D5,
D7; ticket 01): the range of each period and offset on the user's calendar,
the figures counted as NiceGUI's Reports counts them (report_totals and
report_amounts agree while no timer runs), a customer filter by key (none =
all), a disabled customer's time counted, a running timer priced at its own
rate, the target from the time settings, and each user's own data only.
Ticket 09: one report read at one moment (one transaction), the tiles adding
up to the breakdown, and a customer id outside 1 to 2^31 - 1 refused.

The app is put together as main.py does it (main.install_routes) on a plain
FastAPI app; its users live on throwaway databases of the dev Postgres, a
hosted one carrying a simulated Access token (tests/_access.py). Time is
frozen by patching clock.now_in, which clock.today_local(zone) reads through:
Wednesday 11 March 2026, 11:30 UTC, when it is already Thursday 12 March in
Auckland. The database's own now() is not frozen, so the running-timer test
runs on the real clock.
"""

import logging
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pandas as pd
import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, BOB, CONFIG, token, verifier
from src import api, auth, clock, report_data, time_settings
from src import globals as wt_globals
from src.api.models import MAX_CUSTOMER_KEY
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.pg_database import PgDatabase

INSTANT = datetime(2026, 3, 11, 11, 30, tzinfo=timezone.utc)  # a Wednesday


class _App(FastAPI):
    """The app as NiceGUI gives it: FastAPI plus on_startup (the heartbeat's)."""

    def on_startup(self, handler):
        self.startup = handler


def _client(monkeypatch) -> TestClient:
    """The app as main.py sets it up, with the switch on."""
    monkeypatch.setenv(api.SWITCH, "1")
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
def frozen(monkeypatch) -> list[str]:
    """The clock stopped at INSTANT; lists the zones it was read in."""
    zones: list[str] = []

    def now_in(tz):
        zones.append(str(tz))
        return INSTANT.astimezone(tz).replace(tzinfo=None)

    monkeypatch.setattr(clock, "now_in", now_in)
    return zones


def _data_layer(user_key: int, tmp_path):
    """The user's shared data layer, the one the API and their tabs use."""
    return wt_globals.QueryEngine(str(tmp_path / "data" / "worktimer.db"),
                                  logging.getLogger("worktimer.tests"), user_key=user_key).db


def _ids(db, customer: str, project: str) -> tuple[int, int]:
    df = db.get_data_input_list()
    row = df[(df.customer_name == customer) & (df.project_name == project)]
    return int(row.iloc[0].customer_id), int(row.iloc[0].project_id)


def _customer_id(db, customer: str) -> int:
    df = db.get_data_input_list()
    return int(df[df.customer_name == customer].iloc[0].customer_id)


def _seed(db) -> None:
    """Acme (SEK, 50 %) with Build and Support, Globex (EUR, 30 %) with Ops,
    Umbrella (USD, no expected %) without projects, and Hooli (SEK) disabled
    after its entry. A 10 % bonus. Entries from March 2025 to today, two on
    work items (one cached), and a deleted one."""
    db.insert_bonus("2025-01-01", 10)
    db.insert_customer("Acme", "2025-01-01", 1000, expected_work_pct=50)
    db.insert_project("Acme", "Build")
    db.insert_project("Acme", "Support")
    db.insert_customer("Globex", "2025-01-01", 120, currency="EUR", expected_work_pct=30)
    db.insert_project("Globex", "Ops")
    db.insert_customer("Umbrella", "2025-01-01", 900, currency="USD")
    db.insert_customer("Hooli", "2025-01-01", 800)
    db.insert_project("Hooli", "Gone")
    acme, build = _ids(db, "Acme", "Build")
    _, support = _ids(db, "Acme", "Support")
    globex, ops = _ids(db, "Globex", "Ops")
    hooli, gone = _ids(db, "Hooli", "Gone")
    for project, customer, start, end, item in [
        (build, acme, "2026-03-11 09:00", "2026-03-11 11:00", 101),   # today: 2 h
        (support, acme, "2026-03-10 08:00", "2026-03-10 09:30", 202),  # yesterday: 1.5 h
        (build, acme, "2026-03-03 13:00", "2026-03-03 14:00", None),   # last week: 1 h
        (ops, globex, "2026-03-09 10:00", "2026-03-09 12:30", None),   # this week: 2.5 h, EUR
        (ops, globex, "2026-02-05 09:00", "2026-02-05 13:00", None),   # February's first days
        (build, acme, "2026-02-20 09:00", "2026-02-20 12:00", None),   # later in February
        (gone, hooli, "2026-03-04 10:00", "2026-03-04 11:00", None),   # disabled below
        (build, acme, "2025-03-05 09:00", "2025-03-05 10:00", None),   # a year ago
        (build, acme, "2025-06-02 09:00", "2025-06-02 12:00", None),   # last year
    ]:
        db.insert_manual_time_row(customer, project, start, end, git_id=item)
    deleted = db.add_time_entry(build, datetime(2026, 3, 11, 7), datetime(2026, 3, 11, 8))
    db.delete_time_entry(deleted.time_id)
    db.update_devops_data(pd.DataFrame([{"customer_name": "Acme", "type": "User Story",
                                         "id": 101, "title": "Login flow", "state": "Active"}]))
    db.disable_customer("Hooli")


def _get(client, headers=None, **params):
    """GET /api/reports; `customer_id` may be a list (repeated)."""
    ids = params.pop("customer_id", None) or []
    query = list(params.items()) + [("customer_id", i) for i in ids]
    return client.get("/api/reports", params=query, headers=headers)


def _money(values) -> dict:
    return {v["currency"]: v["amount"] for v in values}


# ── Each period and offset, as NiceGUI counts it ────────────────────────────


RANGES = [  # Stockholm, 12:30 on Wednesday 11 March 2026
    ("day", 0, ("2026-03-11", "2026-03-11", "2026-03-10", "2026-03-10")),
    ("day", -1, ("2026-03-10", "2026-03-10", "2026-03-09", "2026-03-09")),
    ("week", 0, ("2026-03-09", "2026-03-11", "2026-03-02", "2026-03-04")),
    ("week", -1, ("2026-03-02", "2026-03-08", "2026-02-23", "2026-03-01")),
    ("month", 0, ("2026-03-01", "2026-03-11", "2026-02-01", "2026-02-11")),
    ("month", -1, ("2026-02-01", "2026-02-28", "2026-01-01", "2026-01-31")),
    ("year", 0, ("2026-01-01", "2026-03-11", "2025-01-01", "2025-03-11")),
    ("year", -1, ("2025-01-01", "2025-12-31", "2024-01-01", "2024-12-31")),
]


@pytest.mark.postgres
@pytest.mark.parametrize("period, offset, bounds", RANGES)
@pytest.mark.parametrize("names", [None, ["Acme"], ["Acme", "Hooli"]])
def test_each_period_and_offset_counts_as_niceguis_reports(monkeypatch, app_db, tmp_path, frozen,
                                                          period, offset, bounds, names):
    """Without a running timer the tiles are NiceGUI's report_totals and
    report_amounts for the same range and customers, and so are the deltas
    against the comparison range."""
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    _seed(db)
    ids = [_customer_id(db, name) for name in names] if names else None

    response = _get(client, period=period, offset=offset, customer_id=ids)

    assert response.status_code == 200
    report = response.json()
    rng = report["range"]
    assert (rng["start"], rng["end"], rng["prev_start"], rng["prev_end"]) == bounds
    assert (rng["today"], rng["current"]) == ("2026-03-11", offset == 0)
    assert rng["label"] == {"period": period, "first_day": bounds[0]}

    start, end, prev_start, prev_end = bounds
    [now] = db.report_totals(start, end, names).to_dict("records")
    [before] = db.report_totals(prev_start, prev_end, names).to_dict("records")
    totals = report["totals"]
    assert totals["hours"]["value"] == pytest.approx(now["h"])
    assert (totals["entries"]["value"], totals["active_days"]["value"]) == (now["n"], now["d"])
    amounts = {r["currency"]: r["c"]
               for r in db.report_amounts(start, end, names).to_dict("records")}
    assert _money(totals["amounts"]["values"]) == pytest.approx(amounts)
    assert totals["hours"]["delta"] == (
        pytest.approx((now["h"] - before["h"]) / before["h"] * 100) if before["h"] else None)
    assert totals["entries"]["delta"] == (
        pytest.approx((now["n"] - before["n"]) / before["n"] * 100) if before["n"] else None)
    assert frozen and set(frozen) == {"Europe/Stockholm"}  # the user's zone, not the server's


@pytest.mark.postgres
def test_the_current_month_with_every_customer(monkeypatch, app_db, tmp_path, frozen):
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme, build = _ids(db, "Acme", "Build")
    _, support = _ids(db, "Acme", "Support")
    globex, ops = _ids(db, "Globex", "Ops")
    hooli, gone = _ids(db, "Hooli", "Gone")
    umbrella = _customer_id(db, "Umbrella")

    report = _get(client).json()  # the page opens on the current month

    assert (report["range"]["start"], report["range"]["end"]) == ("2026-03-01", "2026-03-11")
    assert report["customers"] == [
        {"id": acme, "name": "Acme", "color": None, "currency": "SEK",
         "expected_work_pct": 50.0, "enabled": True},
        {"id": globex, "name": "Globex", "color": None, "currency": "EUR",
         "expected_work_pct": 30.0, "enabled": True},
        {"id": hooli, "name": "Hooli", "color": None, "currency": "SEK",  # disabled, with time
         "expected_work_pct": None, "enabled": False},
        {"id": umbrella, "name": "Umbrella", "color": None, "currency": "USD",  # no time
         "expected_work_pct": None, "enabled": True},
    ]
    totals = report["totals"]
    assert totals["hours"] == {"value": 8.0, "delta": 100.0}           # 4 h in 1–11 February
    assert totals["entries"] == {"value": 5, "delta": 400.0}           # the deleted one left out
    assert totals["active_days"] == {"value": 5, "delta": 400.0}
    assert totals["amounts"] == {"values": [{"currency": "EUR", "amount": 300.0},
                                            {"currency": "SEK", "amount": 5300.0}],
                                 "delta": None}                        # two currencies
    assert totals["bonus"] == {"values": [{"currency": "EUR", "amount": 30.0},
                                          {"currency": "SEK", "amount": 530.0}],
                               "delta": None}
    assert report["target"] == {"hours_per_day": 8.0, "percent": 80.0, "workdays": 8,
                                "hours": pytest.approx(51.2)}         # Acme 50 + Globex 30
    assert report["breakdown"] == [
        {"id": acme, "name": "Acme", "currency": "SEK", "hours": 4.5, "amount": 4500.0,
         "projects": [{"id": build, "name": "Build", "hours": 3.0, "amount": 3000.0},
                      {"id": support, "name": "Support", "hours": 1.5, "amount": 1500.0}]},
        {"id": globex, "name": "Globex", "currency": "EUR", "hours": 2.5, "amount": 300.0,
         "projects": [{"id": ops, "name": "Ops", "hours": 2.5, "amount": 300.0}]},
        {"id": hooli, "name": "Hooli", "currency": "SEK", "hours": 1.0, "amount": 800.0,
         "projects": [{"id": gone, "name": "Gone", "hours": 1.0, "amount": 800.0}]},
    ]
    assert report["work_items"] == [
        {"id": 101, "label": "101 - Login flow", "customer_id": acme, "hours": 2.0},
        {"id": 202, "label": "202", "customer_id": acme, "hours": 1.5},  # not cached
    ]
    days = report["days"]
    assert [d["date"] for d in days] == [f"2026-03-{n:02d}" for n in range(1, 12)]
    assert [d["date"][-2:] for d in days if d["workday"]] == [
        "02", "03", "04", "05", "06", "09", "10", "11"]
    assert {d["date"][-2:]: d["hours"] for d in days if d["hours"]} == {
        "03": {str(acme): 1.0}, "04": {str(hooli): 1.0}, "09": {str(globex): 2.5},
        "10": {str(acme): 1.5}, "11": {str(acme): 2.0}}
    over_time = report["over_time"]
    assert over_time["step"] == "day"
    assert [(b["start"], b["end"], b["whole"], b["hours"]) for b in over_time["buckets"]][-2:] == [
        ("2026-03-10", "2026-03-10", True, {str(acme): 1.5}),
        ("2026-03-11", "2026-03-11", False, {str(acme): 2.0})]


@pytest.mark.postgres
def test_a_customer_filter_by_key(monkeypatch, app_db, tmp_path, frozen):
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme, hooli = _customer_id(db, "Acme"), _customer_id(db, "Hooli")

    week = _get(client, period="week", customer_id=[acme]).json()
    month = _get(client, customer_id=[acme, hooli]).json()

    assert week["totals"]["hours"] == {"value": 3.5, "delta": 250.0}   # 1 h on 2–4 March
    assert week["totals"]["amounts"] == {"values": [{"currency": "SEK", "amount": 3500.0}],
                                         "delta": 250.0}               # one currency: a delta
    assert week["totals"]["bonus"] == {"values": [{"currency": "SEK", "amount": 350.0}],
                                       "delta": 250.0}
    assert week["target"]["percent"] == 50.0
    assert [c["name"] for c in week["breakdown"]] == ["Acme"]
    assert month["totals"]["hours"]["value"] == 5.5                    # Hooli's hour counted
    assert [c["name"] for c in month["breakdown"]] == ["Acme", "Hooli"]
    assert month["target"]["percent"] == 50.0                          # a disabled one adds none
    assert {c["name"] for c in month["customers"]} == {"Acme", "Globex", "Hooli", "Umbrella"}


@pytest.mark.postgres
def test_a_disabled_customers_time_counts_with_every_customer(monkeypatch, app_db, tmp_path,
                                                              frozen):
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    _seed(db)
    hooli = _customer_id(db, "Hooli")

    report = _get(client, period="week", offset=-1).json()  # 2–8 March: Hooli's 4 March

    assert {c["name"]: c["hours"] for c in report["breakdown"]} == {"Hooli": 1.0, "Acme": 1.0}
    assert next(c for c in report["customers"] if c["id"] == hooli)["enabled"] is False
    assert report["range"]["current"] is False

    other_week = _get(client, period="week").json()  # no time for Hooli: it leaves the list
    assert hooli not in [c["id"] for c in other_week["customers"]]


@pytest.mark.postgres
def test_the_target_takes_the_users_time_settings(monkeypatch, app_db, tmp_path, frozen):
    (tmp_path / "settings").mkdir()
    (tmp_path / "settings" / "time_settings.yml").write_text(
        "target_hours_per_day: 7.5\ntarget_percent: 60\n")
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    _seed(db)
    umbrella, acme = _customer_id(db, "Umbrella"), _customer_id(db, "Acme")

    without = _get(client, customer_id=[umbrella]).json()["target"]  # no expected %
    with_pct = _get(client, customer_id=[acme]).json()["target"]

    assert without == {"hours_per_day": 7.5, "percent": 60.0, "workdays": 8,
                       "hours": pytest.approx(7.5 * 8 * 0.6)}
    assert with_pct == {"hours_per_day": 7.5, "percent": 50.0, "workdays": 8,
                        "hours": pytest.approx(7.5 * 8 * 0.5)}


@pytest.mark.parametrize("settings, hours", [
    ({"target_hours_per_day": 7.5}, 7.5), ({"target_hours_per_day": "6"}, 6.0),
    ({"target_hours_per_day": -2}, -2.0),                      # as NiceGUI takes it
    ({"target_hours_per_day": 0}, 0.0),                        # no target (next-ui-build-5 D4)
    ({"target_hours_per_day": ""}, 8.0),
    ({"target_hours_per_day": None}, 8.0), ({}, 8.0), (None, 8.0),
    ({"target_hours_per_day": "soon"}, 8.0), ({"target_hours_per_day": True}, 8.0),
    ({"target_hours_per_day": float("nan")}, 8.0),
])
def test_a_time_setting_is_read_as_both_reports_read_it(settings, hours):
    """Through src/time_settings.py, as NiceGUI's Reports reads it too."""
    assert time_settings.value(settings, "target_hours_per_day") == hours


@pytest.mark.postgres
def test_a_target_of_0_is_no_target(monkeypatch, app_db, tmp_path, frozen):
    (tmp_path / "settings").mkdir()
    (tmp_path / "settings" / "time_settings.yml").write_text("target_hours_per_day: 0\n")
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    _seed(db)

    target = _get(client, customer_id=[_customer_id(db, "Umbrella")]).json()["target"]

    assert target == {"hours_per_day": 0.0, "percent": 100.0, "workdays": 8, "hours": 0.0}


@pytest.mark.postgres
def test_the_report_and_me_follow_a_save_at_once(monkeypatch, app_db, tmp_path, frozen):
    """A save in NiceGUI's Settings (or the new app's) goes through
    time_settings.save into the user's loader, which the API's requests
    share: the next request reads it, without a restart (next-ui-build-5 D3)."""
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    _seed(db)
    umbrella = [_customer_id(db, "Umbrella")]  # no expected %: the setting's percent
    assert _get(client, customer_id=umbrella).json()["target"] == {
        "hours_per_day": 8.0, "percent": 100.0, "workdays": 8, "hours": 64.0}
    assert client.get("/api/me").json()["long_timer_hours"] == 9.0
    loader = core_app.get_config_loader(1)

    time_settings.save(loader, {"target_hours_per_day": 0, "long_timer_hours": 0})

    assert _get(client, customer_id=umbrella).json()["target"] == {
        "hours_per_day": 0.0, "percent": 100.0, "workdays": 8, "hours": 0.0}
    assert client.get("/api/me").json()["long_timer_hours"] == 0.0

    time_settings.save(loader, {"target_hours_per_day": 6, "target_percent": 0,
                                "long_timer_hours": 4.5})

    assert _get(client, customer_id=umbrella).json()["target"] == {
        "hours_per_day": 6.0, "percent": 0.0, "workdays": 8, "hours": 0.0}
    assert client.get("/api/me").json()["long_timer_hours"] == 4.5


@pytest.mark.postgres
def test_a_long_custom_range_has_columns_per_month(monkeypatch, app_db, tmp_path, frozen):
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme = _customer_id(db, "Acme")

    report = _get(client, period="custom", start="2025-03-01", end="2026-03-11").json()

    assert report["range"]["label"] == {"period": "custom", "first_day": "2025-03-01"}
    assert (report["range"]["prev_start"], report["range"]["prev_end"]) == (
        "2024-02-19", "2025-02-28")  # 376 days just before
    assert report["range"]["current"] is True
    over_time = report["over_time"]
    assert over_time["step"] == "month"
    buckets = over_time["buckets"]
    assert (buckets[0]["start"], buckets[-1]["start"], buckets[-1]["end"]) == (
        "2025-03-01", "2026-03-01", "2026-03-11")
    assert [b["whole"] for b in buckets] == [True] * 12 + [False]
    assert buckets[0]["hours"] == {str(acme): 1.0}
    assert len(report["days"]) == 376
    assert report["totals"]["hours"]["value"] == pytest.approx(
        sum(sum(b["hours"].values()) for b in buckets))


@pytest.mark.postgres
def test_the_range_is_the_users_in_their_zone(monkeypatch, app_db, tmp_path, frozen):
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    db.set_user_timezone("Pacific/Auckland")  # 00:30 on Thursday 12 March there

    day = _get(client, period="day").json()["range"]
    month = _get(client).json()["range"]

    assert (day["start"], day["end"], day["today"]) == ("2026-03-12", "2026-03-12", "2026-03-12")
    assert (month["start"], month["end"]) == ("2026-03-01", "2026-03-12")
    assert "Pacific/Auckland" in frozen
    response = _get(client, period="custom", start="2026-03-01", end="2026-03-12")
    assert response.status_code == 200  # not after today there


# ── A running timer ─────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_a_running_timer_counts_its_hours_amount_at_its_rate_and_bonus(monkeypatch, app_db,
                                                                       tmp_path):
    """Its hours up to now, priced at its own rate with its bonus, as a stop
    would price it (D3), beside a finished entry at another rate in the same
    currency: NiceGUI's average rate would price both hours at 500."""
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    db.insert_bonus("2025-01-01", 10)
    db.insert_customer("Acme", "2025-01-01", 1000)
    db.insert_project("Acme", "Build")
    db.insert_customer("Beta", "2025-01-01", 500)
    db.insert_project("Beta", "Ops")
    acme, build = _ids(db, "Acme", "Build")
    beta, ops = _ids(db, "Beta", "Ops")
    an_hour_ago = clock.now_local(ZoneInfo(clock.DEFAULT_ZONE)) - timedelta(hours=1)
    day_before = (an_hour_ago - timedelta(days=1)).date()
    db.insert_manual_time_row(beta, ops, f"{day_before} 09:00", f"{day_before} 10:00")
    db.insert_timer_start_row(acme, build, an_hour_ago.strftime("%Y-%m-%d %H:%M:%S"))
    today = clock.today_local(ZoneInfo(clock.DEFAULT_ZONE))

    report = _get(client, period="custom", start=day_before.isoformat(),
                  end=today.isoformat()).json()

    totals = report["totals"]
    assert totals["hours"]["value"] == pytest.approx(2.0, abs=0.05)
    assert totals["entries"]["value"] == 2
    [sek] = totals["amounts"]["values"]
    assert sek["amount"] == pytest.approx(500 + 1000, abs=50)          # its own rate: 1000
    [bonus] = totals["bonus"]["values"]
    assert bonus["amount"] == pytest.approx(50 + 100, abs=5)           # × its 10 %
    running = next(c for c in report["breakdown"] if c["id"] == acme)
    assert running["hours"] == pytest.approx(1.0, abs=0.05)
    assert running["amount"] == pytest.approx(1000, abs=50)
    assert running["projects"][0]["amount"] == running["amount"]       # they add up
    assert sum(c["amount"] for c in report["breakdown"]) == pytest.approx(sek["amount"])
    started = next(d for d in report["days"] if d["date"] == an_hour_ago.date().isoformat())
    assert started["hours"][str(acme)] == pytest.approx(1.0, abs=0.05)


# ── One moment, and tiles that add up to the breakdown (ticket 09) ─────────


def _breakdown_amounts(report) -> dict:
    """The breakdown's amounts summed per currency."""
    sums: dict[str, float] = {}
    for customer in report["breakdown"]:
        sums[customer["currency"]] = sums.get(customer["currency"], 0.0) + customer["amount"]
    return sums


def _day_hours(report) -> float:
    return sum(sum(day["hours"].values()) for day in report["days"])


def _running_and_finished(db) -> tuple[int, int, str, str]:
    """Acme's Build running for an hour, beside a finished hour of Beta's
    Ops the day before; (acme, build, the day before, today) on the user's
    calendar."""
    db.insert_bonus("2025-01-01", 10)
    db.insert_customer("Acme", "2025-01-01", 1000)
    db.insert_project("Acme", "Build")
    db.insert_customer("Beta", "2025-01-01", 500, currency="EUR")
    db.insert_project("Beta", "Ops")
    acme, build = _ids(db, "Acme", "Build")
    beta, ops = _ids(db, "Beta", "Ops")
    an_hour_ago = clock.now_local(ZoneInfo(clock.DEFAULT_ZONE)) - timedelta(hours=1)
    day_before = (an_hour_ago - timedelta(days=1)).date()
    db.insert_manual_time_row(beta, ops, f"{day_before} 09:00", f"{day_before} 10:00")
    db.insert_timer_start_row(acme, build, an_hour_ago.strftime("%Y-%m-%d %H:%M:%S"))
    today = clock.today_local(ZoneInfo(clock.DEFAULT_ZONE))
    return acme, build, day_before.isoformat(), today.isoformat()


@pytest.mark.postgres
def test_a_running_timer_counts_the_same_hours_in_the_tiles_the_days_and_the_breakdown(
        monkeypatch, app_db, tmp_path):
    """Every part is read in one transaction, so Postgres' now() is one
    moment: the running timer's hours so far are the same in the Hours
    tile, the days, the columns and the breakdown, to far below a
    millisecond (separate reads would differ by the time between them)."""
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    acme, _, day_before, today = _running_and_finished(db)

    report = _get(client, period="custom", start=day_before, end=today).json()

    tile = report["totals"]["hours"]["value"]
    assert tile == pytest.approx(2.0, abs=0.05)                         # the timer runs
    assert _day_hours(report) == pytest.approx(tile, abs=1e-9)
    assert sum(sum(b["hours"].values()) for b in report["over_time"]["buckets"]) == (
        pytest.approx(tile, abs=1e-9))
    assert sum(c["hours"] for c in report["breakdown"]) == pytest.approx(tile, abs=1e-9)
    running = next(c for c in report["breakdown"] if c["id"] == acme)
    started = [d["hours"][str(acme)] for d in report["days"] if str(acme) in d["hours"]]
    assert sum(started) == pytest.approx(running["hours"], abs=1e-9)


@pytest.mark.postgres
def test_an_entry_stopped_while_the_report_reads_counts_one_way_everywhere(
        monkeypatch, app_db, tmp_path):
    """A stop committed between the report's reads changes none of them: the
    transaction reads one snapshot, so the timer runs in every part (read
    committed would show the days the stopped entry and the projects the
    running one)."""
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    acme, build, day_before, today = _running_and_finished(db)
    read_projects = PgDatabase._report_projects
    stops = []

    def projects_then_a_stop(self, conn, keys):
        rows = read_projects(self, conn, keys)
        if not stops:  # after the range's projects, before its days
            stops.append(db.stop_timer(build))  # its own transaction, committed
        return rows

    monkeypatch.setattr(PgDatabase, "_report_projects", projects_then_a_stop)

    report = _get(client, period="custom", start=day_before, end=today).json()

    assert stops and db.get_running_timer_rows() == []              # stopped mid-request
    running = next(c for c in report["breakdown"] if c["id"] == acme)
    started = [d["hours"][str(acme)] for d in report["days"] if str(acme) in d["hours"]]
    assert sum(started) == pytest.approx(running["hours"], abs=1e-9)
    assert _day_hours(report) == pytest.approx(report["totals"]["hours"]["value"], abs=1e-9)
    assert report["totals"]["entries"]["value"] == 2


@pytest.mark.postgres
def test_a_zero_hour_row_with_a_cost_and_a_timer_started_ahead_add_up(monkeypatch, app_db,
                                                                       tmp_path):
    """Every project row counts in the tiles and the breakdown alike: a
    finished entry of zero hours that carries a cost, and a timer started
    ahead of now (within the 2-minute limit), whose hours and amount so far
    are below zero. The Amount tile is the breakdown's sum per currency."""
    import psycopg

    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    db.insert_customer("Acme", "2025-01-01", 1000)
    db.insert_project("Acme", "Build")
    db.insert_project("Acme", "Instant")
    db.insert_customer("Beta", "2025-01-01", 600, currency="EUR")
    db.insert_project("Beta", "Ahead")
    acme, build = _ids(db, "Acme", "Build")
    _, instant = _ids(db, "Acme", "Instant")
    beta, ahead = _ids(db, "Beta", "Ahead")
    now = clock.now_local(ZoneInfo(clock.DEFAULT_ZONE))
    yesterday = (now - timedelta(days=1)).date()
    db.insert_manual_time_row(acme, build, f"{yesterday} 09:00", f"{yesterday} 11:00")
    db.insert_manual_time_row(acme, instant, f"{yesterday} 12:00", f"{yesterday} 12:01")
    with psycopg.connect(app_db) as admin:  # its hours round to none, its cost stays
        admin.execute("update time_entries set duration_hours = 0, cost = 12.50 "
                      "where fk_project = %s", (instant,))
    start = min(now + timedelta(seconds=60), now.replace(hour=23, minute=59, second=59))
    db.insert_timer_start_row(beta, ahead, start.strftime("%Y-%m-%d %H:%M:%S"))

    report = _get(client, period="custom", start=yesterday.isoformat(),
                  end=now.date().isoformat()).json()

    amounts = _money(report["totals"]["amounts"]["values"])
    assert amounts == pytest.approx(_breakdown_amounts(report))
    assert amounts["SEK"] == pytest.approx(2000 + 12.5)
    assert amounts["EUR"] < 0                                            # not started yet
    assert report["totals"]["hours"]["value"] == pytest.approx(
        sum(c["hours"] for c in report["breakdown"]), abs=1e-9)
    projects = {p["id"]: p for c in report["breakdown"] for p in c["projects"]}
    assert (projects[instant]["hours"], projects[instant]["amount"]) == (0.0, 12.5)
    assert -0.04 < projects[ahead]["hours"] < 0
    assert _day_hours(report) == pytest.approx(report["totals"]["hours"]["value"], abs=1e-9)


# ── Each user's own data ────────────────────────────────────────────────────


@pytest.mark.postgres
def test_another_users_entries_never_count(monkeypatch, app_db, hosted, tmp_path, frozen):
    client = _client(monkeypatch)
    ones = _data_layer(1, tmp_path)
    _seed(ones)
    ada = {ACCESS_HEADER: token(sub=ADA)}
    bob = {ACCESS_HEADER: token(sub=BOB, email="bob@example.com")}

    empty = _get(client, headers=ada, period="year").json()
    assert empty["customers"] == [] and empty["breakdown"] == [] and empty["work_items"] == []
    assert empty["totals"]["hours"]["value"] == 0 and empty["totals"]["entries"]["value"] == 0

    ada_key = client.get("/api/me", headers=ada).json()["user_key"]
    hers = _data_layer(ada_key, tmp_path)
    hers.insert_customer("Acme", "2026-01-01", 500, currency="EUR")  # the same name is hers too
    hers.insert_project("Acme", "Design")
    her_acme, design = _ids(hers, "Acme", "Design")
    hers.insert_manual_time_row(her_acme, design, "2026-03-10 09:00", "2026-03-10 10:00",
                                git_id=101)

    report = _get(client, headers=ada, period="year").json()
    assert [(c["id"], c["name"], c["currency"]) for c in report["customers"]] == [
        (her_acme, "Acme", "EUR")]
    assert report["totals"]["hours"]["value"] == 1.0
    assert report["totals"]["amounts"]["values"] == [{"currency": "EUR", "amount": 500.0}]
    assert report["work_items"] == [{"id": 101, "label": "101", "customer_id": her_acme,
                                     "hours": 1.0}]  # user 1's cached title is not hers
    assert [d["hours"] for d in report["days"] if d["hours"]] == [{str(her_acme): 1.0}]

    ones_acme = _customer_id(ones, "Acme")
    assert ones_acme != her_acme
    theirs = _get(client, headers=ada, period="year", customer_id=[ones_acme]).json()
    assert theirs["totals"]["hours"]["value"] == 0 and theirs["breakdown"] == []
    assert _get(client, headers=bob, period="year").json()["customers"] == []


def test_the_report_needs_a_sign_in(monkeypatch, hosted):
    client = _client(monkeypatch)

    response = _get(client, period="month")

    assert response.status_code == 401
    assert response.json() == {"detail": "Not signed in"}


# ── Requests it refuses ─────────────────────────────────────────────────────


@pytest.mark.postgres
@pytest.mark.parametrize("params, detail", [
    ({"period": "month", "offset": 1}, report_data.OFFSET_ABOVE_ZERO),
    ({"period": "custom", "start": "2026-03-01"}, report_data.BOTH_DATES),
    ({"period": "custom", "end": "2026-03-01"}, report_data.BOTH_DATES),
    ({"period": "custom"}, report_data.BOTH_DATES),
    ({"period": "custom", "start": "2026-03-02", "end": "2026-03-01"},
     report_data.START_AFTER_END),
    ({"period": "custom", "start": "2026-03-01", "end": "2026-03-12"},
     report_data.END_AFTER_TODAY),
    ({"period": "custom", "start": "1899-12-01", "end": "1900-01-01"}, report_data.TOO_EARLY),
    ({"period": "year", "offset": -200}, report_data.TOO_EARLY),
])
def test_a_range_it_cannot_make_is_refused(monkeypatch, app_db, frozen, params, detail):
    client = _client(monkeypatch)

    response = _get(client, **params)

    assert response.status_code == 422
    assert response.json() == {"detail": detail}


@pytest.mark.postgres
@pytest.mark.parametrize("customer_id, status", [
    (0, 422), (-1, 422), (1, 200), (MAX_CUSTOMER_KEY, 200),   # 2^31 - 1: Postgres' largest
    (MAX_CUSTOMER_KEY + 1, 422), (2**63, 422),                 # past it: refused, never a 500
])
def test_a_customer_id_is_from_1_to_the_largest_postgres_integer(monkeypatch, app_db, frozen,
                                                                 customer_id, status):
    client = _client(monkeypatch)

    response = _get(client, customer_id=[1, customer_id])

    assert response.status_code == status
    if status == 200:
        assert response.json()["breakdown"] == []  # no such customer: nothing counts
    else:
        [error] = response.json()["detail"]
        assert error["loc"] == ["query", "customer_id", 1]


@pytest.mark.postgres
@pytest.mark.parametrize("params", [{"period": "fortnight"}, {"period": "Month"},
                                    {"offset": "back"}, {"customer_id": ["Acme"]},
                                    {"period": "custom", "start": "1 March",
                                     "end": "2026-03-02"}])
def test_an_unknown_period_or_value_is_a_validation_error(monkeypatch, app_db, frozen, params):
    client = _client(monkeypatch)

    response = _get(client, **params)

    assert response.status_code == 422
    assert isinstance(response.json()["detail"], list)  # FastAPI's validation errors
