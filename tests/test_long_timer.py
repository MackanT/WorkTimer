"""Timers left running (6.4.0, spec D24, D25): the user's limit
(time_settings.long_timer_hours, default 9, 0 = off), the check in
src/timers.py — which timers are past it and which warnings are due, each once
per timer, measured from the absolute start so a tab with a stale zone agrees —
the running timers' entry keys and start times from the data layer, and on a
page: the red nav pill, the sticky warning, "running since yesterday" in the
user's zone, a tab whose zone went stale, limit 0 and the Settings field
(empty = the default).

The decision tests need nothing else. The page tests run the app on a
throwaway Postgres database as user 1, like tests/test_user_timezone.py, with
the settings folder (user 1's time_settings.yml) in a temporary folder.
"""

import asyncio
import logging
import re
from datetime import datetime, time, timedelta, timezone
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest
import yaml

from src import time_settings
from src.config import LONG_TIMER_HOURS_DEFAULT, long_timer_hours
from src.timers import TimerCheck, check_running_timers

STOCKHOLM = ZoneInfo("Europe/Stockholm")
AUCKLAND = ZoneInfo("Pacific/Auckland")
NEW_YORK = ZoneInfo("America/New_York")


def _timer(time_id, start, zone=STOCKHOLM, customer="Acme", project="Build"):
    """A running timer as get_running_timer_details() hands it out: started at
    `start` on `zone`'s clock (the user's stored zone)."""
    epoch = datetime.strptime(start, "%Y-%m-%d %H:%M:%S").replace(tzinfo=zone).timestamp()
    return {"time_id": time_id, "customer_name": customer, "project_name": project,
            "start_time": start, "start_epoch": epoch}


def _at(text: str, zone=STOCKHOLM) -> datetime:
    """An instant: `text` on `zone`'s clock."""
    return datetime.strptime(text, "%Y-%m-%d %H:%M").replace(tzinfo=zone)


# ── the limit ───────────────────────────────────────────────────────────────


def test_the_shipped_limit_is_9_hours(project_root):
    shipped = yaml.safe_load((project_root / "config" / "config_ui.yml").read_text("utf-8"))
    assert shipped["time_settings"]["long_timer_hours"] == 9
    assert long_timer_hours(shipped["time_settings"]) == 9


@pytest.mark.parametrize("settings, hours", [
    ({"long_timer_hours": 4.5}, 4.5), ({"long_timer_hours": "6"}, 6), ({"long_timer_hours": 0}, 0),
    ({}, LONG_TIMER_HOURS_DEFAULT), (None, LONG_TIMER_HOURS_DEFAULT),
    ({"long_timer_hours": "soon"}, LONG_TIMER_HOURS_DEFAULT),
    ({"long_timer_hours": -1}, LONG_TIMER_HOURS_DEFAULT),
    ({"long_timer_hours": None}, LONG_TIMER_HOURS_DEFAULT),
    ({"long_timer_hours": True}, LONG_TIMER_HOURS_DEFAULT),
])
def test_the_users_limit_is_read_with_a_fallback(settings, hours):
    assert long_timer_hours(settings) == hours


# ── the decision ────────────────────────────────────────────────────────────


def test_a_timer_under_the_limit_is_left_alone():
    check = check_running_timers([_timer(7, "2026-12-14 08:00:00")], 9,
                                 _at("2026-12-14 16:59"), STOCKHOLM)

    assert check.long == frozenset() and check.warnings == () and check.warned == ()


def test_a_timer_over_the_limit_turns_red_and_warns_once():
    check = check_running_timers([_timer(7, "2026-12-14 08:00:00")], 9,
                                 _at("2026-12-14 17:01"), STOCKHOLM)

    assert check.long == {7}
    assert check.warnings == (("long:7", "Timer Acme / Build has run for more than 9 h "
                               "(since 08:00) — stop it if you're done."),)
    assert check.warned == ("long:7",)


def test_an_already_warned_timer_stays_red_without_a_second_warning():
    check = check_running_timers([_timer(7, "2026-12-14 08:00:00")], 9,
                                 _at("2026-12-14 18:30"), STOCKHOLM, warned=["long:7"])

    assert check.long == {7}
    assert check.warnings == ()
    assert check.warned == ("long:7",)


def test_only_the_long_timer_of_several_is_red():
    timers = [_timer(7, "2026-12-14 07:00:00"),
              _timer(8, "2026-12-14 15:00:00", project="Support")]
    check = check_running_timers(timers, 8.5, _at("2026-12-14 16:00"), STOCKHOLM)

    assert check.long == {7}
    assert [w for w, _ in check.warnings] == ["long:7"]
    assert "more than 8.5 h" in check.warnings[0][1]


