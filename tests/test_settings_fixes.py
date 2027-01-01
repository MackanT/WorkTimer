"""NiceGUI's Settings fixes (spec next-ui-build-5 D15 fixes 1, 2, 6, 8 and 10;
decision 53 Q10):

1. a tag saved with an emptied colour keeps a valid one (a new tag gets the
   default), and a file already broken by it loads with the tag's colour
   defaulted;
2. editing a tag's name renames that tag, never adding a second one;
6. the Trackers tab says when the database read failed, and its sync card
   says "Connecting to your trackers…" until the user's engine is ready and
   then shows its buttons, without a reload, and its last syncs on the
   user's clock, not the server's; the sync service tells "not connected
   yet" from "no tracker";
8. the description templates save only the level shown;
10. Theme has no "Chip background" picker, and no element reads bg-None.

And build 8's D2 (spec next-ui-build-8): every save of the work-item settings
reads its file fresh and changes one entry (src/work_item_settings.py, whose
own tests are tests/test_work_item_settings.py), so the form-defaults card
keeps what another tab saved after it opened, and removing the default
assignee from the Assignees clears the default.

The page tests run the app on a throwaway Postgres database as user 1, its
settings folder a temporary one, as tests/test_time_settings.py's do.
"""

import asyncio
import logging
import os
import re
import shutil
import time
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml

from src.config import (DEFAULT_TAG_COLOR, ConfigDevOpsTags, ConfigLoader, DevOpsTagConfig,
                        tag_color)

REPO_CONFIG = Path(__file__).resolve().parents[1] / "config"
TAGS_TEMPLATE = yaml.safe_load((REPO_CONFIG / "devops_tags.yml.template").read_text("utf-8"))


# ── fix 1: a tag's colour, as it loads ──────────────────────────────────────


@pytest.mark.parametrize("value", [None, "", "   ", 42, ["#fff"], {"hex": "#fff"}])
def test_a_tag_colour_that_is_empty_or_not_text_is_the_default(value):
    assert tag_color(value) == DEFAULT_TAG_COLOR
    assert DevOpsTagConfig(name="Bug", color=value).color == DEFAULT_TAG_COLOR


def test_a_tags_own_colour_is_kept():
    assert tag_color(" #123456 ") == "#123456"
    assert DevOpsTagConfig(name="Bug", color="#123456").color == "#123456"
    assert DevOpsTagConfig(name="Bug").color == DEFAULT_TAG_COLOR  # none in the file


@pytest.fixture
def config(tmp_path, monkeypatch):
    """A copy of config/ as user 1's settings folder, data/ beside it, and the
    working directory its parent (the loaders' default folder is ./config)."""
    folder = tmp_path / "app" / "config"
    shutil.copytree(REPO_CONFIG, folder)
    monkeypatch.setenv("DB_NAME", str(tmp_path / "data" / "worktimer.db"))
    monkeypatch.delenv("WORKTIMER_SETTINGS_DIR", raising=False)
    monkeypatch.chdir(folder.parent)
    return folder


BROKEN_TAGS = (  # as Settings saved a tag with an emptied colour before 6.9.0
    "devops_tags:\n"
    "- name: Bug\n  icon: bug_report\n  color: '#b71c1c'\n"
    "- name: Ops\n  icon: build\n"
    "- name: Blank\n  color: ''\n"
    "- name: Unset\n  color:\n"
)


