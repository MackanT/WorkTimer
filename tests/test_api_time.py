"""GET /api/time, the Time Tracker's view (spec next-ui-build-1, ticket 05):
the range of each span on the user's calendar, and the numbers the NiceGUI
page shows for it, from get_customer_ui_list. Each card lists its customer's
disabled projects too (spec next-ui-build-3 C1: the ⋮'s "Enable a project").

The app is put together as main.py does it (main.install_routes) on a plain
FastAPI app; its users live on throwaway databases of the dev Postgres, a
hosted one carrying a simulated Access token (tests/_access.py). Time is
frozen by patching clock.now_in, which clock.today_local(zone) reads through:
Sunday 1 March 2026, 11:30 UTC, when it is already Monday 2 March in Auckland.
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
from src.api import routes_time
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app

INSTANT = datetime(2026, 3, 1, 11, 30, tzinfo=timezone.utc)  # a Sunday
SPANS = {  # Stockholm, 12:30 on Sunday 1 March 2026
    "Day": ("2026-03-01", "2026-03-01"),
    "Week": ("2026-02-23", "2026-03-01"),
    "Month": ("2026-03-01", "2026-03-31"),
    "Year": ("2026-01-01", "2026-12-31"),
    "All-Time": ("2025-06-02", "2026-03-01"),  # from the first entry
}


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
    row = df[(df.customer_name == customer) & (df.c_current == 1) & (df.project_name == project)]
    return int(row.iloc[0].customer_id), int(row.iloc[0].project_id)


def _customer_id(db, customer: str) -> int:
    df = db.get_data_input_list()
    return int(df[df.customer_name == customer].iloc[0].customer_id)


def _seed(db) -> None:
    """Acme (SEK) with Build and Support, Globex (EUR) with Ops, Umbrella (USD)
    without projects, saved between them; Hooli disabled. A 10 % bonus. Entries
    from June 2025 to March 2026, one on a disabled project."""
    db.insert_bonus("2025-01-01", 10)
    db.insert_customer("Acme", "2025-01-01", 1000)
    db.insert_project("Acme", "Build")
    db.insert_project("Acme", "Support")
    db.insert_customer("Globex", "2025-01-01", 120, currency="EUR")
    db.insert_project("Globex", "Ops")
    db.insert_project("Globex", "Old")
    db.insert_customer("Umbrella", "2025-01-01", 900, currency="USD")
    db.insert_customer("Hooli", "2025-01-01", 800)
    db.insert_project("Hooli", "Gone")
    acme, build = _ids(db, "Acme", "Build")
    _, support = _ids(db, "Acme", "Support")
    globex, ops = _ids(db, "Globex", "Ops")
    _, old = _ids(db, "Globex", "Old")
    hooli, gone = _ids(db, "Hooli", "Gone")
    for project, customer, start, end in [
        (build, acme, "2026-03-01 09:00", "2026-03-01 11:15"),     # today: 2.25 h
        (support, acme, "2026-02-24 08:00", "2026-02-24 10:30"),   # this week
        (build, acme, "2026-03-20 13:00", "2026-03-20 14:00"),     # this month
        (ops, globex, "2026-03-01 07:00", "2026-03-01 08:30"),     # today: 1.5 h, EUR
        (ops, globex, "2026-01-15 09:00", "2026-01-15 17:00"),     # this year
        (old, globex, "2026-02-27 10:00", "2026-02-27 11:00"),     # disabled below
        (build, acme, "2025-06-02 09:00", "2025-06-02 12:00"),     # the first entry
        (gone, hooli, "2026-03-01 10:00", "2026-03-01 11:00"),     # a disabled customer
    ]:
        db.insert_manual_time_row(customer, project, start, end)
    db.disable_project(customer_name="Globex", project_name="Old")
    db.disable_customer("Hooli")
    umbrella = _customer_id(db, "Umbrella")
    db.save_sort_order([(globex, "Globex"), (umbrella, "Umbrella"), (acme, "Acme")],
                       {acme: [(support, "Support"), (build, "Build")], globex: [(ops, "Ops")]})


def _numbers(view: dict) -> dict:
    """{(customer id, project id): (hours, bonus)} of an /api/time answer."""
    return {(c["id"], p["id"]): (p["hours"], p["bonus"])
            for c in view["customers"] for p in c["projects"]}


def _page_numbers(db, first: str, last: str) -> tuple[dict, list[int], dict]:
    """What the page reads for the range: the numbers, the project order and
    each listed customer's currency, from get_customer_ui_list."""
    df = db.get_customer_ui_list(first.replace("-", ""), last.replace("-", ""))
    numbers = {(int(r.customer_id), int(r.project_id)): (float(r.total_time), float(r.user_bonus))
               for r in df.itertuples()}
    currencies = {int(r.customer_id): r.currency for r in df.itertuples()}
    return numbers, [int(p) for p in df["project_id"]], currencies