def test_a_timer_running_past_the_users_midnight_gets_its_own_warning():
    """Dates are read in the user's zone: 23:30 yesterday is under the limit,
    but before today."""
    check = check_running_timers([_timer(7, "2026-12-13 23:30:00", AUCKLAND)], 9,
                                 _at("2026-12-14 00:15", AUCKLAND), AUCKLAND)

    assert check.long == frozenset()
    assert check.warnings == (("yesterday:7", "Timer Acme / Build has been running since "
                               "yesterday 23:30 — did you forget to stop it?"),)
    assert check.warned == ("yesterday:7",)

    started_today = check_running_timers([_timer(8, "2026-12-14 00:05:00", AUCKLAND)], 9,
                                         _at("2026-12-14 00:15", AUCKLAND), AUCKLAND)
    assert started_today.warnings == ()


def test_a_tab_whose_zone_is_stale_measures_the_same_run():
    """The user moved to New York in another tab; this tab still has
    Stockholm. The data layer hands out the start on the stored zone's clock
    (19:55 in New York) and as an absolute time: the run is 5 minutes, not 6
    hours, and the start's date is read in this tab's zone like "today"
    (01:55 and 02:00 in Stockholm) — no warning of either kind."""
    timer = _timer(7, "2026-12-14 19:55:00", NEW_YORK)
    now = _at("2026-12-15 02:00", STOCKHOLM)  # 20:00 in New York

    assert check_running_timers([timer], 4, now, STOCKHOLM) == TimerCheck(frozenset(), (), ())
    assert check_running_timers([timer], 4, now, NEW_YORK) == TimerCheck(frozenset(), (), ())


def test_now_must_be_an_instant():
    with pytest.raises(ValueError, match="timezone-aware"):
        check_running_timers([_timer(7, "2026-12-14 08:00:00")], 9,
                             _at("2026-12-14 09:00").replace(tzinfo=None), STOCKHOLM)


def test_long_and_past_midnight_are_two_warnings_each_once():
    timers = [_timer(7, "2026-12-11 22:00:00")]
    first = check_running_timers(timers, 9, _at("2026-12-14 09:00"), STOCKHOLM)

    assert [w for w, _ in first.warnings] == ["long:7", "yesterday:7"]
    assert "(since 2026-12-11 22:00)" in first.warnings[0][1]
    assert "running since 2026-12-11 22:00" in first.warnings[1][1]  # not "yesterday"
    again = check_running_timers(timers, 9, _at("2026-12-14 09:01"), STOCKHOLM,
                                 warned=first.warned)
    assert again.warnings == () and again.long == {7}
    assert again.warned == ("long:7", "yesterday:7")


def test_limit_0_means_no_long_timer_warning():
    timers = [_timer(7, "2026-12-13 08:00:00")]
    check = check_running_timers(timers, 0, _at("2026-12-14 10:00"), STOCKHOLM)

    assert check.long == frozenset()
    assert [w for w, _ in check.warnings] == ["yesterday:7"]  # its own warning stays


def test_the_run_is_measured_across_a_dst_change():
    """Stockholm springs forward at 02:00 on 2026-03-29: 20:00 to 05:30 on the
    clock is 8.5 hours, not 9.5."""
    timers = [_timer(7, "2026-03-28 20:00:00")]

    assert check_running_timers(timers, 9, _at("2026-03-29 05:30"), STOCKHOLM).long == frozenset()
    assert check_running_timers(timers, 9, _at("2026-03-29 06:30"), STOCKHOLM).long == {7}


def test_a_stopped_timers_warnings_are_forgotten():
    timers = [_timer(8, "2026-12-14 15:00:00", project="Support")]
    check = check_running_timers(timers, 9, _at("2026-12-14 16:00"), STOCKHOLM,
                                 warned=["long:7", "yesterday:7", "long:8"])

    assert check.warned == ("long:8",)


# ── the data layer ──────────────────────────────────────────────────────────


def _ids(db, customer, project):
    df = db.get_data_input_list()
    row = df[(df.customer_name == customer) & (df.project_name == project)].iloc[0]
    return int(row.customer_id), int(row.project_id)