def test_a_file_broken_by_an_emptied_colour_loads_with_the_colour_defaulted(config):
    (config / "devops_tags.yml").write_text(BROKEN_TAGS, "utf-8")

    loader = ConfigLoader(str(config))
    loader.load_all()  # raised a ValidationError before
    tags = loader.get("devops_tags").devops_tags

    assert [(t.name, t.color) for t in tags] == [
        ("Bug", "#b71c1c"), ("Ops", DEFAULT_TAG_COLOR), ("Blank", DEFAULT_TAG_COLOR),
        ("Unset", DEFAULT_TAG_COLOR)]
    loader.reload_config("devops_tags.yml")  # Settings' reload after a save
    assert loader.get("devops_tags").devops_tags[1].color == DEFAULT_TAG_COLOR
    assert ConfigDevOpsTags(**yaml.safe_load(BROKEN_TAGS)).devops_tags[3].color == (
        DEFAULT_TAG_COLOR)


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
    temporary one: (settings, db). Listed before `user`, so it runs before
    NiceGUI's fixtures reset storage."""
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
        return False  # no tracker engine starts: a test hands one over

    monkeypatch.setattr(core_app.AppCore, "_check_internet", offline)
    pools = Pools(PgConfig(url), max_size=1)
    (tmp_path / "seed").mkdir()  # its token key, for a tracker's token
    db = PgDatabase(pools, logging.getLogger("settings_fixes.seed"),
                    secrets_dir=str(tmp_path / "seed"))
    yield SimpleNamespace(settings=settings, db=db)
    pools.close()
    for key in [k for k in wt_globals._shared_databases if isinstance(k, tuple) and k[0] == url]:
        wt_globals._shared_databases.pop(key)
    if url in wt_globals._shared_pools:
        wt_globals._shared_pools.pop(url).close()


@pytest.fixture
def notified(monkeypatch):
    """Every notification's (message, type), in order: NiceGUI's simulated
    notify keeps only the message."""
    from nicegui.testing.user_notify import UserNotify

    seen: list = []

    def notify(self, message, **kwargs):
        self.messages.append(message)
        seen.append((message, kwargs.get("type")))

    monkeypatch.setattr(UserNotify, "__call__", notify)
    return seen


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


def _of(user, kind) -> list:
    return [e for e in user.client.elements.values() if isinstance(e, kind)]


def _card(user, title: str):
    """The card headed `title`."""
    from nicegui import ui

    label = next(e for e in _of(user, ui.label) if e.text == title)
    return next(a for a in label.ancestors() if isinstance(a, ui.card))


def _button(container, text: str):
    from nicegui import ui

    return next(e for e in container.descendants() if isinstance(e, ui.button) and e.text == text)


def _click(user, element):
    from nicegui.testing.user_interaction import UserInteraction

    UserInteraction(user, {element}, None).click()


def _emit(user, element, event: str, args):
    """`event` from the browser, with `args`, as the tags table's buttons send it."""
    from nicegui import events

    with user.client:
        for listener in list(element._event_listeners.values()):
            if listener.type == event:
                events.handle_event(listener.handler, events.GenericEventArguments(
                    sender=element, client=user.client, args=args))


def _drop_expected_errors(caplog, *messages):
    """NiceGUI's user fixture fails a test that leaves ERROR records: these
    are expected (they reach caplog whenever the app's logger propagates)."""
    caplog.records[:] = [r for r in caplog.records if not (
        r.levelno >= logging.ERROR and any(m in r.getMessage() for m in messages))]


class _TagDialog:
    """Settings → Tags: its table and the Add / Edit tag dialog."""

    def __init__(self, user):
        from nicegui import ui

        self.user = user
        colour = next(e for e in _of(user, ui.color_input) if e.props.get("label") == "Colour")
        self.dialog = next(a for a in colour.ancestors() if isinstance(a, ui.dialog))
        self.colour = colour
        self.name = next(e for e in self.dialog.descendants()
                         if isinstance(e, ui.input) and e.props.get("label") == "Name")
        self.card = _card(user, "Work-item tags")

    def add(self):
        _click(self.user, _button(self.card, "Add tag"))

    def table(self):
        """The tags table (beside the card, not in it)."""
        from nicegui import ui

        [table] = [e for e in _of(self.user, ui.table)
                   if [c["name"] for c in e.columns] == ["name", "icon", "color", "actions"]]
        return table

    def edit(self, row: dict):
        _emit(self.user, self.table(), "edit", row)

    def fill(self, **values):
        with self.user.client:
            for field, value in values.items():
                getattr(self, field).value = value

    def save(self):
        _click(self.user, _button(self.dialog, "Save"))

    def title(self) -> str:
        from nicegui import ui

        return next(e.text for e in self.dialog.descendants() if isinstance(e, ui.label))

    def rows(self) -> list:
        return [r["name"] for r in self.table().rows]