# ── The numbers of each span, and of a custom range ─────────────────────────


@pytest.mark.postgres
@pytest.mark.parametrize("span", list(SPANS))
def test_each_span_has_the_pages_dates_and_numbers(monkeypatch, app_db, tmp_path, frozen, span):
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.get("/api/time", params={"span": span})

    assert response.status_code == 200
    view = response.json()
    assert (view["span"], view["start"], view["end"]) == (span, *SPANS[span])
    numbers, order, currencies = _page_numbers(db, *SPANS[span])
    assert _numbers(view) == numbers
    assert [p["id"] for c in view["customers"] for p in c["projects"]] == order
    assert {c["id"]: c["currency"] for c in view["customers"] if c["projects"]} == currencies
    assert frozen and set(frozen) == {"Europe/Stockholm"}  # the user's zone, not the server's


@pytest.mark.postgres
def test_day_values_and_the_currency_of_each_customer(monkeypatch, app_db, tmp_path, frozen):
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    _seed(db)

    view = client.get("/api/time", params={"span": "Day"}).json()

    cards = [(c["name"], c["currency"], [(p["name"], p["hours"], p["bonus"], p["running"])
                                         for p in c["projects"]])
             for c in view["customers"]]
    assert cards == [
        ("Globex", "EUR", [("Ops", 1.5, 18.0, False)]),            # 1.5 h × 120 × 10 %
        ("Umbrella", "USD", []),                                    # no projects: in its place
        ("Acme", "SEK", [("Support", 0.0, 0.0, False), ("Build", 2.25, 225.0, False)]),
    ]


@pytest.mark.postgres
def test_each_card_has_its_customers_colour(monkeypatch, app_db, tmp_path, frozen):
    """The dot's colour (spec next-ui-build-2 decision 29): #rrggbb in lower
    case; null without one, and for a colour stored in another form."""
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    _seed(db)
    db.update_customer("Globex", "Globex", color="#E11D48")
    db.update_customer("Umbrella", "Umbrella", color="red")  # typed into the dialog's field

    view = client.get("/api/time", params={"span": "Day"}).json()

    assert [(c["name"], c["color"]) for c in view["customers"]] == [
        ("Globex", "#e11d48"), ("Umbrella", None), ("Acme", None)]


@pytest.mark.postgres
def test_each_card_lists_its_customers_disabled_projects(monkeypatch, app_db, tmp_path, frozen):
    """The ⋮'s "Enable a project (N)" (spec next-ui-build-3 C1): in the
    user's order, empty when none; a disabled customer has no card, so its
    projects are listed nowhere."""
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    _seed(db)
    globex = _customer_id(db, "Globex")
    db.insert_project("Globex", "Archive")
    db.disable_project("Globex", "Archive")
    ids = {p.project_name: p.project_id for p in db.get_customer_projects(globex)}

    view = client.get("/api/time", params={"span": "Day"}).json()

    assert [(c["name"], c["disabled_projects"]) for c in view["customers"]] == [
        ("Globex", [{"id": ids["Archive"], "name": "Archive"}, {"id": ids["Old"], "name": "Old"}]),
        ("Umbrella", []),
        ("Acme", []),
    ]
    assert [p["name"] for p in view["customers"][0]["projects"]] == ["Ops"]  # only enabled ones


