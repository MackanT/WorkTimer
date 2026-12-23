"""The general settings API (spec next-ui-build-5 D1–D3, D5, D6; ticket 02):
GET /api/settings/general, PUT /api/settings/timezone, /time and /accent, and
/api/me's accent. The zone is saved with the data layer's set_user_timezone
and the next request's dates follow it; a name it refuses is a 422 "Unknown
time zone". The time settings are saved through time_settings.save, 0
accepted and anything outside the mockup's bounds refused, and Reports and
/api/me read them on the next request. The accent is one of D6's seven keys,
amber when the file is missing or holds another value. Each user's settings
are their own: one's save never reaches another's files or zone. Every route
needs a sign-in, and the writes refuse a cross-site request.

The app is put together as main.py does it (main.install_routes) on a plain
FastAPI app; its users live on throwaway databases of the dev Postgres, a
hosted one carrying a simulated Access token (tests/_access.py). Time is
frozen by patching clock.now_in, which clock.today_local(zone) reads through:
Wednesday 11 March 2026, 11:30 UTC, when it is already Thursday 12 March in
Auckland.
"""

import logging
from datetime import datetime, timezone
from pathlib import Path

import psycopg
import pytest
import yaml
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, BOB, CONFIG, token, verifier
from src import api, appearance, auth, clock
from src import globals as wt_globals
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app

INSTANT = datetime(2026, 3, 11, 11, 30, tzinfo=timezone.utc)  # a Wednesday

TIME = {"target_hours_per_day": 7.5, "target_percent": 80, "long_timer_hours": 10}


class _App(FastAPI):
    """The app as NiceGUI gives it: FastAPI plus on_startup (the heartbeat's)."""

    def on_startup(self, handler):
        self.startup = handler


@pytest.fixture
def client(monkeypatch) -> TestClient:
    """The app as main.py sets it up, with the switch on and no tracker engine."""
    monkeypatch.setenv(api.SWITCH, "1")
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


def _seed(db) -> None:
    """Acme (SEK) with Build, and an entry on Wednesday 11 March 2026."""
    db.insert_customer("Acme", "2025-01-01", 1000)
    db.insert_project("Acme", "Build")
    df = db.get_data_input_list()
    row = df[(df.customer_name == "Acme") & (df.project_name == "Build")].iloc[0]
    db.insert_manual_time_row(int(row.customer_id), int(row.project_id),
                              "2026-03-11 09:00", "2026-03-11 11:00")


def _settings(tmp_path) -> Path:
    """User 1's settings folder (WORKTIMER_SETTINGS_DIR)."""
    return tmp_path / "settings"


def _file(path: Path):
    """A settings file's YAML, or None when there is none."""
    return yaml.safe_load(path.read_text(encoding="utf-8")) if path.exists() else None


def _put(client, what: str, body: dict, headers=None):
    return client.put(f"/api/settings/{what}", json=body, headers=headers)


# ── GET /api/settings/general ───────────────────────────────────────────────


@pytest.mark.postgres
def test_a_new_users_general_settings_are_the_shipped_defaults(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)

    response = client.get("/api/settings/general")

    assert response.status_code == 200
    answer = response.json()
    assert answer == {"timezone": "Europe/Stockholm", "timezones": db.get_timezone_names(),
                      "target_hours_per_day": 8.0, "target_percent": 100.0,
                      "long_timer_hours": 9.0, "accent": "amber"}
    assert "Europe/Stockholm" in answer["timezones"] and "Pacific/Auckland" in answer["timezones"]