def _tags_file(app_on_pg) -> list:
    return yaml.safe_load((app_on_pg.settings / "devops_tags.yml").read_text("utf-8"))[
        "devops_tags"]


@on_a_page
async def test_a_new_tag_saved_with_an_emptied_colour_gets_the_default(app_on_pg, user):
    core = await _open(user, "/settings?tab=tags")
    tags = _TagDialog(user)

    tags.add()
    tags.fill(name="Ops", colour="")
    tags.save()
    await user.should_see("Saved 'Ops'")

    assert _tags_file(app_on_pg)[-1] == {"name": "Ops", "icon": "bug_report",
                                         "color": DEFAULT_TAG_COLOR}
    assert core.devops_tags_config.devops_tags[-1].color == DEFAULT_TAG_COLOR
    fresh = ConfigLoader(user_key=1)
    fresh.load_all()  # the user's next config load works
    assert fresh.get("devops_tags").devops_tags[-1].name == "Ops"


@on_a_page
async def test_an_edited_tag_saved_with_an_emptied_colour_keeps_its_own(app_on_pg, user):
    await _open(user, "/settings?tab=tags")
    tags = _TagDialog(user)
    feature = next(t for t in TAGS_TEMPLATE["devops_tags"] if t["name"] == "Feature")
    assert feature["color"] != DEFAULT_TAG_COLOR

    tags.edit(dict(feature))
    tags.fill(colour="")
    tags.save()
    await user.should_see("Saved 'Feature'")

    assert _tags_file(app_on_pg) == TAGS_TEMPLATE["devops_tags"]  # nothing changed


@on_a_page
async def test_a_broken_tags_file_loads_and_its_tag_saves_with_the_default(app_on_pg, user):
    (app_on_pg.settings / "devops_tags.yml").write_text(BROKEN_TAGS, "utf-8")

    core = await _open(user, "/settings?tab=tags")  # the config load failed before
    assert [t.color for t in core.devops_tags_config.devops_tags] == [
        "#b71c1c", DEFAULT_TAG_COLOR, DEFAULT_TAG_COLOR, DEFAULT_TAG_COLOR]
    tags = _TagDialog(user)

    tags.edit({"name": "Ops", "icon": "build", "color": DEFAULT_TAG_COLOR})  # as the table shows it
    assert tags.colour.value == DEFAULT_TAG_COLOR
    tags.fill(colour="")
    tags.save()
    await user.should_see("Saved 'Ops'")

    assert _tags_file(app_on_pg)[1] == {"name": "Ops", "icon": "build", "color": DEFAULT_TAG_COLOR}


# ── fix 2: a tag's name ─────────────────────────────────────────────────────


@on_a_page
async def test_editing_a_tags_name_renames_that_tag(app_on_pg, user):
    await _open(user, "/settings?tab=tags")
    tags = _TagDialog(user)
    feature = next(t for t in TAGS_TEMPLATE["devops_tags"] if t["name"] == "Feature")

    tags.edit(dict(feature))
    tags.fill(name="Enhancement")
    assert tags.title() == "Edit tag — Feature"  # the original name, while editing
    tags.save()
    await user.should_see("Saved 'Enhancement'")

    saved = _tags_file(app_on_pg)
    assert [t["name"] for t in saved] == ["Bug", "Enhancement", "Estimate", "Change Request",
                                          "New"]  # no second tag, and in its place
    assert saved[1] == {"name": "Enhancement", "icon": "star", "color": feature["color"]}
    assert tags.rows() == [t["name"] for t in saved]