@pytest.mark.postgres
def test_a_project_enabled_again_leaves_the_disabled_list(monkeypatch, app_db, tmp_path, frozen):
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    _seed(db)
    _, old = _ids(db, "Globex", "Old")

    assert client.post(f"/api/projects/{old}/enable", json={}).status_code == 200
    view = client.get("/api/time", params={"span": "Day"}).json()

    globex = next(c for c in view["customers"] if c["name"] == "Globex")
    assert globex["disabled_projects"] == []
    assert [p["name"] for p in globex["projects"]] == ["Ops", "Old"]


@pytest.mark.parametrize("stored, shown", [
    ("#0ea5e9", "#0ea5e9"), ("#0EA5E9", "#0ea5e9"), (" #0ea5e9 ", "#0ea5e9"),
    (None, None), ("", None), ("red", None), ("#abc", None), ("#0ea5e9ff", None),
    ("rgb(14, 165, 233)", None),
])
def test_a_stored_colour_becomes_a_cards(stored, shown):
    assert routes_time._color(stored) == shown


@pytest.mark.postgres
def test_without_a_span_the_view_is_today(monkeypatch, app_db, tmp_path, frozen):
    client = _client(monkeypatch)
    _seed(_data_layer(1, tmp_path))

    view = client.get("/api/time").json()

    assert (view["span"], view["start"], view["end"]) == ("Day", "2026-03-01", "2026-03-01")


@pytest.mark.postgres
def test_a_custom_range_has_its_own_dates_and_the_pages_numbers(monkeypatch, app_db, tmp_path,
                                                               frozen):
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    _seed(db)

    view = client.get("/api/time", params={"start": "2026-02-24", "end": "2026-03-20"}).json()

    assert (view["span"], view["start"], view["end"]) == ("Custom", "2026-02-24", "2026-03-20")
    numbers, order, _ = _page_numbers(db, "2026-02-24", "2026-03-20")
    assert _numbers(view) == numbers
    assert [p["id"] for c in view["customers"] for p in c["projects"]] == order
    acme, build = _ids(db, "Acme", "Build")
    assert numbers[(acme, build)] == (3.25, 325.0)  # 1 and 20 March


@pytest.mark.postgres
def test_all_time_without_entries_starts_in_2000(monkeypatch, app_db, frozen):
    client = _client(monkeypatch)

    view = client.get("/api/time", params={"span": "All-Time"}).json()

    assert (view["start"], view["end"], view["customers"]) == ("2000-01-01", "2026-03-01", [])


@pytest.mark.postgres
def test_running_marks_the_projects_with_a_running_timer(monkeypatch, app_db, tmp_path):
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    _seed(db)
    acme, build = _ids(db, "Acme", "Build")
    an_hour_ago = clock.now_local(ZoneInfo(clock.DEFAULT_ZONE)) - timedelta(hours=1)
    db.insert_timer_start_row(acme, build, an_hour_ago.strftime("%Y-%m-%d %H:%M:%S"))

    view = client.get("/api/time", params={"span": "Day"}).json()

    running = {p["name"] for c in view["customers"] for p in c["projects"] if p["running"]}
    assert running == {"Build"}


# ── The user's calendar ─────────────────────────────────────────────────────


@pytest.mark.postgres
def test_the_dates_are_the_users_in_their_zone(monkeypatch, app_db, tmp_path, frozen):
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    db.set_user_timezone("Pacific/Auckland")  # 00:30 on Monday 2 March there
    db.insert_customer("Acme", "2026-01-01", 1000)
    db.insert_project("Acme", "Build")
    acme, build = _ids(db, "Acme", "Build")
    db.insert_manual_time_row(acme, build, "2026-03-01 08:00", "2026-03-01 10:00")  # Sunday
    db.insert_manual_time_row(acme, build, "2026-03-02 00:05", "2026-03-02 00:20")  # Monday

    day = client.get("/api/time", params={"span": "Day"}).json()
    week = client.get("/api/time", params={"span": "Week"}).json()

    assert (day["start"], day["end"]) == ("2026-03-02", "2026-03-02")
    assert _numbers(day) == {(acme, build): (0.25, 0.0)}
    assert (week["start"], week["end"]) == ("2026-03-02", "2026-03-08")
    assert "Pacific/Auckland" in frozen

    db.set_user_timezone("Europe/Stockholm")  # still Sunday there

    day = client.get("/api/time", params={"span": "Day"}).json()
    assert (day["start"], day["end"]) == ("2026-03-01", "2026-03-01")
    assert _numbers(day) == {(acme, build): (2.0, 0.0)}  # the entry keeps its date


