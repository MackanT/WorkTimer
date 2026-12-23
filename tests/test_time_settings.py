"""The user's time settings (spec next-ui-build-5 D3, D4; decision 53 Q10
fixes 3 and 4): src/time_settings.py reads the targets and the long-timer
limit from the loader's current settings, the shipped default for a value
missing or unreadable and 0 as 0; a save merges into the user's
time_settings.yml, keeping every other key, and reloads the loader, so a save
after another file's reload (Q10 fix 3: a tab's orphaned core.ui_config)
still reaches the API and a new loader. On a page: NiceGUI's Time & billing
card shows and saves a 0 as 0 through it, NiceGUI's Reports shows "—" for
Of target without a target, and an open tab's long-timer check follows a save.

The loaders read a temp copy of config/, as tests/test_per_user_settings.py's
do. The page tests run the app on a throwaway Postgres database as user 1,
its settings folder a temporary one, as tests/test_long_timer.py's do.
"""

import asyncio
import logging
import re
import shutil
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml

from src import time_settings
from src.api import deps
from src.config import ConfigLoader
from src.time_settings import TimeSettings

REPO_CONFIG = Path(__file__).resolve().parents[1] / "config"


@pytest.fixture
def config(tmp_path, monkeypatch):
    """A copy of config/ as user 1's settings folder, data/ beside it, and the
    working directory its parent (the loaders' default folder is ./config)."""
    folder = tmp_path / "app" / "config"
    shutil.copytree(REPO_CONFIG, folder)
    for written in ("time_settings.yml", "description_templates.yml"):
        (folder / written).unlink(missing_ok=True)  # only what ships
    monkeypatch.setenv("DB_NAME", str(tmp_path / "data" / "worktimer.db"))
    monkeypatch.delenv("WORKTIMER_SETTINGS_DIR", raising=False)
    monkeypatch.chdir(folder.parent)
    return folder


def _loader(config, user_key=1) -> ConfigLoader:
    loader = ConfigLoader(str(config), user_key=user_key)
    loader.load_all()
    return loader


class _Settings:
    """A loader stand-in whose UI config has this time_settings block."""

    def __init__(self, block):
        self.block = block

    def get_raw_dict(self, key):
        return {"time_settings": self.block} if key == "ui" else {}


# ── read ────────────────────────────────────────────────────────────────────


def test_read_gives_the_shipped_settings_without_a_file_of_the_users(config):
    shipped = yaml.safe_load((config / "config_ui.yml").read_text("utf-8"))["time_settings"]
    assert (shipped["target_hours_per_day"], shipped["target_percent"],
            shipped["long_timer_hours"]) == (8, 100, 9)

    assert time_settings.read(_loader(config)) == TimeSettings(8.0, 100.0, 9.0)
    assert time_settings.read(_loader(config)) == time_settings.DEFAULTS


@pytest.mark.parametrize("block", [
    {}, None, "not a mapping", [1, 2],
    {"target_hours_per_day": None, "target_percent": None, "long_timer_hours": None},
    {"target_hours_per_day": "", "target_percent": "", "long_timer_hours": ""},
    {"target_hours_per_day": "soon", "target_percent": "lots", "long_timer_hours": "late"},
    {"target_hours_per_day": True, "target_percent": False, "long_timer_hours": True},
    {"target_hours_per_day": float("nan"), "target_percent": float("inf"),
     "long_timer_hours": float("-inf")},
    {"target_hours_per_day": [8], "target_percent": {"x": 1}, "long_timer_hours": [9]},
])
def test_a_missing_or_unreadable_value_is_the_shipped_default(block):
    assert time_settings.read(_Settings(block)) == TimeSettings(8.0, 100.0, 9.0)


def test_0_stays_0():
    zero = {"target_hours_per_day": 0, "target_percent": 0, "long_timer_hours": 0}

    assert time_settings.read(_Settings(zero)) == TimeSettings(0.0, 0.0, 0.0)
    assert time_settings.read(_Settings({k: "0" for k in zero})) == TimeSettings(0.0, 0.0, 0.0)
    assert time_settings.read(_Settings({k: 0.0 for k in zero})) == TimeSettings(0.0, 0.0, 0.0)


def test_read_takes_numbers_and_text_numbers():
    block = {"target_hours_per_day": "7.5", "target_percent": 60, "long_timer_hours": 4.5}

    assert time_settings.read(_Settings(block)) == TimeSettings(7.5, 60.0, 4.5)