@on_a_page
async def test_a_rename_onto_another_tags_name_is_refused(app_on_pg, user, notified):
    await _open(user, "/settings?tab=tags")
    tags = _TagDialog(user)
    feature = next(t for t in TAGS_TEMPLATE["devops_tags"] if t["name"] == "Feature")

    tags.edit(dict(feature))
    tags.fill(name="Bug", colour="#000000")
    tags.save()

    await user.should_see("A tag named 'Bug' already exists.")
    assert ("A tag named 'Bug' already exists.", "warning") in notified
    assert _tags_file(app_on_pg) == TAGS_TEMPLATE["devops_tags"]  # nothing saved


@on_a_page
async def test_add_tag_after_an_edit_adds_one_and_leaves_the_edited_tag(app_on_pg, user):
    await _open(user, "/settings?tab=tags")
    tags = _TagDialog(user)
    feature = next(t for t in TAGS_TEMPLATE["devops_tags"] if t["name"] == "Feature")

    tags.edit(dict(feature))  # opened, then closed without saving
    with user.client:
        tags.dialog.close()
    tags.add()
    tags.fill(name="Zed", colour="#123456")
    tags.save()
    await user.should_see("Saved 'Zed'")

    saved = _tags_file(app_on_pg)
    assert saved[:-1] == TAGS_TEMPLATE["devops_tags"]  # Feature untouched
    assert saved[-1] == {"name": "Zed", "icon": "bug_report", "color": "#123456"}


# ── fix 6: the Trackers tab ─────────────────────────────────────────────────


def _link_a_tracker(db):
    """Acme on a tracker with a token: a connection the engine connects to."""
    db.insert_tracker("Ops DevOps", "devops", org_url="ops", pat_token="pat")
    db.insert_customer("Acme", "2026-01-01", 1000, tracker_project="PLAT",
                       tracker_name="Ops DevOps")


@pytest.fixture
def server_in_tokyo():
    """The server's own clock (what a naive stamp's .astimezone() reads) in
    Tokyo, UTC+9, and back afterwards, so a user elsewhere sees whether the
    card shows their clock or the server's."""
    if not hasattr(time, "tzset"):
        pytest.skip("sets the server's zone with time.tzset (Unix only)")
    before = os.environ.get("TZ")
    os.environ["TZ"] = "Asia/Tokyo"
    time.tzset()
    try:
        assert datetime(2026, 12, 23, 9, 30).astimezone().utcoffset().total_seconds() == 9 * 3600
        yield
    finally:
        if before is None:
            os.environ.pop("TZ", None)
        else:
            os.environ["TZ"] = before
        time.tzset()


def _ready_engine(core):
    """A ready engine over Acme's cached items, its syncs recorded instead of
    reaching a tracker. Its stamps are naive, on the server's clock, as the
    engine keeps them: with the server in Tokyo, 09:30 there is 19:30 the day
    before in New York."""
    from _smoke import projects_engine

    engine = projects_engine(core, {"Acme": ["PLAT"]}, [("Acme", 101, "PLAT", "Login flow")])
    engine.last_incremental_sync = datetime(2026, 12, 23, 9, 30)
    engine.syncs = []

    async def refresh_tracker_data(incremental=False):
        engine.syncs.append("incremental" if incremental else "full")
        if incremental:
            engine.last_incremental_sync = datetime(2026, 12, 23, 10, 15)
        else:
            engine.last_full_sync = datetime(2026, 12, 23, 10, 20)

    engine.refresh_tracker_data = refresh_tracker_data
    return engine


@on_a_page
async def test_the_tracker_list_says_when_the_database_read_failed(
        app_on_pg, user, monkeypatch, caplog):
    from src.pg_database import PgDatabase

    _link_a_tracker(app_on_pg.db)

    def down(self):
        raise RuntimeError("the database is down")

    monkeypatch.setattr(PgDatabase, "get_tracker_types", down)

    await _open(user, "/settings")

    await user.should_see("Could not read your trackers: the database is down")
    await user.should_not_see("No trackers configured yet.")
    _drop_expected_errors(caplog, "Reading the trackers failed: the database is down")


@on_a_page
async def test_the_tracker_list_without_trackers_says_so(app_on_pg, user):
    await _open(user, "/settings")

    await user.should_see("No trackers configured yet.")
    await user.should_not_see("Could not read your trackers")