# ── Each user's own data ────────────────────────────────────────────────────


@pytest.mark.postgres
def test_another_users_customers_never_appear(monkeypatch, app_db, hosted, tmp_path, frozen):
    client = _client(monkeypatch)
    _seed(_data_layer(1, tmp_path))
    ada = {ACCESS_HEADER: token(sub=ADA)}
    bob = {ACCESS_HEADER: token(sub=BOB, email="bob@example.com")}

    assert client.get("/api/time", headers=ada, params={"span": "Year"}).json()["customers"] == []

    ada_key = client.get("/api/me", headers=ada).json()["user_key"]
    hers = _data_layer(ada_key, tmp_path)
    hers.insert_customer("Acme", "2026-01-01", 500, currency="EUR")  # the same name is hers too
    hers.insert_project("Acme", "Design")

    hers.insert_project("Acme", "Old")
    hers.disable_project("Acme", "Old")

    view = client.get("/api/time", headers=ada, params={"span": "Year"}).json()
    assert [(c["name"], c["currency"], [p["name"] for p in c["projects"]])
            for c in view["customers"]] == [("Acme", "EUR", ["Design"])]
    assert [p["name"] for p in view["customers"][0]["disabled_projects"]] == ["Old"]
    assert view["customers"][0]["id"] == _customer_id(hers, "Acme")
    assert view["customers"][0]["id"] != _customer_id(_data_layer(1, tmp_path), "Acme")
    assert client.get("/api/time", headers=bob, params={"span": "Year"}).json()["customers"] == []


@pytest.mark.postgres
def test_all_time_starts_at_the_users_own_first_entry(monkeypatch, app_db, hosted, tmp_path,
                                                      frozen):
    client = _client(monkeypatch)
    _seed(_data_layer(1, tmp_path))  # user 1's first entry: 2 June 2025
    ada = {ACCESS_HEADER: token(sub=ADA)}

    view = client.get("/api/time", headers=ada, params={"span": "All-Time"}).json()

    assert (view["start"], view["end"]) == ("2000-01-01", "2026-03-01")


def test_the_time_tracker_needs_a_sign_in(monkeypatch, hosted):
    client = _client(monkeypatch)

    response = client.get("/api/time", params={"span": "Day"})

    assert response.status_code == 401
    assert response.json() == {"detail": "Not signed in"}


# ── Requests it refuses ─────────────────────────────────────────────────────


@pytest.mark.postgres
@pytest.mark.parametrize("params, detail", [
    ({"start": "2026-03-01"}, routes_time.BOTH_DATES),
    ({"end": "2026-03-01"}, routes_time.BOTH_DATES),
    ({"span": "Day", "start": "2026-03-01", "end": "2026-03-02"}, routes_time.SPAN_OR_DATES),
    ({"start": "2026-03-02", "end": "2026-03-01"}, routes_time.START_AFTER_END),
])
def test_a_range_it_cannot_take_is_refused(monkeypatch, app_db, params, detail):
    client = _client(monkeypatch)

    response = client.get("/api/time", params=params)

    assert response.status_code == 422
    assert response.json() == {"detail": detail}


@pytest.mark.postgres
@pytest.mark.parametrize("params", [{"span": "Custom"}, {"span": "Fortnight"},
                                    {"start": "1 March", "end": "2026-03-02"}])
def test_an_unknown_span_or_date_is_a_validation_error(monkeypatch, app_db, params):
    client = _client(monkeypatch)

    response = client.get("/api/time", params=params)

    assert response.status_code == 422
    assert isinstance(response.json()["detail"], list)  # FastAPI's validation errors