@pytest.mark.postgres
def test_running_timers_come_with_their_entry_key_and_local_and_absolute_start(db):
    db.insert_customer("Acme", "2026-01-01", 1000)
    db.insert_project("Acme", "Build")
    db.insert_project("Acme", "Support")
    db.insert_customer("Beta", "2026-01-01", 800)
    db.insert_project("Beta", "Ops")
    db.insert_timer_start_row(*_ids(db, "Beta", "Ops"), "2026-09-01 08:00")
    db.insert_timer_start_row(*_ids(db, "Acme", "Support"), "2026-09-01 09:00")

    details = db.get_running_timer_details()

    assert list(details.columns) == ["time_id", "customer_name", "project_name", "start_time",
                                     "start_epoch"]
    assert [tuple(r) for r in details[["customer_name", "project_name", "start_time"]].values] == [
        ("Acme", "Support", "2026-09-01 09:00:00"), ("Beta", "Ops", "2026-09-01 08:00:00")]
    # Stockholm is UTC+2 in September: the starts as instants.
    assert details["start_epoch"].tolist() == [
        datetime(2026, 9, 1, 7, tzinfo=timezone.utc).timestamp(),
        datetime(2026, 9, 1, 6, tzinfo=timezone.utc).timestamp()]
    # get_running_timer_names is as it was, for its callers.
    assert list(db.get_running_timer_names().columns) == ["customer_name", "project_name"]

    db.set_user_timezone("America/New_York")  # the start, on the user's clock
    moved = db.get_running_timer_details()
    assert moved["start_time"].tolist() == ["2026-09-01 03:00:00", "2026-09-01 02:00:00"]
    assert moved["start_epoch"].tolist() == details["start_epoch"].tolist()  # the same instants

    db.delete_time_entry(int(details["time_id"].iloc[0]))  # the key is the entry's
    assert db.get_running_timer_details()["project_name"].tolist() == ["Ops"]


# ── on a page ───────────────────────────────────────────────────────────────

LONG_WARNING = "Timer Acme / Build has run for more than 9 h"


def on_a_page(test):
    """A page test: the app on a simulated browser (NiceGUI's user fixture)."""
    from src.pages import root

    for mark in (pytest.mark.module_under_test(root), pytest.mark.asyncio(loop_scope="module"),
                 pytest.mark.postgres):
        test = mark(test)
    return test


@pytest.fixture(scope="module")
def app_url(pg_schema_db_module, pg_logins, tmp_path_factory):
    """The app role's URL for a database with Acme's two projects; the app's
    shared connection pool is closed when the module is done."""
    pytest.importorskip("psycopg")
    from psycopg.conninfo import make_conninfo

    from src import globals as wt_globals
    from src.pg_connection import PgConfig, Pools
    from src.pg_database import PgDatabase

    url = make_conninfo(pg_schema_db_module, user="worktimer_app",
                        password=pg_logins["worktimer_app"])
    pools = Pools(PgConfig(url), max_size=1)
    db = PgDatabase(pools, logging.getLogger("long_timer.seed"),
                    secrets_dir=str(tmp_path_factory.mktemp("seed")))
    db.insert_customer("Acme", "2026-01-01", 1000)
    db.insert_project("Acme", "Build")
    db.insert_project("Acme", "Support")
    pools.close()
    yield url
    for key in [k for k in wt_globals._shared_databases if isinstance(k, tuple) and k[0] == url]:
        wt_globals._shared_databases.pop(key)
    if url in wt_globals._shared_pools:
        wt_globals._shared_pools.pop(url).close()


@pytest.fixture
def app_on_pg(app_url, tmp_path, tmp_path_factory, monkeypatch):
    """The app on that database, offline, as user 1, its settings folder a
    temporary one; afterwards no timer runs and the zone is Stockholm again.
    Listed before `user`, so it runs before NiceGUI's fixtures reset storage."""
    from nicegui.storage import Storage

    from _smoke import REAL_STORAGE
    from src import clock
    from src.core import app as core_app
    from src.pg_connection import PgConfig, Pools
    from src.pg_database import PgDatabase
    from src.services import update_checker

    assert Storage.path.resolve() != REAL_STORAGE
    settings = tmp_path / "settings"
    settings.mkdir()
    monkeypatch.setenv("DATABASE_URL", app_url)
    monkeypatch.setenv("DB_NAME", str(tmp_path_factory.mktemp("data") / "worktimer.db"))
    monkeypatch.setenv("WORKTIMER_SETTINGS_DIR", str(settings))
    monkeypatch.setattr(core_app, "_config_loaders", {})
    monkeypatch.setattr(update_checker, "_fetch_latest_blocking", update_checker._current_version)

    async def offline(self):
        return False

    monkeypatch.setattr(core_app.AppCore, "_check_internet", offline)
    pools = Pools(PgConfig(app_url), max_size=1)
    db = PgDatabase(pools, logging.getLogger("long_timer.test"),
                    secrets_dir=str(tmp_path_factory.mktemp("long_timer")))
    yield SimpleNamespace(db=db, settings=settings)
    for time_id in db.get_running_timer_details()["time_id"]:
        db.delete_time_entry(int(time_id))
    db.set_user_timezone(clock.DEFAULT_ZONE)
    pools.close()