@on_a_page
async def test_the_sync_card_without_a_tracker_says_none_is_configured(app_on_pg, user):
    await _open(user, "/settings")

    await user.should_see("No tracker configured — add a customer with a PAT token")
    await user.should_not_see("Connecting to your trackers…")
    await user.should_not_see("Incremental")


@on_a_page
async def test_the_sync_card_follows_the_engine_once_it_is_ready(
        app_on_pg, server_in_tokyo, user, monkeypatch):
    from src.core import app as core_app
    from src.pages import settings

    monkeypatch.setattr(settings, "SYNC_CARD_POLL_SECONDS", 0.05)
    _link_a_tracker(app_on_pg.db)
    app_on_pg.db.set_user_timezone("America/New_York")  # UTC-5 in December

    core = await _open(user, "/settings")
    await user.should_see("Connecting to your trackers…")
    await user.should_not_see("Incremental")
    await user.should_not_see("No tracker configured")

    # Ready, started by another tab or the API: the card follows, no reload,
    # with the last sync on the user's clock and "Never" for no full sync.
    monkeypatch.setitem(core_app._tracker_engines, core.user_key, _ready_engine(core))
    await user.should_see("Full Sync", retries=50)
    await user.should_see("incr: 2026-12-22 19:30:00  ·  full: Never")
    await user.should_not_see("2026-12-23 09:30:00")  # the server's clock
    await user.should_not_see("Connecting to your trackers…")

    # Dropped by a restart (a tracker edited in the new app): connecting again.
    core_app._tracker_engines.pop(core.user_key)
    await user.should_see("Connecting to your trackers…", retries=50)
    await user.should_not_see("Full Sync")


@on_a_page
async def test_the_sync_cards_buttons_sync_the_ready_engine(
        app_on_pg, server_in_tokyo, user, monkeypatch):
    from src.core import app as core_app
    from src.pages import settings

    monkeypatch.setattr(settings, "SYNC_CARD_POLL_SECONDS", 0.05)
    _link_a_tracker(app_on_pg.db)
    app_on_pg.db.set_user_timezone("America/New_York")  # UTC-5 in December
    core = await _open(user, "/settings")
    engine = _ready_engine(core)
    monkeypatch.setitem(core_app._tracker_engines, core.user_key, engine)
    await user.should_see("Full Sync", retries=50)
    card = _card(user, "Synchronisation")

    # The stamps each sync sets (10:15 and 10:20 in Tokyo), on the user's clock.
    _click(user, _button(card, "Incremental"))
    await user.should_see("Tracker refresh completed successfully!", retries=50)
    await user.should_see("incr: 2026-12-22 20:15:00  ·  full: Never")

    _click(user, _button(card, "Full Sync"))
    await user.should_see("Full tracker refresh completed successfully!", retries=50)
    await user.should_see("incr: 2026-12-22 20:15:00  ·  full: 2026-12-22 20:20:00")
    await user.should_not_see("2026-12-23 10:20:00")  # the server's clock
    assert engine.syncs == ["incremental", "full"]


@on_a_page
async def test_the_sync_service_tells_not_connected_yet_from_no_tracker(
        app_on_pg, user, notified, monkeypatch):
    from src.core import app as core_app
    from src.services.services import (CONNECTING, NO_TRACKER, NONE, NOT_CONNECTED_YET, READY,
                                       TrackerSyncService)

    core = await _open(user, "/settings")
    notified.clear()  # what the page said as it opened
    service = TrackerSyncService(core)
    # The tab's own engine, still connecting, is never synced.
    core.tracker_engine = connecting = _ready_engine(core)

    assert await service.state() == NONE
    with user.client:
        await service.refresh_incremental()
        await service.refresh_full()
    assert notified == [(NO_TRACKER, "warning"), (NO_TRACKER, "warning")]

    _link_a_tracker(app_on_pg.db)
    notified.clear()
    assert await service.state() == CONNECTING
    with user.client:
        await service.refresh_incremental()
        await service.refresh_full()
    assert notified == [(NOT_CONNECTED_YET, "warning"), (NOT_CONNECTED_YET, "warning")]
    assert connecting.syncs == []

    ready = _ready_engine(core)
    monkeypatch.setitem(core_app._tracker_engines, core.user_key, ready)
    notified.clear()
    assert await service.state() == READY
    with user.client:
        await service.refresh_incremental()
    assert ready.syncs == ["incremental"]
    assert notified[-1] == ("Tracker refresh completed successfully!", "positive")