def test_below_0_a_target_is_kept_and_the_limit_is_the_default():
    """As before: NiceGUI's Reports took a negative target as it was, and the
    long-timer check takes a negative limit as the default (6.4.0, D24)."""
    block = {"target_hours_per_day": -2, "target_percent": -5, "long_timer_hours": -1}

    assert time_settings.read(_Settings(block)) == TimeSettings(-2.0, -5.0, 9.0)


def test_value_reads_one_setting_by_the_same_rule():
    assert time_settings.value({"target_percent": 0}, "target_percent") == 0.0
    assert time_settings.value({"target_percent": None}, "target_percent") == 100.0
    assert time_settings.value(None, "target_hours_per_day") == 8.0
    assert time_settings.value({"long_timer_hours": None}, "long_timer_hours") == 9.0
    with pytest.raises(KeyError):
        time_settings.value({}, "rounding_minutes")


def test_read_takes_the_loaders_current_settings_never_a_copy(config):
    loader = _loader(config)
    (config / "time_settings.yml").write_text("target_hours_per_day: 6\n", "utf-8")

    assert time_settings.read(loader).target_hours_per_day == 8.0  # not reloaded yet
    loader.reload_config("time_settings.yml")
    assert time_settings.read(loader).target_hours_per_day == 6.0


# ── save ────────────────────────────────────────────────────────────────────


def test_save_keeps_every_other_key_and_reloads(config):
    path = config / "time_settings.yml"
    path.write_text("rounding_minutes: 15\nrounding_mode: nearest\ncurrency: kr\n"
                    "target_hours_per_day: 7\nsomething_else: kept\n", "utf-8")
    loader = _loader(config)
    assert time_settings.read(loader) == TimeSettings(7.0, 100.0, 9.0)

    time_settings.save(loader, {"target_hours_per_day": 0, "target_percent": 0,
                                "long_timer_hours": 4.5})

    assert yaml.safe_load(path.read_text("utf-8")) == {
        "rounding_minutes": 15, "rounding_mode": "nearest", "currency": "kr",
        "target_hours_per_day": 0, "something_else": "kept",
        "target_percent": 0, "long_timer_hours": 4.5,
    }
    assert time_settings.read(loader) == TimeSettings(0.0, 0.0, 4.5)  # reloaded
    block = time_settings.block(loader)
    assert (block["rounding_minutes"], block["currency"]) == (15, "kr")
    assert not path.with_name("time_settings.yml.saving").exists()


def test_save_creates_the_users_file_in_their_own_folder(config, tmp_path):
    ada = _loader(config, user_key=2)
    assert not ada.user_path("time_settings.yml").exists()

    time_settings.save(ada, {"target_percent": 75})

    path = tmp_path / "data" / "users" / "2" / "config" / "time_settings.yml"
    assert ada.user_path("time_settings.yml") == path
    assert yaml.safe_load(path.read_text("utf-8")) == {"target_percent": 75}
    assert time_settings.read(ada) == TimeSettings(8.0, 75.0, 9.0)
    assert time_settings.read(_loader(config)) == TimeSettings(8.0, 100.0, 9.0)  # user 1's own


@pytest.mark.parametrize("content", ["target_percent: [unclosed\n", "- a\n- list\n"])
def test_save_refuses_a_file_it_cannot_merge_into_and_leaves_it(config, content):
    path = config / "time_settings.yml"
    loader = _loader(config)
    path.write_text(content, "utf-8")

    with pytest.raises(ValueError):
        time_settings.save(loader, {"target_percent": 0})

    assert path.read_text("utf-8") == content
    assert time_settings.read(loader).target_percent == 100.0


def test_a_save_after_another_files_reload_reaches_the_api_and_a_new_loader(config):
    """Q10 fix 3: a tab keeps the UI config it opened with (core.ui_config).
    Saving the description templates reloads the user's UI config, which
    orphans that copy; NiceGUI then wrote the time settings into it, which
    nothing else reads. A save through time_settings reloads the loader."""
    loader = _loader(config)
    tab = loader.get_raw_dict("ui")  # what a tab's core.ui_config holds
    (config / "description_templates.yml").write_text("templates:\n  Epic: EPIC\n", "utf-8")
    loader.reload_config("config_ui.yml")  # Settings → Trackers → Description templates
    assert loader.get_raw_dict("ui") is not tab  # the tab's copy is orphaned

    time_settings.save(loader, {"target_hours_per_day": 0, "target_percent": 40,
                                "long_timer_hours": 3})

    saved = TimeSettings(0.0, 40.0, 3.0)
    assert time_settings.read(loader) == saved
    api = deps.ApiUser(1, None, loader)  # the API's reads, on the user's shared loader
    assert (api.target_hours_per_day(), api.target_percent(), api.long_timer_hours()) == (
        0.0, 40.0, 3.0)
    assert time_settings.read(_loader(config)) == saved  # a new process's
    # The description templates are still merged into the reloaded UI config.
    fields = loader.get_raw_dict("ui")["board_devops_forms"]["add"]["fields"]
    editor = next(f for f in fields if f.get("name") == "description_editor")
    assert editor["templates"]["Epic"] == "EPIC"