@pytest.mark.postgres
def test_the_general_settings_are_the_users_files_and_zone(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    db.set_user_timezone("America/New_York")
    _settings(tmp_path).mkdir()
    (_settings(tmp_path) / "time_settings.yml").write_text(
        "target_hours_per_day: 7.5\ntarget_percent: 0\nlong_timer_hours: 4.5\n"
        "rounding_minutes: 15\n", encoding="utf-8")
    (_settings(tmp_path) / "appearance.yml").write_text("accent: teal\n", encoding="utf-8")

    answer = client.get("/api/settings/general").json()

    assert {k: v for k, v in answer.items() if k != "timezones"} == {
        "timezone": "America/New_York", "target_hours_per_day": 7.5, "target_percent": 0.0,
        "long_timer_hours": 4.5, "accent": "teal"}


@pytest.mark.postgres
@pytest.mark.parametrize("content", [None, "accent: pink\n", "accent: Teal\n", "accent: 3\n",
                                     "accent:\n", "- teal\n", "accent: [teal\n"],
                         ids=["missing", "unknown", "case", "number", "empty", "a-list",
                              "not-yaml"])
def test_the_accent_is_amber_without_a_file_or_with_an_unknown_value(client, app_db, tmp_path,
                                                                     content):
    _settings(tmp_path).mkdir()
    if content is not None:
        (_settings(tmp_path) / "appearance.yml").write_text(content, encoding="utf-8")

    assert client.get("/api/settings/general").json()["accent"] == "amber"
    assert client.get("/api/me").json()["accent"] == "amber"


# ── PUT /api/settings/timezone ──────────────────────────────────────────────


@pytest.mark.postgres
def test_a_known_zone_is_saved_and_the_next_requests_dates_follow_it(client, app_db, tmp_path,
                                                                    frozen):
    db = _data_layer(1, tmp_path)
    _seed(db)
    assert client.get("/api/time", params={"span": "Day"}).json()["start"] == "2026-03-11"

    response = _put(client, "timezone", {"timezone": "Pacific/Auckland"})

    assert response.status_code == 200
    assert response.json()["timezone"] == "Pacific/Auckland"
    assert response.json()["timezones"] == db.get_timezone_names()
    assert db.get_user_timezone() == "Pacific/Auckland"
    assert client.get("/api/me").json()["timezone"] == "Pacific/Auckland"
    # Already Thursday there: the Day span, and Reports' today, are the 12th.
    day = client.get("/api/time", params={"span": "Day"}).json()
    assert (day["start"], day["end"]) == ("2026-03-12", "2026-03-12")
    assert client.get("/api/reports", params={"period": "day"}).json()["range"]["today"] == (
        "2026-03-12")
    assert "Pacific/Auckland" in frozen


@pytest.mark.postgres
def test_saving_the_zone_again_changes_nothing(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)

    first = _put(client, "timezone", {"timezone": "Asia/Tokyo"})
    again = _put(client, "timezone", {"timezone": "Asia/Tokyo"})

    assert first.status_code == again.status_code == 200
    assert first.json() == again.json()
    assert db.get_user_timezone() == "Asia/Tokyo"


@pytest.mark.postgres
@pytest.mark.parametrize("name", ["Mars/Olympus_Mons", "europe/stockholm", "", " Europe/Oslo",
                                  "../../etc/passwd"])
def test_a_zone_the_app_does_not_offer_is_422_and_changes_nothing(client, app_db, tmp_path, name):
    db = _data_layer(1, tmp_path)

    response = _put(client, "timezone", {"timezone": name})

    assert (response.status_code, response.json()) == (422, {"detail": "Unknown time zone"})
    assert db.get_user_timezone() == "Europe/Stockholm"


@pytest.mark.postgres
@pytest.mark.parametrize("body", [{}, {"timezone": None}, {"timezone": 3}])
def test_a_zone_that_is_not_text_is_refused(client, app_db, tmp_path, body):
    db = _data_layer(1, tmp_path)

    response = _put(client, "timezone", body)

    assert response.status_code == 422
    assert db.get_user_timezone() == "Europe/Stockholm"


# ── PUT /api/settings/time ──────────────────────────────────────────────────


@pytest.mark.postgres
def test_the_time_settings_are_saved_into_the_users_file_keeping_its_other_keys(
        client, app_db, tmp_path):
    _settings(tmp_path).mkdir()
    path = _settings(tmp_path) / "time_settings.yml"
    path.write_text("rounding_minutes: 15\ncurrency: EUR\ntarget_hours_per_day: 6\n",
                    encoding="utf-8")

    response = _put(client, "time", TIME)

    assert response.status_code == 200
    assert {k: response.json()[k] for k in TIME} == {
        "target_hours_per_day": 7.5, "target_percent": 80.0, "long_timer_hours": 10.0}
    assert _file(path) == {"rounding_minutes": 15, "currency": "EUR",
                           "target_hours_per_day": 7.5, "target_percent": 80.0,
                           "long_timer_hours": 10.0}
    assert client.get("/api/settings/general").json()["target_percent"] == 80.0


@pytest.mark.postgres
def test_0_is_accepted_and_reports_and_me_use_a_save_on_the_next_request(client, app_db,
                                                                         tmp_path, frozen):
    _seed(_data_layer(1, tmp_path))
    assert client.get("/api/reports", params={"period": "day"}).json()["target"] == {
        "hours_per_day": 8.0, "percent": 100.0, "workdays": 1, "hours": 8.0}
    assert client.get("/api/me").json()["long_timer_hours"] == 9.0

    zeros = _put(client, "time", {"target_hours_per_day": 0, "target_percent": 0,
                                  "long_timer_hours": 0})

    assert zeros.status_code == 200
    assert {k: zeros.json()[k] for k in TIME} == {
        "target_hours_per_day": 0.0, "target_percent": 0.0, "long_timer_hours": 0.0}
    assert _file(_settings(tmp_path) / "time_settings.yml") == {
        "target_hours_per_day": 0.0, "target_percent": 0.0, "long_timer_hours": 0.0}
    assert client.get("/api/reports", params={"period": "day"}).json()["target"] == {
        "hours_per_day": 0.0, "percent": 0.0, "workdays": 1, "hours": 0.0}
    assert client.get("/api/me").json()["long_timer_hours"] == 0.0

    assert _put(client, "time", TIME).status_code == 200

    assert client.get("/api/reports", params={"period": "day"}).json()["target"] == {
        "hours_per_day": 7.5, "percent": 80.0, "workdays": 1, "hours": 6.0}
    assert client.get("/api/me").json()["long_timer_hours"] == 10.0


@pytest.mark.postgres
def test_the_bounds_themselves_are_accepted(client, app_db, tmp_path):
    response = _put(client, "time", {"target_hours_per_day": 24, "target_percent": 1000,
                                     "long_timer_hours": 24})

    assert response.status_code == 200
    assert {k: response.json()[k] for k in TIME} == {
        "target_hours_per_day": 24.0, "target_percent": 1000.0, "long_timer_hours": 24.0}


@pytest.mark.postgres
@pytest.mark.parametrize("change", [
    {"target_hours_per_day": 25}, {"target_hours_per_day": -1},
    {"target_hours_per_day": 24.01}, {"target_percent": 1000.5}, {"target_percent": -1},
    {"long_timer_hours": 25}, {"long_timer_hours": -1}, {"long_timer_hours": None},
    {"target_percent": "lots"},
], ids=lambda change: "-".join(f"{k}={v}" for k, v in change.items()))
def test_a_value_outside_its_bounds_is_422_and_saves_nothing(client, app_db, tmp_path, change):
    _settings(tmp_path).mkdir()
    path = _settings(tmp_path) / "time_settings.yml"
    path.write_text("rounding_minutes: 15\n", encoding="utf-8")

    response = _put(client, "time", {**TIME, **change})

    assert response.status_code == 422
    assert path.read_text(encoding="utf-8") == "rounding_minutes: 15\n"
    assert client.get("/api/settings/general").json()["target_hours_per_day"] == 8.0


@pytest.mark.postgres
@pytest.mark.parametrize("missing", list(TIME))
def test_all_three_time_settings_are_required(client, app_db, tmp_path, missing):
    response = _put(client, "time", {k: v for k, v in TIME.items() if k != missing})

    assert response.status_code == 422
    assert [e["loc"] for e in response.json()["detail"]] == [["body", missing]]
    assert not (_settings(tmp_path) / "time_settings.yml").exists()


@pytest.mark.postgres
def test_a_time_settings_file_that_cannot_be_read_is_left_as_it_is(client, app_db, tmp_path):
    """Merging into a file that is not settings would drop what it holds: the
    save is refused, as time_settings.save refuses it."""
    assert client.get("/api/settings/general").status_code == 200  # the user's settings loaded
    path = _settings(tmp_path) / "time_settings.yml"
    path.parent.mkdir(exist_ok=True)
    path.write_text("rounding_minutes: [15\n", encoding="utf-8")  # a hand edit gone wrong

    response = _put(client, "time", TIME)

    assert response.status_code == 409
    assert response.json()["detail"].startswith("Your time settings file could not be read")
    assert str(tmp_path) not in response.text  # no server path in the answer
    assert path.read_text(encoding="utf-8") == "rounding_minutes: [15\n"


# ── PUT /api/settings/accent ────────────────────────────────────────────────


@pytest.mark.postgres
@pytest.mark.parametrize("accent", appearance.ACCENTS)
def test_each_accent_is_saved_and_me_answers_it(client, app_db, tmp_path, accent):
    response = _put(client, "accent", {"accent": accent})

    assert response.status_code == 200
    assert response.json()["accent"] == accent
    assert _file(_settings(tmp_path) / "appearance.yml") == {"accent": accent}
    assert client.get("/api/me").json()["accent"] == accent
    assert client.get("/api/settings/general").json()["accent"] == accent


@pytest.mark.postgres
def test_saving_the_accent_again_changes_nothing(client, app_db, tmp_path):
    first = _put(client, "accent", {"accent": "violet"})
    content = (_settings(tmp_path) / "appearance.yml").read_text(encoding="utf-8")
    again = _put(client, "accent", {"accent": "violet"})

    assert first.status_code == again.status_code == 200
    assert first.json() == again.json()
    assert (_settings(tmp_path) / "appearance.yml").read_text(encoding="utf-8") == content


@pytest.mark.postgres
@pytest.mark.parametrize("body", [{"accent": "pink"}, {"accent": "Amber"}, {"accent": ""},
                                  {"accent": "#fbbf24"}, {"accent": None}, {}])
def test_an_accent_that_is_not_one_of_the_seven_is_422(client, app_db, tmp_path, body):
    assert _put(client, "accent", {"accent": "sky"}).status_code == 200

    response = _put(client, "accent", body)

    assert response.status_code == 422
    assert _file(_settings(tmp_path) / "appearance.yml") == {"accent": "sky"}


def test_the_accents_are_the_mockups_seven_amber_first():
    assert appearance.ACCENTS == ("amber", "orange", "rose", "violet", "sky", "teal", "lime")
    assert appearance.DEFAULT == "amber"


# ── Each user's own, sign-in and the cross-site guard ───────────────────────


def _user_key(app_db, sub: str) -> int:
    with psycopg.connect(app_db) as admin:
        [(key,)] = admin.execute("select key_user from users where bk_user = %s",
                                 (sub,)).fetchall()
    return key


@pytest.mark.postgres
def test_one_users_saves_never_reach_another_users_files_or_zone(client, app_db, hosted,
                                                                  tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    _settings(tmp_path).mkdir()
    (_settings(tmp_path) / "time_settings.yml").write_text("target_hours_per_day: 6\n",
                                                           encoding="utf-8")
    (_settings(tmp_path) / "appearance.yml").write_text("accent: lime\n", encoding="utf-8")
    ada, bob = {ACCESS_HEADER: token(sub=ADA)}, {ACCESS_HEADER: token(sub=BOB)}
    # Neither sees user 1's settings, nor each other's.
    for headers in (ada, bob):
        answer = client.get("/api/settings/general", headers=headers).json()
        assert (answer["target_hours_per_day"], answer["accent"]) == (8.0, "amber")

    assert _put(client, "timezone", {"timezone": "Asia/Tokyo"}, ada).status_code == 200
    assert _put(client, "time", TIME, ada).status_code == 200
    assert _put(client, "accent", {"accent": "rose"}, ada).status_code == 200

    ada_key, bob_key = _user_key(app_db, ADA), _user_key(app_db, BOB)
    ada_folder = tmp_path / "data" / "users" / str(ada_key) / "config"
    assert _file(ada_folder / "appearance.yml") == {"accent": "rose"}
    assert _file(ada_folder / "time_settings.yml") == {
        "target_hours_per_day": 7.5, "target_percent": 80.0, "long_timer_hours": 10.0}
    assert client.get("/api/me", headers=ada).json()["accent"] == "rose"
    # Bob's answers and files, and user 1's, are as they were.
    bob_answer = client.get("/api/settings/general", headers=bob).json()
    assert {k: bob_answer[k] for k in ("timezone", "target_hours_per_day", "target_percent",
                                       "long_timer_hours", "accent")} == {
        "timezone": "Europe/Stockholm", "target_hours_per_day": 8.0, "target_percent": 100.0,
        "long_timer_hours": 9.0, "accent": "amber"}
    bob_folder = tmp_path / "data" / "users" / str(bob_key) / "config"
    assert not (bob_folder / "appearance.yml").exists()
    assert not (bob_folder / "time_settings.yml").exists()
    assert _file(_settings(tmp_path) / "appearance.yml") == {"accent": "lime"}
    assert _file(_settings(tmp_path) / "time_settings.yml") == {"target_hours_per_day": 6}
    assert db.get_user_timezone() == "Europe/Stockholm"
    assert _data_layer(bob_key, tmp_path).get_user_timezone() == "Europe/Stockholm"
    assert _data_layer(ada_key, tmp_path).get_user_timezone() == "Asia/Tokyo"


@pytest.mark.postgres
def test_cross_site_settings_writes_are_refused(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    cross = {"Sec-Fetch-Site": "cross-site"}

    responses = (_put(client, "timezone", {"timezone": "Asia/Tokyo"}, cross),
                 _put(client, "time", TIME, cross),
                 _put(client, "accent", {"accent": "rose"}, cross),
                 _put(client, "accent", {"accent": "rose"}, {"Origin": "https://evil.example"}))

    assert [r.status_code for r in responses] == [403, 403, 403, 403]
    assert all(r.json() == {"error": "cross-site request refused"} for r in responses)
    assert db.get_user_timezone() == "Europe/Stockholm"
    assert not (_settings(tmp_path) / "time_settings.yml").exists()
    assert not (_settings(tmp_path) / "appearance.yml").exists()


def test_the_settings_routes_need_a_sign_in(client, hosted):
    for response in (client.get("/api/settings/general"),
                     _put(client, "timezone", {"timezone": "Asia/Tokyo"}),
                     _put(client, "time", TIME),
                     _put(client, "accent", {"accent": "rose"})):
        assert response.status_code == 401
        assert response.json() == {"detail": "Not signed in"}


def test_with_the_switch_off_there_are_no_settings_routes(monkeypatch):
    monkeypatch.delenv(api.SWITCH, raising=False)
    app = _App()
    main.install_routes(app)
    off = TestClient(app)

    assert off.get("/api/settings/general").status_code == 404
    for what, body in (("timezone", {"timezone": "Asia/Tokyo"}), ("time", TIME),
                       ("accent", {"accent": "rose"})):
        assert _put(off, what, body).status_code == 404