@on_a_page
async def test_the_sync_service_says_when_the_database_read_failed(
        app_on_pg, user, notified, monkeypatch, caplog):
    from src.pg_database import PgDatabase
    from src.services.services import TrackerSyncService

    core = await _open(user, "/settings")
    notified.clear()  # what the page said as it opened

    def down(self):
        raise RuntimeError("the database is down")

    monkeypatch.setattr(PgDatabase, "get_tracker_connections", down)
    with user.client:
        await TrackerSyncService(core).refresh_incremental()

    assert notified == [("Could not read your trackers: the database is down", "negative")]
    _drop_expected_errors(caplog, "Could not read the trackers: the database is down")


# ── fix 8: the description templates ────────────────────────────────────────


def _templates_card(user):
    from nicegui import ui

    card = _card(user, "Description templates")
    [level] = [e for e in card.descendants()
               if isinstance(e, ui.select) and e.props.get("label") == "Level"]
    [editor] = [e for e in card.descendants() if isinstance(e, ui.codemirror)]
    return SimpleNamespace(level=level, editor=editor, save=_button(card, "Save"))


def _shipped_templates() -> dict:
    ui_yaml = yaml.safe_load((REPO_CONFIG / "config_ui.yml").read_text("utf-8"))
    fields = ui_yaml["board_devops_forms"]["add"]["fields"]
    return next(f for f in fields if f.get("name") == "description_editor")["templates"]


@on_a_page
async def test_the_description_templates_save_only_the_level_shown(app_on_pg, user):
    shipped = _shipped_templates()
    path = app_on_pg.settings / "description_templates.yml"
    core = await _open(user, "/settings")
    card = _templates_card(user)

    with user.client:
        card.level.value = "Epic"  # visited only
        assert card.editor.value == shipped["Epic"]
        card.level.value = "Feature"
        card.editor.value = "FEATURE, EDITED"  # edited, then left unsaved
        card.level.value = "User Story"
        card.editor.value = "STORY TEMPLATE"
    _click(user, card.save)
    await user.should_see("User Story template saved")

    assert yaml.safe_load(path.read_text("utf-8")) == {"templates": {
        "User Story": "STORY TEMPLATE"}}
    fields = core.config_loader.get_raw_dict("ui")["board_devops_forms"]["add"]["fields"]
    live = next(f for f in fields if f.get("name") == "description_editor")["templates"]
    assert live["User Story"] == "STORY TEMPLATE"
    assert (live["Epic"], live["Feature"]) == (shipped["Epic"], shipped["Feature"])  # shipped

    with user.client:  # the unsaved edit is still a draft, and saves on its own
        card.level.value = "Feature"
        assert card.editor.value == "FEATURE, EDITED"
    _click(user, card.save)
    await user.should_see("Feature template saved")
    assert yaml.safe_load(path.read_text("utf-8")) == {"templates": {
        "User Story": "STORY TEMPLATE", "Feature": "FEATURE, EDITED"}}


@on_a_page
async def test_saving_a_template_keeps_the_levels_already_in_the_file(app_on_pg, user):
    path = app_on_pg.settings / "description_templates.yml"
    path.write_text("templates:\n  Epic: MY EPIC\n  Story: MY STORY\n", "utf-8")
    await _open(user, "/settings")
    card = _templates_card(user)

    with user.client:
        card.level.value = "Story"
        card.level.value = "Feature"
        card.editor.value = "MY FEATURE"
    _click(user, card.save)
    await user.should_see("Feature template saved")

    assert yaml.safe_load(path.read_text("utf-8")) == {"templates": {
        "Epic": "MY EPIC", "Story": "MY STORY", "Feature": "MY FEATURE"}}