# ── NiceGUI's Reports' Of target ────────────────────────────────────────────


def test_niceguis_of_target_is_a_dash_without_a_target():
    from src.pages import reports

    assert reports._target_figures(5.0, 0.0) == {"hours": 0.0, "pct": None}
    assert reports._target_figures(0.0, 0.0)["pct"] is None
    assert reports._target_pct_text(None) == "—"
    assert reports._target_figures(30.0, 40.0) == {"hours": 40.0, "pct": 75.0}
    assert reports._target_pct_text(75.0) == "75%"
    assert reports._target_pct_text(0.0) == "0%"


# ── on a page ───────────────────────────────────────────────────────────────


def on_a_page(test):
    """A page test: the app on a simulated browser (NiceGUI's user fixture)."""
    from src.pages import root

    for mark in (pytest.mark.module_under_test(root), pytest.mark.asyncio(loop_scope="module"),
                 pytest.mark.postgres):
        test = mark(test)
    return test


@pytest.fixture
def app_on_pg(pg_schema_db, pg_logins, tmp_path, monkeypatch):
    """The app on a fresh database, offline, as user 1, its settings folder a
    temporary one: (settings, db), the data layer with Acme's Build project.
    Listed before `user`, so it runs before NiceGUI's fixtures reset storage."""
    from nicegui.storage import Storage
    from psycopg.conninfo import make_conninfo

    from _smoke import REAL_STORAGE
    from src import globals as wt_globals
    from src.core import app as core_app
    from src.pg_connection import PgConfig, Pools
    from src.pg_database import PgDatabase
    from src.services import update_checker

    assert Storage.path.resolve() != REAL_STORAGE
    url = make_conninfo(pg_schema_db, user="worktimer_app", password=pg_logins["worktimer_app"])
    settings = tmp_path / "settings"
    settings.mkdir()
    monkeypatch.setenv("DATABASE_URL", url)
    monkeypatch.delenv("DATABASE_URL_READONLY", raising=False)
    monkeypatch.setenv("DB_NAME", str(tmp_path / "data" / "worktimer.db"))
    monkeypatch.setenv("WORKTIMER_SETTINGS_DIR", str(settings))
    monkeypatch.setattr(core_app, "_config_loaders", {})
    monkeypatch.setattr(update_checker, "_fetch_latest_blocking", update_checker._current_version)

    async def offline(self):
        return False

    monkeypatch.setattr(core_app.AppCore, "_check_internet", offline)
    pools = Pools(PgConfig(url), max_size=1)
    db = PgDatabase(pools, logging.getLogger("time_settings.seed"),
                    secrets_dir=str(tmp_path / "seed"))
    db.insert_customer("Acme", "2026-01-01", 1000)
    db.insert_project("Acme", "Build")
    yield SimpleNamespace(settings=settings, db=db)
    pools.close()
    for key in [k for k in wt_globals._shared_databases if isinstance(k, tuple) and k[0] == url]:
        wt_globals._shared_databases.pop(key)
    if url in wt_globals._shared_pools:
        wt_globals._shared_pools.pop(url).close()


async def _open(user, path: str):
    from _smoke import page_built
    from src.core import app as core_app

    user.javascript_rules[re.compile(r".*resolvedOptions\(\)\.timeZone")] = lambda _: None
    await user.open(path)
    await page_built()
    return core_app._app_cores[user.client.id]


async def _until(condition, what: str):
    for _ in range(200):
        if condition():
            return
        await asyncio.sleep(0.05)
    raise AssertionError(f"timed out waiting for {what}")


def _time_card(user):
    """The Time & billing card: its number fields by label and its Save button."""
    from nicegui import ui

    fields = {e.props.get("label"): e for e in user.client.elements.values()
              if isinstance(e, ui.number)}
    card = next(a for a in fields["Target hours/day"].ancestors() if isinstance(a, ui.card))
    save = next(e for e in card.descendants() if isinstance(e, ui.button) and e.text == "Save")
    return fields, save