def _start(db, project: str, start: datetime) -> int:
    """Start Acme's `project` timer at `start` (the user's local time); its key."""
    db.insert_timer_start_row(*_ids(db, "Acme", project), f"{start:%Y-%m-%d %H:%M}")
    details = db.get_running_timer_details()
    return int(details[details.project_name == project]["time_id"].iloc[0])


def _spy(monkeypatch):
    """Record the shell's checks ((warned it read, result, timers)) and every
    notification ((message, keyword arguments)) — still shown."""
    from src.core import events
    from src.pages import root

    checks, notes = [], []
    real_check, real_notify = root.check_running_timers, events.EventBus.notify

    def check(timers, limit_hours, now, zone, warned=()):
        result = real_check(timers, limit_hours, now, zone, warned)
        checks.append((list(warned or ()), result, list(timers)))
        return result

    def notify(self, message, **kwargs):
        notes.append((message, kwargs))
        return real_notify(self, message, **kwargs)

    monkeypatch.setattr(root, "check_running_timers", check)
    monkeypatch.setattr(events.EventBus, "notify", notify)
    return checks, notes


async def _until(condition, what: str):
    for _ in range(200):
        if condition():
            return
        await asyncio.sleep(0.05)
    raise AssertionError(f"timed out waiting for {what}")


async def _open(user, path: str):
    from _smoke import page_built
    from src.core import app as core_app

    user.javascript_rules[re.compile(r".*resolvedOptions\(\)\.timeZone")] = lambda _: None
    await user.open(path)
    await page_built()
    return core_app._app_cores[user.client.id]


def _pills(user) -> dict:
    """The nav bar's timer pills: {label: red?}."""
    from nicegui import ui

    return {e.text: "text-red-300" in e.classes for e in user.client.elements.values()
            if isinstance(e, ui.label) and "rounded-full" in e.classes and " / " in e.text}


@on_a_page
async def test_a_long_timer_turns_red_and_warns_once_on_any_page(app_on_pg, user, monkeypatch):
    from src import clock

    checks, notes = _spy(monkeypatch)
    now = clock.now_local(STOCKHOLM)
    build = _start(app_on_pg.db, "Build", now - timedelta(hours=10))
    _start(app_on_pg.db, "Support", now - timedelta(minutes=30))

    await _open(user, "/log")  # not the Time Tracker
    await _until(lambda: any(LONG_WARNING in m for m, _ in notes), "the long-timer warning")

    [(message, kwargs)] = [(m, k) for m, k in notes if LONG_WARNING in m]
    assert kwargs == {"type_": "warning", "close_button": "Dismiss", "timeout": 0}  # sticky
    await user.should_see(LONG_WARNING)
    await _until(lambda: _pills(user) == {"Acme / Build": True, "Acme / Support": False},
                 "a red Build pill beside a green Support pill")

    # Remembered for this browser: the next page load shows the pill red, but
    # the check — reading that it warned — warns no more.
    notes.clear()
    seen = len(checks)
    await _open(user, "/time")
    await _until(lambda: any(f"long:{build}" in warned for warned, *_ in checks[seen:]),
                 "a check that knows the warning was shown")
    assert not [m for m, _ in notes if LONG_WARNING in m]
    assert _pills(user)["Acme / Build"] is True


@on_a_page
async def test_running_since_yesterday_follows_the_users_zone(app_on_pg, user, monkeypatch):
    """Auckland is 11–13 hours ahead of Stockholm: a timer started at 23:59
    on Auckland's yesterday warns although the server's date may still be
    that same day."""
    from src import clock

    _, notes = _spy(monkeypatch)
    app_on_pg.db.set_user_timezone("Pacific/Auckland")
    yesterday = clock.now_local(AUCKLAND).date() - timedelta(days=1)
    _start(app_on_pg.db, "Support", datetime.combine(yesterday, time(23, 59)))

    core = await _open(user, "/time")
    assert core.timezone.key == "Pacific/Auckland"
    expected = "Timer Acme / Support has been running since yesterday 23:59"
    await _until(lambda: any(expected in m for m, _ in notes), "the past-midnight warning")
    [(_, kwargs)] = [(m, k) for m, k in notes if expected in m]
    assert kwargs["timeout"] == 0 and kwargs["close_button"] == "Dismiss"