# ── build 8 D2: read fresh, change one ──────────────────────────────────────


@on_a_page
async def test_the_form_defaults_card_keeps_what_another_tab_saved_after_it_opened(
        app_on_pg, user):
    from nicegui import ui

    from src import work_item_settings

    _link_a_tracker(app_on_pg.db)
    core = await _open(user, "/settings")
    card = _card(user, "Work-item form defaults")
    [priority] = [e for e in card.descendants()
                  if isinstance(e, ui.select) and e.props.get("label") == "Priority"]
    # Another tab, or the API, saves after this card loaded the file.
    work_item_settings.save_form_defaults(core.config_loader, "Other", "*", {"priority": 4})
    work_item_settings.save_form_defaults(core.config_loader, "Ops DevOps", "Epic",
                                          {"state": "New"})

    with user.client:
        priority.value = 2
    _click(user, _button(card, "Save"))
    await user.should_see("Defaults saved for 'Ops DevOps' (all types)")

    assert yaml.safe_load((app_on_pg.settings / "tracker_defaults.yml").read_text("utf-8")) == {
        "trackers": {"Other": {"*": {"priority": 4}},
                     "Ops DevOps": {"Epic": {"state": "New"}, "*": {"priority": 2}}}}


@on_a_page
async def test_removing_the_default_assignee_clears_the_default(app_on_pg, user):
    from nicegui import ui

    await _open(user, "/settings")
    # The template's Example Customer A, its default alice.
    chip = next(e for e in _of(user, ui.label)
                if e.text == "alice@company.com").parent_slot.parent
    [default] = [e for e in _of(user, ui.select) if e.props.get("label") == "Default Assignee"]
    assert default.value == "alice@company.com"

    _click(user, next(e for e in chip.descendants() if isinstance(e, ui.button)))

    await _until(lambda: not [e for e in _of(user, ui.label) if e.text == "alice@company.com"],
                 "alice's chip to go")
    stored = yaml.safe_load((app_on_pg.settings / "devops_contacts.yml").read_text("utf-8"))
    entry = stored["customers"]["Example Customer A"]
    assert entry["assignees"] == ["bob@company.com", "charlie@company.com"]
    assert entry["default_assignee"] is None
    [default] = [e for e in _of(user, ui.select) if e.props.get("label") == "Default Assignee"]
    assert default.value is None and default.options == entry["assignees"]


# ── fix 10: Theme's Chip background ─────────────────────────────────────────


@on_a_page
async def test_theme_has_no_chip_background_and_no_element_reads_bg_none(app_on_pg, user):
    from nicegui import ui

    await _open(user, "/settings?tab=theme")

    pickers = [e.props.get("label") for e in _of(user, ui.color_input)]
    assert "Chip background" not in pickers
    assert {"Divider", "Border"} <= set(pickers)  # the other tokens stay
    assert not [e for e in user.client.elements.values() if "bg-None" in e.classes]
    # The contacts' chips (the template's Example Customer A) have a background.
    chip = next(e for e in _of(user, ui.label) if e.text == "John Doe").parent_slot.parent
    assert "bg-slate-600" in chip.classes


@on_a_page
async def test_saving_the_theme_writes_no_chip_background(app_on_pg, user):
    await _open(user, "/settings?tab=theme")
    path = app_on_pg.settings / "config_theme.yml"
    path.write_text(path.read_text("utf-8").replace('chip_bg: "slate-600"', ""), "utf-8")
    assert "chip_bg" not in yaml.safe_load(path.read_text("utf-8"))["colors"]

    _click(user, _button(_card(user, "Theme colours"), "Save Theme"))
    await user.should_see("Theme saved")

    colors = yaml.safe_load(path.read_text("utf-8"))["colors"]
    assert "chip_bg" not in colors
    assert colors["divider"] == "slate-600" and colors["border"] == "amber-500/30"