@on_a_page
async def test_settings_shows_a_saved_0_as_0_and_saves_through_time_settings(app_on_pg, user):
    from nicegui.testing.user_interaction import UserInteraction

    path = app_on_pg.settings / "time_settings.yml"
    path.write_text("target_hours_per_day: 0\ntarget_percent: 0\nrounding_minutes: 15\n"
                    "currency: kr\nsomething_else: kept\n", "utf-8")

    core = await _open(user, "/settings?tab=data")
    await user.should_see("Time & billing defaults")
    fields, save = _time_card(user)
    assert fields["Target hours/day"].value == 0  # not 8
    assert fields["Target %"].value == 0  # not 100
    assert fields["Default rounding (min)"].value == 15
    tab = core.ui_config  # the copy this tab opened with
    core.config_loader.reload_config("config_ui.yml")  # another card's save, meanwhile

    with user.client:
        fields["Target hours/day"].value = 6.5
        fields["Default rounding (min)"].value = 30
    UserInteraction(user, {save}, None).click()
    await user.should_see("Time & billing defaults saved")

    assert yaml.safe_load(path.read_text("utf-8")) == {
        "target_hours_per_day": 6.5, "target_percent": 0.0, "rounding_minutes": 30,
        "currency": "kr", "something_else": "kept", "rounding_mode": "up",
        "long_timer_hours": 9.0,
    }
    assert time_settings.read(core.config_loader) == TimeSettings(6.5, 0.0, 9.0)
    assert time_settings.block(core.config_loader)["rounding_minutes"] == 30
    assert deps.ApiUser(1, None, core.config_loader).target_hours_per_day() == 6.5
    assert tab is core.ui_config  # the card no longer writes into the tab's copy

    # Emptied, a target saves the default; 0 stays 0.
    with user.client:
        fields["Target hours/day"].value = None
        fields["Target %"].value = 0
    UserInteraction(user, {save}, None).click()
    await _until(lambda: yaml.safe_load(path.read_text("utf-8"))["target_hours_per_day"] == 8,
                 "the emptied target saved as the default")
    assert time_settings.read(core.config_loader) == TimeSettings(8.0, 0.0, 9.0)


@on_a_page
async def test_reports_show_a_dash_for_of_target_without_a_target(app_on_pg, user):
    from zoneinfo import ZoneInfo

    from nicegui import ui

    from src import clock

    (app_on_pg.settings / "time_settings.yml").write_text("target_hours_per_day: 0\n", "utf-8")
    row = app_on_pg.db.get_data_input_list().iloc[0]
    today = clock.today_local(ZoneInfo(clock.DEFAULT_ZONE))  # the user's zone
    app_on_pg.db.insert_manual_time_row(int(row.customer_id), int(row.project_id),
                                        f"{today} 00:00", f"{today} 01:30")

    await _open(user, "/reports")
    await user.should_see("1.5", retries=50)  # the month's hours: the report is loaded

    def tile_texts():
        labels = [e for e in user.client.elements.values()
                  if isinstance(e, ui.label) and e.text.startswith("of target")]
        if len(labels) != 1:
            return None
        card = next(a for a in labels[0].ancestors() if isinstance(a, ui.card))
        return [e.text for e in card.descendants() if isinstance(e, ui.label)]

    await _until(lambda: tile_texts() is not None, "the Of target tile")
    assert tile_texts() == ["—", "of target (0 h)"]


@on_a_page
async def test_an_open_tabs_long_timer_check_follows_a_save(app_on_pg, user, monkeypatch):
    from src.pages import root

    limits = []
    real_check = root.check_running_timers

    def check(timers, limit_hours, now, zone, warned=()):
        limits.append(limit_hours)
        return real_check(timers, limit_hours, now, zone, warned)

    monkeypatch.setattr(root, "check_running_timers", check)
    monkeypatch.setattr(root, "TIMER_CHECK_SECONDS", 0.1)  # the shell's minute, shortened

    core = await _open(user, "/log")
    await _until(lambda: limits and limits[-1] == 9.0, "a check with the shipped limit")
    core.config_loader.reload_config("config_ui.yml")  # the tab's core.ui_config orphaned

    time_settings.save(core.config_loader, {"long_timer_hours": 0})  # e.g. from the new app

    seen = len(limits)
    await _until(lambda: len(limits) > seen and limits[-1] == 0.0, "a check with the saved 0")