@on_a_page
async def test_a_tab_whose_zone_went_stale_measures_the_same_run(app_on_pg, user, monkeypatch):
    """This tab opened on Stockholm; then the user moved to New York in another
    tab and started a timer 5 minutes ago there. The data layer now hands out
    the start on New York's clock, the tab still reads Stockholm's: the check
    measures from the absolute start and reads both dates in Stockholm — no
    long-timer warning (limit 4 h), no "since yesterday", no red pill."""
    from src import clock
    from src.pages import root

    instant = datetime(2026, 12, 1, 1, 0, tzinfo=timezone.utc)  # 02:00 Stockholm, 20:00 NY
    monkeypatch.setattr(clock, "now_in", lambda tz: instant.astimezone(tz).replace(tzinfo=None))
    monkeypatch.setattr(root, "TIMER_CHECK_SECONDS", 0.1)  # the shell's minute, shortened
    (app_on_pg.settings / "time_settings.yml").write_text("long_timer_hours: 4\n", "utf-8")
    checks, notes = _spy(monkeypatch)

    core = await _open(user, "/log")
    assert core.timezone.key == "Europe/Stockholm"
    app_on_pg.db.set_user_timezone("America/New_York")  # in another tab
    _start(app_on_pg.db, "Build", datetime(2026, 11, 30, 19, 55))  # New York's clock

    def checks_with_the_timer():
        return [result for _, result, timers in checks if timers]

    await _until(lambda: len(checks_with_the_timer()) >= 3, "checks that see the timer")
    assert core.timezone.key == "Europe/Stockholm"  # still stale
    assert all(result == TimerCheck(frozenset(), (), ())
               for result in checks_with_the_timer())
    assert not [m for m, _ in notes if "has run for more than" in m or "running since" in m]
    assert _pills(user) == {"Acme / Build": False}


@on_a_page
async def test_limit_0_from_the_users_time_settings_means_no_long_timer_warning(
        app_on_pg, user, monkeypatch):
    from src import clock

    (app_on_pg.settings / "time_settings.yml").write_text("long_timer_hours: 0\n", "utf-8")
    checks, notes = _spy(monkeypatch)
    _start(app_on_pg.db, "Build", clock.now_local(STOCKHOLM) - timedelta(hours=10))

    core = await _open(user, "/log")
    # As the shell reads it (next-ui-build-5 D3): the loader's current settings.
    assert time_settings.read(core.config_loader).long_timer_hours == 0
    assert time_settings.read(core.config_loader).target_percent == 100  # the rest still shipped
    await _until(lambda: len(checks) >= 2, "the check after the browser connected")

    assert not [m for m, _ in notes if "has run for more than" in m]
    assert _pills(user) == {"Acme / Build": False}


@on_a_page
async def test_settings_edits_the_limit(app_on_pg, user):
    from nicegui import ui
    from nicegui.testing.user_interaction import UserInteraction

    core = await _open(user, "/settings?tab=data")
    await user.should_see("Time & billing defaults")
    field = next(e for e in user.client.elements.values()
                 if isinstance(e, ui.number) and e.props.get("label") == "Warn after (h)")
    assert field.value == 9
    card = next(a for a in field.ancestors() if isinstance(a, ui.card))
    save = next(e for e in card.descendants() if isinstance(e, ui.button) and e.text == "Save")

    with user.client:
        field.value = 4.5
    UserInteraction(user, {save}, None).click()
    await user.should_see("Time & billing defaults saved")

    saved = yaml.safe_load((app_on_pg.settings / "time_settings.yml").read_text("utf-8"))
    assert saved["long_timer_hours"] == 4.5
    # The shell's next check reads the loader's current settings (next-ui-build-5 D3).
    assert time_settings.read(core.config_loader).long_timer_hours == 4.5

    # Cleared, the field saves the default; 0 still turns the warning off.
    for typed, stored in ((None, LONG_TIMER_HOURS_DEFAULT), (0, 0)):
        with user.client:
            field.value = typed
        UserInteraction(user, {save}, None).click()
        await _until(lambda: _stored_limit(app_on_pg.settings) == stored,
                     f"the limit saved as {stored}")
        assert time_settings.read(core.config_loader).long_timer_hours == stored


def _stored_limit(settings):
    return yaml.safe_load((settings / "time_settings.yml").read_text("utf-8"))["long_timer_hours"]
