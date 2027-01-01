"""The settings API (spec next-ui-build-8 D10, ticket 15): the routes behind
the new Settings' Work items section (Form defaults, Description templates,
Contacts and assignees with Fetch members) and its Tags section, each change
one call to src/work_item_settings.py (read fresh, change one), so two tabs
saving different entries both keep theirs and NiceGUI reads what they saved.
A tag's name holding ";" is refused there (so NiceGUI's tag dialog refuses
it too) and by the API.

With the Demo tracker (WORKTIMER_DEMO=1), as the seed sets it up: user 1's
Demo Webshop on both its projects (Webshop on Agile, main; Data Platform on
a Basic process) and Demo Helpdesk on the Jira-like Demo, both on the Demo
board; a Jira tracker no customer uses; Acme on no tracker. User 1's
settings hold a contacts list (with a `default` block nothing here reads or
drops) and form defaults for both trackers. The app as main.py puts it
together, on a throwaway database of the dev Postgres, inside one TestClient
session so the engine the API starts keeps connecting in the background
between requests.
"""

import asyncio
import contextlib
import logging
import threading
import time

import psycopg
import pytest
import yaml
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, CONFIG, token, verifier
from src import api, auth, work_item_add, work_item_settings
from src import globals as wt_globals
from src.api import api_router, routes_tracker, routes_work_item_settings
from src.auth import ACCESS_HEADER, AuthConfig
from src.config import ConfigLoader
from src.core import app as core_app
from src.core import get_config_loader
from src.tracker_defaults import load_tracker_defaults
from src.trackers.demo import (DATA_PLATFORM, HELPDESK, PEOPLE, STATUSES, WEBSHOP,
                               DemoJiraProvider, DemoProvider)
from src.trackers.jira import JiraProvider

SYNC_SECONDS = 15
DEMO_ORG = "https://demo.invalid"
TRACKER, JIRA = "Demo board", "Jira board"
HELP_TRACKER = "Helpdesk board"
SHOP, HELP = "Demo Webshop", "Demo Helpdesk"
FORM_DEFAULTS = "/api/settings/work-items/form-defaults"
TEMPLATES = "/api/settings/work-items/templates"
CONTACTS = "/api/settings/work-items/contacts"
PEOPLE_URL = f"{CONTACTS}/people"
DEFAULT_ASSIGNEE = f"{CONTACTS}/default-assignee"
MEMBERS = f"{CONTACTS}/members"
TAGS = "/api/settings/tags"

AGILE_STATES = ["New", "Active", "Resolved", "Closed", "Removed"]
AGILE_COLUMNS = ["New", "Active", "Resolved", "Closed"]
TASK_STATES = ["New", "Active", "Closed", "Removed"]
BASIC = ["To Do", "Doing", "Done"]
SHIPPED_TAGS = [{"name": "Bug", "icon": "bug_report", "color": "#b71c1c"},
                {"name": "Feature", "icon": "star", "color": "#ffb300"},
                {"name": "Estimate", "icon": "assignment", "color": "#e57399"},
                {"name": "Change Request", "icon": "edit", "color": "#1976d2"},
                {"name": "New", "icon": "new_releases", "color": "#388e3c"}]

CONTACTS_FILE = """\
customers:
  "Demo Webshop":
    contacts: ["Kim Contact"]
    assignees: ["Robin Demo", "Sam Demo"]
    default_assignee: "Sam Demo"
default:
  contacts: ["Default Contact"]
  assignees: ["Anyone Demo"]
"""

FORM_DEFAULTS_FILE = """\
trackers:
  "Demo board":
    "*":
      priority: 3
      source: Email
    "User Story":
      state: Active
      board_column: Resolved
      contact_person: Kim Contact
      branch_template: "feat/{{id}}-{{title}}"
  "Jira board":
    Story:
      state: To Do
      board_column: Doing
      branch_template: "x/{{id}}"
      priority: 9
"""

UNREADABLE = ("Your {file} could not be read, so nothing was saved: fix or remove it, then "
              "save again")


def _quiet(name="test.api_work_item_settings") -> logging.Logger:
    log = logging.getLogger(name)
    log.handlers, log.propagate = [logging.NullHandler()], False
    return log


# ── The app, its database and the Demo tracker ──────────────────────────────


class _App(FastAPI):
    """The app as NiceGUI gives it: FastAPI plus on_startup (the heartbeat's)."""

    def on_startup(self, handler):
        self.startup = handler


async def _settle(task: asyncio.Task):
    """A background task ended: waited for briefly, else cancelled."""
    with contextlib.suppress(BaseException):
        await asyncio.wait_for(task, timeout=SYNC_SECONDS)


@pytest.fixture
def client(monkeypatch):
    """The app with the switch and the Demo tracker on; no tracker engine,
    start lock, pause, background start or sync left from another test."""
    monkeypatch.setenv(api.SWITCH, "1")
    monkeypatch.setenv("WORKTIMER_DEMO", "1")
    monkeypatch.setattr(routes_tracker, "SYNCS", routes_tracker.UserSyncs())
    monkeypatch.setattr(core_app, "_tracker_engines", {})
    monkeypatch.setattr(core_app, "_tracker_init_locks", {})
    monkeypatch.setattr(core_app, "_tracker_resets", {})
    monkeypatch.setattr(core_app, "_tracker_not_connected", {})
    monkeypatch.setattr(core_app, "_tracker_background_starts", {})
    monkeypatch.setattr(core_app, "_app_cores", {})
    app = _App()
    main.install_routes(app)
    with TestClient(app) as test_client:
        yield test_client
        tasks = [*core_app._tracker_background_starts.values(),
                 *routes_tracker.SYNCS.tasks.values()]
        for task in tasks:
            test_client.portal.call(_settle, task)
        for engine in list(core_app._tracker_engines.values()):
            test_client.portal.call(engine.stop_scheduled_updates)


@pytest.fixture
def app_db(pg_schema_db, pg_logins, tmp_path, monkeypatch):
    """A fresh database as the app's DATABASE_URL, single-user; the data
    folder and user 1's settings in tmp_path, with their contacts list and
    form defaults (no tags file: the loader makes it from the template).
    Yields the admin conninfo."""
    from psycopg.conninfo import make_conninfo

    url = make_conninfo(pg_schema_db, user="worktimer_app", password=pg_logins["worktimer_app"])
    monkeypatch.setenv("DATABASE_URL", url)
    monkeypatch.delenv("DATABASE_URL_READONLY", raising=False)
    monkeypatch.setenv("DB_NAME", str(tmp_path / "data" / "worktimer.db"))
    monkeypatch.setenv("WORKTIMER_SETTINGS_DIR", str(tmp_path / "settings"))
    monkeypatch.setattr(core_app, "_config_loaders", {})
    monkeypatch.setattr(auth, "_config", AuthConfig())
    monkeypatch.setattr(auth, "_verifier", None)
    (tmp_path / "data").mkdir()  # the token key goes there
    settings = tmp_path / "settings"
    settings.mkdir()
    (settings / work_item_settings.CONTACTS_FILE).write_text(CONTACTS_FILE, encoding="utf-8")
    (settings / work_item_settings.FORM_DEFAULTS_FILE).write_text(FORM_DEFAULTS_FILE,
                                                                   encoding="utf-8")
    yield pg_schema_db
    for key in [k for k in wt_globals._shared_databases if k[0] == url]:
        wt_globals._shared_databases.pop(key)
    if url in wt_globals._shared_pools:
        wt_globals._shared_pools.pop(url).close()


def _data_layer(user_key: int, tmp_path):
    """The user's shared data layer, the one the API and their tabs use."""
    return wt_globals.QueryEngine(str(tmp_path / "data" / "worktimer.db"),
                                  _quiet("worktimer.tests"), user_key=user_key).db


@pytest.fixture
def db(app_db, tmp_path):
    """User 1 as the seed makes them: Demo Webshop on both Demo projects and
    Demo Helpdesk on the Jira-like one, both on the Demo board; a Jira
    tracker no customer uses; Acme on no tracker."""
    layer = _data_layer(1, tmp_path)
    layer.insert_tracker(TRACKER, "demo", org_url=DEMO_ORG, pat_token="no token needed")
    layer.insert_tracker(JIRA, "jira", org_url="https://jira.invalid", pat_token="unused")
    layer.insert_customer(SHOP, "2025-01-01", 1100, tracker_name=TRACKER,
                          tracker_project=WEBSHOP, color="#a3e635")
    layer.update_customer(SHOP, SHOP, extra_tracker_projects=[DATA_PLATFORM])
    layer.insert_customer(HELP, "2025-01-01", 1000, tracker_name=TRACKER,
                          tracker_project=HELPDESK, color="#a78bfa")
    layer.insert_customer("Acme", "2025-01-01", 1000, color="#38bdf8")
    return layer


@pytest.fixture
def helpdesk_down(db, monkeypatch):
    """The Helpdesk's tracker does not connect."""
    def down(self):
        raise ConnectionError("The Helpdesk does not answer")

    monkeypatch.setattr(DemoJiraProvider, "connect", down)
    return db


@pytest.fixture
def slow_connect(monkeypatch):
    """The Demo tracker connects only once `.set()`."""
    release = threading.Event()
    connect = DemoProvider.connect

    def waiting(self):
        release.wait(SYNC_SECONDS)
        connect(self)

    monkeypatch.setattr(DemoProvider, "connect", waiting)
    yield release
    release.set()


@pytest.fixture
def hosted(monkeypatch):
    """Sign-in through Cloudflare Access, its keys local."""
    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())


def _until(condition, seconds=SYNC_SECONDS):
    deadline = time.monotonic() + seconds
    while not condition():
        assert time.monotonic() < deadline, "timed out waiting"
        time.sleep(0.05)


def _settled(client, headers=None) -> bool:
    status = client.get("/api/tracker/sync", headers=headers).json()
    return status["state"] != "connecting" and not status["running"]


def _ready(client, headers=None):
    """The user's tracker engine, once their trackers are connected and
    nothing syncs any more."""
    _until(lambda: _settled(client, headers))
    assert client.get("/api/tracker/sync", headers=headers).json()["state"] == "ready"
    return core_app.get_tracker_engine(1)


def _ids(layer) -> dict:
    return {c.customer_name: c.customer_id for c in layer.get_customer_list()}


def _ok(response, status_code=200):
    assert response.status_code == status_code, response.text
    return response.json()


def _user_key(app_db, sub: str) -> int:
    with psycopg.connect(app_db) as admin:
        [(key,)] = admin.execute("select key_user from users where bk_user = %s",
                                 (sub,)).fetchall()
    return key


def _file(name: str) -> dict:
    """User 1's settings file `name` as it is on disk."""
    return yaml.safe_load(get_config_loader(1).user_path(name).read_text(encoding="utf-8"))


def _shipped(level: str) -> str:
    return work_item_settings.shipped_templates(get_config_loader(1)).get(level, "")


def _defaults(**values) -> dict:
    return {"state": None, "priority": None, "column": None, "source": None,
            "contact_person": None, "branch_template": None, **values}


def _types(tracker: dict) -> dict:
    return {t["type"]: t for t in tracker["types"]}


# ── Form defaults ───────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_the_form_defaults_card_offers_each_tracker_with_its_types(client, db):
    engine = _ready(client)

    answer = _ok(client.get(FORM_DEFAULTS))
    assert answer["state"] == "ready"
    assert answer["sources"] == ["Teams", "Email", "Call", "In person", "Other"]
    demo, jira = answer["trackers"]  # by name
    # Its status is not its board column: the Demo Webshop has a column of its own.
    assert {k: v for k, v in demo.items() if k != "types"} == {
        "tracker": TRACKER, "kind": "demo", "board_column": True, "branches": True,
        "status_is_column": False}
    # All types, then its connected customers' projects' types, each root → leaf, each once,
    # as NiceGUI's card lists them.
    listed = [t["type"] for t in demo["types"]]
    assert listed == ["*", *work_item_settings.engine_types(engine, [SHOP, HELP])]
    assert set(listed[1:]) == {"Epic", "Feature", "User Story", "Task", "Issue", "Story",
                               "Sub-task"}
    assert [t for t in listed if t in ("Epic", "Feature", "User Story", "Task")] == [
        "Epic", "Feature", "User Story", "Task"]
    assert [t["label"] for t in demo["types"]] == ["All types", *listed[1:]]
    types = _types(demo)
    # Each type's choices are the add form's, from the first customer and project with it.
    assert (types["User Story"]["states"], types["User Story"]["columns"]) == (
        AGILE_STATES, AGILE_COLUMNS)
    assert (types["Task"]["states"], types["Task"]["columns"]) == (TASK_STATES, [])
    assert (types["Issue"]["states"], types["Issue"]["columns"]) == (BASIC, BASIC)
    assert (types["Story"]["states"], types["Story"]["columns"]) == (list(STATUSES), [])
    every = types["*"]  # every type's, each once
    assert sorted(every["states"]) == sorted(set(AGILE_STATES + TASK_STATES + BASIC
                                                 + list(STATUSES)))
    assert sorted(every["columns"]) == sorted(set(AGILE_COLUMNS + BASIC))
    # As stored, each entry its own.
    assert every["defaults"] == _defaults(priority=3, source="Email")
    assert types["User Story"]["defaults"] == _defaults(
        state="Active", column="Resolved", contact_person="Kim Contact",
        branch_template="feat/{{id}}-{{title}}")
    assert types["Epic"]["defaults"] == _defaults()

    # No customer of it connected: its tracker type's own levels, nothing to offer.
    assert {k: v for k, v in jira.items() if k != "types"} == {
        "tracker": JIRA, "kind": "jira", "board_column": False, "branches": False,
        "status_is_column": True}
    assert [t["type"] for t in jira["types"]] == ["*", *JiraProvider.type_hierarchy()]
    assert all(t["states"] == [] and t["columns"] == [] for t in jira["types"])
    # Jira's status is its column and it makes no branches: neither shows, though stored;
    # a priority outside 1–4 is none.
    assert _types(jira)["Story"]["defaults"] == _defaults(state="To Do")


@pytest.mark.postgres
def test_before_the_trackers_connect_each_has_its_own_levels(client, db, slow_connect):
    answer = _ok(client.get(FORM_DEFAULTS))
    assert answer["state"] == "connecting"  # started in the background, never waited for
    demo, jira = answer["trackers"]
    assert [t["type"] for t in demo["types"]] == ["*", *DemoProvider.type_hierarchy()]
    # Each its kind's: the Demo (Azure-like) has a column of its own, Jira's status is it.
    assert (demo["status_is_column"], jira["status_is_column"]) == (False, True)
    assert all(t["states"] == [] and t["columns"] == [] for t in demo["types"])
    assert _types(demo)["User Story"]["defaults"]["state"] == "Active"
    assert 1 in core_app._tracker_background_starts


@pytest.mark.postgres
def test_a_save_changes_its_entry_alone_and_two_tabs_keep_both(client, db):
    _ready(client)
    tab_a = _ok(client.get(FORM_DEFAULTS))
    tab_b = _ok(client.get(FORM_DEFAULTS))
    assert tab_a["trackers"] == tab_b["trackers"]

    # Each tab saves another entry, from what it loaded: neither writes the other's back.
    saved = _ok(client.put(FORM_DEFAULTS, json={
        "tracker": TRACKER, "type": "Epic", "state": " Active ", "priority": 1,
        "column": "New", "source": "Call", "contact_person": "", "branch_template": None}))
    assert saved == _defaults(state="Active", priority=1, column="New", source="Call")
    _ok(client.put(FORM_DEFAULTS, json={"tracker": TRACKER, "type": "Feature",
                                        "source": "Teams"}))

    stored = load_tracker_defaults(get_config_loader(1).user_folder)  # as NiceGUI reads it
    assert stored[TRACKER] == {
        "*": {"priority": 3, "source": "Email"},
        "User Story": {"state": "Active", "board_column": "Resolved",
                       "contact_person": "Kim Contact",
                       "branch_template": "feat/{{id}}-{{title}}"},
        "Epic": {"state": "Active", "priority": 1, "board_column": "New", "source": "Call"},
        "Feature": {"source": "Teams"}}
    assert stored[JIRA]["Story"]["board_column"] == "Doing"  # the other tracker's as it was
    types = _types(_ok(client.get(FORM_DEFAULTS))["trackers"][0])
    assert types["Feature"]["defaults"] == _defaults(source="Teams")

    # null or "" clears a field, the ones left out as they were; with none left the entry goes.
    assert _ok(client.put(FORM_DEFAULTS, json={"tracker": TRACKER, "type": "Epic",
                                               "state": "", "source": None})) == _defaults(
        priority=1, column="New")
    assert _ok(client.put(FORM_DEFAULTS, json={"tracker": TRACKER, "type": "Epic",
                                               "priority": None, "column": ""})) == _defaults()
    assert "Epic" not in load_tracker_defaults(get_config_loader(1).user_folder)[TRACKER]


@pytest.mark.postgres
def test_a_save_changes_only_the_fields_it_is_sent(client, db):
    """Spec D21 Q21: a State saved in one tab survives a Priority saved in
    another, which sends only what it changed."""
    # Tab A changes the State of User Story, tab B (loaded before it) only its Priority.
    assert _ok(client.put(FORM_DEFAULTS, json={"tracker": TRACKER, "type": "User Story",
                                               "state": "Resolved"})) == _defaults(
        state="Resolved", column="Resolved", contact_person="Kim Contact",
        branch_template="feat/{{id}}-{{title}}")  # the whole entry as saved
    assert _ok(client.put(FORM_DEFAULTS, json={"tracker": TRACKER, "type": "User Story",
                                               "priority": 2})) == _defaults(
        state="Resolved", priority=2, column="Resolved", contact_person="Kim Contact",
        branch_template="feat/{{id}}-{{title}}")
    # Sent as null or "": cleared; left out: kept.
    assert _ok(client.put(FORM_DEFAULTS, json={"tracker": TRACKER, "type": "User Story",
                                               "column": None, "contact_person": " "})) == (
        _defaults(state="Resolved", priority=2, branch_template="feat/{{id}}-{{title}}"))
    stored = load_tracker_defaults(get_config_loader(1).user_folder)
    assert stored[TRACKER]["User Story"] == {"state": "Resolved", "priority": 2,
                                             "branch_template": "feat/{{id}}-{{title}}"}
    assert stored[TRACKER]["*"] == {"priority": 3, "source": "Email"}  # its other entry

    # Nothing sent changes nothing; a new entry takes what is sent.
    assert _ok(client.put(FORM_DEFAULTS, json={"tracker": TRACKER, "type": "User Story"})) == (
        _defaults(state="Resolved", priority=2, branch_template="feat/{{id}}-{{title}}"))
    assert _ok(client.put(FORM_DEFAULTS, json={"tracker": TRACKER, "type": "Bug",
                                               "source": "Teams"})) == _defaults(
        source="Teams")

    # All six fields make them the entry, as the card sends it and NiceGUI's save writes it.
    assert _ok(client.put(FORM_DEFAULTS, json={
        "tracker": TRACKER, "type": "User Story", "state": "New", "priority": None,
        "column": None, "source": "", "contact_person": None, "branch_template": None})) == (
        _defaults(state="New"))
    assert load_tracker_defaults(get_config_loader(1).user_folder)[TRACKER]["User Story"] == {
        "state": "New"}


@pytest.mark.postgres
def test_a_save_keeps_only_what_the_tracker_shows(client, db):
    saved = _ok(client.put(FORM_DEFAULTS, json={
        "tracker": JIRA, "type": "*", "state": "Done", "column": "Done",
        "branch_template": "y/{{id}}"}))
    assert saved == _defaults(state="Done")  # no column on Jira, no branches
    assert _file(work_item_settings.FORM_DEFAULTS_FILE)["trackers"][JIRA]["*"] == {
        "state": "Done"}

    # Left out, a stored column and template stay in the file, still answered as none; sent,
    # they are cleared, as NiceGUI's save leaves them out.
    assert _ok(client.put(FORM_DEFAULTS, json={"tracker": JIRA, "type": "Story",
                                               "state": "In Progress"})) == _defaults(
        state="In Progress")
    assert _file(work_item_settings.FORM_DEFAULTS_FILE)["trackers"][JIRA]["Story"] == {
        "state": "In Progress", "board_column": "Doing", "branch_template": "x/{{id}}",
        "priority": 9}
    assert _ok(client.put(FORM_DEFAULTS, json={"tracker": JIRA, "type": "Story",
                                               "column": "Done",
                                               "branch_template": "y/{{id}}"})) == _defaults(
        state="In Progress")
    assert _file(work_item_settings.FORM_DEFAULTS_FILE)["trackers"][JIRA]["Story"] == {
        "state": "In Progress", "priority": 9}

    response = client.put(FORM_DEFAULTS, json={"tracker": "Nobody's", "type": "*"})
    assert (response.status_code, response.json()) == (
        404, {"detail": routes_work_item_settings.NO_SUCH_TRACKER})
    for body in ({"tracker": TRACKER, "type": "*", "priority": 5},
                 {"tracker": TRACKER, "type": "", "state": "x"},
                 {"tracker": TRACKER, "type": "*", "colour": "red"}):
        assert client.put(FORM_DEFAULTS, json=body).status_code == 422, body


@pytest.mark.postgres
def test_each_tracker_says_whether_its_status_is_its_board_column(client, db):
    """Spec D21 Q23: as work_item_add.options decides it for the add form
    (the capability distinct_board_column off), so the card says "Status"
    where the add form does."""
    db.insert_tracker(HELP_TRACKER, "demo", org_url=DEMO_ORG, pat_token="no token needed")
    db.update_customer(HELP, HELP, tracker_name=HELP_TRACKER)  # the Demo Helpdesk alone
    engine = _ready(client)

    trackers = {t["tracker"]: t for t in _ok(client.get(FORM_DEFAULTS))["trackers"]}
    loader = get_config_loader(1)
    for tracker, customer, status_is_column in ((TRACKER, SHOP, False),
                                                (HELP_TRACKER, HELP, True)):
        offered = work_item_add.options(engine, loader, customer, with_repository=False)
        assert offered.status_is_column is status_is_column, customer
        assert trackers[tracker]["status_is_column"] is status_is_column, tracker
    assert trackers[JIRA]["status_is_column"] is True  # none connected: Jira's own


@pytest.mark.postgres
def test_a_file_that_cannot_be_read_is_never_written_over(client, db):
    path = get_config_loader(1).user_path(work_item_settings.FORM_DEFAULTS_FILE)
    path.write_text("trackers: [not, a, mapping\n", encoding="utf-8")

    response = client.put(FORM_DEFAULTS, json={"tracker": TRACKER, "type": "*", "state": "x"})
    assert (response.status_code, response.json()) == (
        409, {"detail": UNREADABLE.format(file="tracker_defaults.yml")})
    assert path.read_text(encoding="utf-8") == "trackers: [not, a, mapping\n"


# ── Description templates ───────────────────────────────────────────────────


@pytest.mark.postgres
def test_the_templates_card_offers_every_level_with_its_text(client, db):
    engine = _ready(client)
    work_item_settings.save_template(get_config_loader(1), "Bespoke", "Mine")

    levels = _ok(client.get(TEMPLATES))["levels"]
    names = [t["level"] for t in levels]
    # The connected projects' types first, then every tracker type's, then the user's own.
    connected = work_item_settings.engine_types(engine)
    assert set(connected) == {"Epic", "Feature", "User Story", "Task", "Issue", "Story",
                              "Sub-task"}
    assert names[:len(connected)] == connected
    assert set(JiraProvider.type_hierarchy()) <= set(names)
    assert names[-1] == "Bespoke" and len(names) == len(set(names))
    by_level = {t["level"]: t for t in levels}
    assert by_level["User Story"] == {"level": "User Story", "text": _shipped("User Story"),
                                      "shipped": True}
    assert by_level["Task"] == {"level": "Task", "text": "", "shipped": True}  # none ships
    assert by_level["Bespoke"] == {"level": "Bespoke", "text": "Mine", "shipped": False}


@pytest.mark.postgres
def test_a_template_save_and_reset_change_their_level_alone(client, db):
    _ok(client.get(TEMPLATES))  # both tabs loaded
    assert _ok(client.put(TEMPLATES, json={"level": "Epic", "text": "Epic: {{today}}"})) == {
        "level": "Epic", "text": "Epic: {{today}}", "shipped": False}
    _ok(client.put(TEMPLATES, json={"level": "Feature", "text": "Feature text"}))

    loader = get_config_loader(1)
    assert work_item_settings.own_templates(loader) == {"Epic": "Epic: {{today}}",
                                                        "Feature": "Feature text"}
    # The loader reloaded: NiceGUI's add dialog reads the same.
    fields = loader.get_raw_dict("ui")["board_devops_forms"]["add"]["fields"]
    editor = next(f for f in fields if f.get("name") == "description_editor")
    assert editor["templates"]["Epic"] == "Epic: {{today}}"

    assert _ok(client.post(f"{TEMPLATES}/reset", json={"level": "Epic"})) == {
        "level": "Epic", "text": _shipped("Epic"), "shipped": True}
    assert work_item_settings.own_templates(loader) == {"Feature": "Feature text"}
    # Saving the shipped text is the shipped one; an empty one is the user's own.
    assert _ok(client.put(TEMPLATES, json={"level": "Feature", "text": _shipped("Feature")}))[
        "shipped"] is True
    assert _ok(client.put(TEMPLATES, json={"level": "Epic", "text": ""})) == {
        "level": "Epic", "text": "", "shipped": False}
    assert client.put(TEMPLATES, json={"level": "", "text": "x"}).status_code == 422


# ── Contacts and assignees ──────────────────────────────────────────────────


@pytest.mark.postgres
def test_the_contacts_card_lists_the_tracker_customers_and_ones_lists(client, db):
    ids = _ids(db)  # in the Time Tracker's order
    linked = [{"customer_id": ids[name], "customer": name, "tracker": TRACKER}
              for name in ids if name in (SHOP, HELP)]
    assert len(linked) == 2

    assert _ok(client.get(CONTACTS)) == {"customers": linked, "people": None}  # no Acme
    # The customer's own lists; the file's default block is never read.
    assert _ok(client.get(CONTACTS, params={"customer_id": ids[SHOP]})) == {
        "customers": linked,
        "people": {"customer_id": ids[SHOP], "customer": SHOP, "tracker": TRACKER,
                   "contacts": ["Kim Contact"], "assignees": ["Robin Demo", "Sam Demo"],
                   "default_assignee": "Sam Demo"}}
    assert _ok(client.get(CONTACTS, params={"customer_id": ids[HELP]}))["people"] == {
        "customer_id": ids[HELP], "customer": HELP, "tracker": TRACKER, "contacts": [],
        "assignees": [], "default_assignee": None}


@pytest.mark.postgres
def test_people_are_added_and_removed_one_list_at_a_time(client, db):
    ids = _ids(db)

    added = _ok(client.post(PEOPLE_URL, json={"customer_id": ids[SHOP], "field": "assignees",
                                              "names": [" Pat Demo ", "Robin Demo"]}))
    assert added["added"] == 1
    assert added["people"]["assignees"] == ["Robin Demo", "Sam Demo", "Pat Demo"]
    # A second "tab" adds to another customer's list: both kept.
    assert _ok(client.post(PEOPLE_URL, json={"customer_id": ids[HELP], "field": "contacts",
                                             "names": ["Lee Help"]}))["added"] == 1
    assert _ok(client.post(PEOPLE_URL, json={"customer_id": ids[SHOP], "field": "contacts",
                                             "names": ["Kim Contact"]}))["added"] == 0

    stored = _file(work_item_settings.CONTACTS_FILE)
    assert stored["customers"][SHOP]["assignees"] == ["Robin Demo", "Sam Demo", "Pat Demo"]
    assert stored["customers"][HELP]["contacts"] == ["Lee Help"]
    assert stored["default"] == {"contacts": ["Default Contact"], "assignees": ["Anyone Demo"]}
    # The loader reloaded: NiceGUI's dialogs read the same.
    assert get_config_loader(1).get("devops_contacts").customers[HELP].contacts == ["Lee Help"]

    removed = _ok(client.delete(PEOPLE_URL, params={"customer_id": ids[SHOP],
                                                    "field": "contacts",
                                                    "name": "Kim Contact"}))
    assert (removed["contacts"], removed["default_assignee"]) == ([], "Sam Demo")
    # One the list lacks changes nothing.
    assert _ok(client.delete(PEOPLE_URL, params={"customer_id": ids[SHOP],
                                                 "field": "contacts",
                                                 "name": "Nobody"})) == removed

    for body in ({"customer_id": ids[SHOP], "field": "assignees", "names": []},
                 {"customer_id": ids[SHOP], "field": "assignees", "names": ["  "]},
                 {"customer_id": ids[SHOP], "field": "owners", "names": ["x"]}):
        assert client.post(PEOPLE_URL, json=body).status_code == 422, body
    assert client.delete(PEOPLE_URL, params={"customer_id": ids[SHOP], "field": "assignees",
                                             "name": " "}).status_code == 422


@pytest.mark.postgres
def test_names_that_differ_only_in_letter_case_are_one_person(client, db):
    """Spec D21 Q20: an add skips a name there in another case, a removal
    takes out every spelling, and the default assignee matches its assignee
    case aside, answered in the assignee's spelling."""
    shop = _ids(db)[SHOP]

    added = _ok(client.post(PEOPLE_URL, json={"customer_id": shop, "field": "assignees",
                                              "names": ["robin DEMO", "Pat Demo", "pat demo"]}))
    assert (added["added"], added["people"]["assignees"]) == (
        1, ["Robin Demo", "Sam Demo", "Pat Demo"])
    assert _ok(client.post(PEOPLE_URL, json={"customer_id": shop, "field": "contacts",
                                             "names": ["KIM CONTACT"]}))["added"] == 0

    people = _ok(client.put(DEFAULT_ASSIGNEE, json={"customer_id": shop,
                                                    "name": "robin demo"}))
    assert people["default_assignee"] == "Robin Demo"
    assert _file(work_item_settings.CONTACTS_FILE)["customers"][SHOP]["default_assignee"] == (
        "Robin Demo")

    # A spelling the file has besides: listed once, and removed with the rest.
    work_item_settings.add_people(get_config_loader(1), SHOP, "assignees", ["Other"])
    path = get_config_loader(1).user_path(work_item_settings.CONTACTS_FILE)
    stored = yaml.safe_load(path.read_text(encoding="utf-8"))
    stored["customers"][SHOP]["assignees"].append("ROBIN DEMO")
    path.write_text(yaml.safe_dump(stored), encoding="utf-8")
    listed = _ok(client.get(CONTACTS, params={"customer_id": shop}))["people"]
    assert listed["assignees"] == ["Robin Demo", "Sam Demo", "Pat Demo", "Other"]

    removed = _ok(client.delete(PEOPLE_URL, params={"customer_id": shop, "field": "assignees",
                                                    "name": "ROBIN demo"}))
    assert (removed["assignees"], removed["default_assignee"]) == (
        ["Sam Demo", "Pat Demo", "Other"], None)
    assert _file(work_item_settings.CONTACTS_FILE)["customers"][SHOP]["assignees"] == [
        "Sam Demo", "Pat Demo", "Other"]


@pytest.mark.postgres
def test_the_default_assignee_is_one_of_the_assignees_and_goes_with_them(client, db):
    shop = _ids(db)[SHOP]

    people = _ok(client.put(DEFAULT_ASSIGNEE, json={"customer_id": shop, "name": "Robin Demo"}))
    assert people["default_assignee"] == "Robin Demo"
    response = client.put(DEFAULT_ASSIGNEE, json={"customer_id": shop, "name": "Pat Demo"})
    assert (response.status_code, response.json()) == (
        422, {"detail": f"Pat Demo is not one of {SHOP}'s assignees"})
    assert _file(work_item_settings.CONTACTS_FILE)["customers"][SHOP]["default_assignee"] == (
        "Robin Demo")

    # Removing the default assignee from the Assignees leaves no default.
    removed = _ok(client.delete(PEOPLE_URL, params={"customer_id": shop, "field": "assignees",
                                                    "name": "Robin Demo"}))
    assert (removed["assignees"], removed["default_assignee"]) == (["Sam Demo"], None)
    assert _file(work_item_settings.CONTACTS_FILE)["customers"][SHOP]["default_assignee"] is None

    _ok(client.put(DEFAULT_ASSIGNEE, json={"customer_id": shop, "name": "Sam Demo"}))
    assert _ok(client.put(DEFAULT_ASSIGNEE, json={"customer_id": shop, "name": None}))[
        "default_assignee"] is None
    assert client.put(DEFAULT_ASSIGNEE, json={"customer_id": shop}).status_code == 422


@pytest.mark.postgres
def test_fetch_members_marks_the_ones_already_added(client, db):
    _ready(client)
    shop = _ids(db)[SHOP]

    assert _ok(client.get(MEMBERS, params={"customer_id": shop})) == {
        "customer_id": shop, "customer": SHOP, "tracker": TRACKER,
        "members": [{"name": name, "added": name in ("Robin Demo", "Sam Demo")}
                    for name in sorted(PEOPLE)]}
    # Import selected: the ones not added yet, in one call.
    imported = _ok(client.post(PEOPLE_URL, json={"customer_id": shop, "field": "assignees",
                                                 "names": ["Alex Demo"]}))
    assert imported["added"] == 1
    assert all(m["added"] for m in
               _ok(client.get(MEMBERS, params={"customer_id": shop}))["members"])


@pytest.mark.postgres
def test_fetch_members_marks_an_assignee_in_another_case_as_added(client, db, monkeypatch):
    """Spec D21 Q20: ticked and locked, so Import selected never adds them
    twice; a person the tracker lists in two spellings shows once."""
    _ready(client)
    shop = _ids(db)[SHOP]
    monkeypatch.setattr(DemoProvider, "list_members",
                        lambda self: (True, ["pat demo", "robin demo", "ROBIN DEMO",
                                             "SAM DEMO"]))

    assert _ok(client.get(MEMBERS, params={"customer_id": shop}))["members"] == [
        {"name": "pat demo", "added": False}, {"name": "robin demo", "added": True},
        {"name": "SAM DEMO", "added": True}]
    # Had they been sent anyway, the add skips them.
    imported = _ok(client.post(PEOPLE_URL, json={"customer_id": shop, "field": "assignees",
                                                 "names": ["pat demo", "robin demo"]}))
    assert (imported["added"], imported["people"]["assignees"]) == (
        1, ["Robin Demo", "Sam Demo", "pat demo"])


@pytest.mark.postgres
def test_fetch_members_says_why_it_has_none(client, helpdesk_down, monkeypatch):
    ids = _ids(helpdesk_down)
    _ready(client)

    response = client.get(MEMBERS, params={"customer_id": ids[HELP]})
    assert (response.status_code, response.json()) == (
        409, {"detail": f"Not connected to {TRACKER}"})

    monkeypatch.setattr(DemoProvider, "list_members",
                        lambda self: (False, "Error listing members: 403 Forbidden"))
    response = client.get(MEMBERS, params={"customer_id": ids[SHOP]})
    assert (response.status_code, response.json()) == (
        409, {"detail": "Error listing members: 403 Forbidden"})

    monkeypatch.setattr(DemoProvider, "list_members", lambda self: (True, []))
    assert _ok(client.get(MEMBERS, params={"customer_id": ids[SHOP]}))["members"] == []


@pytest.mark.postgres
def test_fetch_members_never_waits_for_the_trackers(client, db, slow_connect):
    shop = _ids(db)[SHOP]

    response = client.get(MEMBERS, params={"customer_id": shop})
    assert (response.status_code, response.json()) == (
        409, {"detail": f"Connecting to {TRACKER}…"})
    assert 1 in core_app._tracker_background_starts


def _contact_routes(client, customer_id, headers=None) -> list:
    return [
        client.get(CONTACTS, params={"customer_id": customer_id}, headers=headers),
        client.post(PEOPLE_URL, json={"customer_id": customer_id, "field": "assignees",
                                      "names": ["Ada"]}, headers=headers),
        client.delete(PEOPLE_URL, params={"customer_id": customer_id, "field": "assignees",
                                          "name": "Sam Demo"}, headers=headers),
        client.put(DEFAULT_ASSIGNEE, json={"customer_id": customer_id, "name": None},
                   headers=headers),
        client.get(MEMBERS, params={"customer_id": customer_id}, headers=headers),
    ]


@pytest.mark.postgres
def test_an_unknown_disabled_or_trackerless_customer_is_refused(client, db):
    ids = _ids(db)
    before = _file(work_item_settings.CONTACTS_FILE)
    db.disable_customer(HELP)

    for customer_id, (code, detail) in ((max(ids.values()) + 100, (404, "No such customer")),
                                        (ids[HELP], (404, "No such customer")),
                                        (ids["Acme"], (409, "Acme has no tracker"))):
        for response in _contact_routes(client, customer_id):
            assert (response.status_code, response.json()) == (
                code, {"detail": detail}), response.request.url
    assert [c["customer"] for c in _ok(client.get(CONTACTS))["customers"]] == [SHOP]
    assert _file(work_item_settings.CONTACTS_FILE) == before


# ── Tags ────────────────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_the_tags_are_listed_added_edited_deleted_and_reset(client, app_db):
    assert _ok(client.get(TAGS)) == SHIPPED_TAGS  # made from the template

    tags = _ok(client.post(TAGS, json={"name": " Customer request ", "icon": "person",
                                       "color": "#38BDF8"}), 201)
    assert tags == [*SHIPPED_TAGS, {"name": "Customer request", "icon": "person",
                                    "color": "#38bdf8"}]
    # A second "tab" adds another: both kept.
    tags = _ok(client.post(TAGS, json={"name": "Urgent"}), 201)
    assert tags[-2:] == [{"name": "Customer request", "icon": "person", "color": "#38bdf8"},
                         {"name": "Urgent", "icon": None, "color": "#b71c1c"}]

    # An edit keeps its place, a rename included; an icon or colour left out keeps the tag's.
    tags = _ok(client.put(TAGS, json={"original": "Feature", "name": "Feature request",
                                      "icon": "auto_awesome"}))
    assert tags[1] == {"name": "Feature request", "icon": "auto_awesome", "color": "#ffb300"}
    tags = _ok(client.put(TAGS, json={"original": "Bug", "name": "Bug", "color": "#000000"}))
    assert tags[0] == {"name": "Bug", "icon": "bug_report", "color": "#000000"}
    # The loader reloaded: NiceGUI's add dialog offers the same.
    loaded = get_config_loader(1).get("devops_tags").devops_tags
    assert [t.name for t in loaded] == [t["name"] for t in tags]

    tags = _ok(client.request("DELETE", TAGS, params={"name": "Estimate"}))
    assert "Estimate" not in [t["name"] for t in tags]
    assert _ok(client.request("DELETE", TAGS, params={"name": "Estimate"})) == tags  # gone
    assert _ok(client.get(TAGS)) == tags

    assert _ok(client.post(f"{TAGS}/reset")) == SHIPPED_TAGS
    assert _file(work_item_settings.TAGS_FILE)["devops_tags"] == SHIPPED_TAGS


@pytest.mark.postgres
def test_a_name_another_tag_has_or_one_holding_a_semicolon_is_refused(client, app_db):
    before = _ok(client.get(TAGS))
    path = get_config_loader(1).user_path(work_item_settings.TAGS_FILE)
    written = path.read_text(encoding="utf-8")  # as the loader made it from the template

    for name, response in (("bug", client.post(TAGS, json={"name": "bug"})),
                           ("BUG", client.put(TAGS, json={"original": "Feature",
                                                          "name": "BUG"}))):
        assert (response.status_code, response.json()) == (
            409, {"detail": f"A tag named '{name}' already exists."})
    for response in (client.post(TAGS, json={"name": "A; B"}),
                     client.put(TAGS, json={"original": "Feature", "name": "Feature;"})):
        assert (response.status_code, response.json()) == (
            422, {"detail": "A tag can't contain ;"})
    for body in ({"name": " "}, {"name": "x", "color": "red"},
                 {"name": "x", "colour": "#000000"}):
        assert client.post(TAGS, json=body).status_code == 422, body
    assert _ok(client.get(TAGS)) == before
    assert path.read_text(encoding="utf-8") == written  # nothing was written

    path.write_text("devops_tags: [", encoding="utf-8")
    response = client.post(TAGS, json={"name": "Fine"})
    assert (response.status_code, response.json()) == (
        409, {"detail": UNREADABLE.format(file="devops_tags.yml")})
    assert path.read_text(encoding="utf-8") == "devops_tags: ["


def test_the_module_refuses_a_tag_holding_a_semicolon_for_both_apps(tmp_path, monkeypatch):
    """NiceGUI's tag dialog catches NameTaken and shows its message: a name
    holding ";" is one, in the words the add's own refusal uses."""
    monkeypatch.setenv("DB_NAME", str(tmp_path / "data" / "worktimer.db"))
    monkeypatch.setenv("WORKTIMER_SETTINGS_DIR", str(tmp_path / "settings"))
    loader = ConfigLoader("config", user_key=1)

    for change in (lambda: work_item_settings.add_tag(loader, "a;b"),
                   lambda: work_item_settings.edit_tag(loader, "Bug", "Bug; Feature")):
        with pytest.raises(work_item_settings.NameTaken) as refused:
            change()
        assert isinstance(refused.value, work_item_settings.HoldsSeparator)
        assert str(refused.value) == work_item_add.TAG_HOLDS_SEPARATOR
    assert not loader.user_path(work_item_settings.TAGS_FILE).exists()


# ── Every route: each user's own, sign-in, cross-site and the switch ────────


@pytest.mark.postgres
def test_another_users_customers_trackers_and_files_are_not_theirs(client, db, app_db,
                                                                    tmp_path, monkeypatch):
    shop = _ids(db)[SHOP]
    _ok(client.post(TAGS, json={"name": "User one's"}), 201)
    contacts_before = _file(work_item_settings.CONTACTS_FILE)
    defaults_before = _file(work_item_settings.FORM_DEFAULTS_FILE)

    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())
    ada = {ACCESS_HEADER: token(sub=ADA)}
    for response in _contact_routes(client, shop, ada):
        assert (response.status_code, response.json()) == (
            404, {"detail": "No such customer"}), response.request.url
    response = client.put(FORM_DEFAULTS, json={"tracker": TRACKER, "type": "*", "state": "x"},
                          headers=ada)
    assert (response.status_code, response.json()) == (404, {"detail": "No such tracker"})
    assert _ok(client.get(CONTACTS, headers=ada)) == {"customers": [], "people": None}
    assert _ok(client.get(FORM_DEFAULTS, headers=ada))["trackers"] == []
    assert _ok(client.get(TAGS, headers=ada)) == SHIPPED_TAGS  # her own, not user 1's

    # Her own changes go to her own files.
    layer = _data_layer(_user_key(app_db, ADA), tmp_path)
    layer.insert_tracker(TRACKER, "demo", org_url=DEMO_ORG, pat_token="no token needed")
    layer.insert_customer("Ada's shop", "2025-01-01", 1000, tracker_name=TRACKER,
                          tracker_project=WEBSHOP)
    hers = _ids(layer)["Ada's shop"]
    _ok(client.post(PEOPLE_URL, json={"customer_id": hers, "field": "assignees",
                                      "names": ["Ada"]}, headers=ada))
    _ok(client.put(FORM_DEFAULTS, json={"tracker": TRACKER, "type": "*", "state": "Hers"},
                   headers=ada))
    _ok(client.post(TAGS, json={"name": "Ada's"}, headers=ada), 201)
    her_loader = get_config_loader(_user_key(app_db, ADA))
    assert work_item_settings.customer_contacts(her_loader, "Ada's shop").assignees == ("Ada",)
    assert [t.name for t in work_item_settings.read_tags(her_loader)][-1] == "Ada's"

    monkeypatch.setattr(auth, "_config", AuthConfig())  # user 1 again: theirs as before
    assert _file(work_item_settings.CONTACTS_FILE) == contacts_before
    assert _file(work_item_settings.FORM_DEFAULTS_FILE) == defaults_before
    assert [t["name"] for t in _ok(client.get(TAGS))][-1] == "User one's"
    _until(lambda: all(t.done() for t in core_app._tracker_background_starts.values()))


def _writes(client, headers=None) -> list:
    return [
        client.put(FORM_DEFAULTS, json={"tracker": TRACKER, "type": "*", "state": "x"},
                   headers=headers),
        client.put(TEMPLATES, json={"level": "Epic", "text": "x"}, headers=headers),
        client.post(f"{TEMPLATES}/reset", json={"level": "Epic"}, headers=headers),
        client.post(PEOPLE_URL, json={"customer_id": 1, "field": "assignees", "names": ["x"]},
                    headers=headers),
        client.delete(PEOPLE_URL, params={"customer_id": 1, "field": "assignees",
                                          "name": "Sam Demo"}, headers=headers),
        client.put(DEFAULT_ASSIGNEE, json={"customer_id": 1, "name": None}, headers=headers),
        client.post(TAGS, json={"name": "x"}, headers=headers),
        client.put(TAGS, json={"original": "Bug", "name": "x"}, headers=headers),
        client.request("DELETE", TAGS, params={"name": "Bug"}, headers=headers),
        client.post(f"{TAGS}/reset", headers=headers),
    ]


def _every_route(client, headers=None) -> list:
    return [client.get(FORM_DEFAULTS, headers=headers), client.get(TEMPLATES, headers=headers),
            client.get(CONTACTS, headers=headers),
            client.get(MEMBERS, params={"customer_id": 1}, headers=headers),
            client.get(TAGS, headers=headers), *_writes(client, headers)]


@pytest.mark.postgres
def test_a_cross_site_change_is_refused(client, db):
    settings = get_config_loader(1).user_folder
    before = {p.name: p.read_text(encoding="utf-8") for p in settings.iterdir()}

    for site in ({"Sec-Fetch-Site": "cross-site"}, {"Origin": "https://evil.example"}):
        for response in _writes(client, site):
            assert (response.status_code, response.json()) == (
                403, {"error": "cross-site request refused"}), response.request.url
    assert {p.name: p.read_text(encoding="utf-8") for p in settings.iterdir()} == before


def test_the_settings_routes_need_a_sign_in(client, hosted):
    for response in _every_route(client):
        assert (response.status_code, response.json()) == (
            401, {"detail": "Not signed in"}), response.request.url
    assert core_app._tracker_background_starts == {}


def test_with_the_switch_off_there_are_no_settings_routes(monkeypatch):
    monkeypatch.delenv(api.SWITCH, raising=False)
    app = _App()
    main.install_routes(app)
    off = TestClient(app)

    for response in _every_route(off):
        assert response.status_code == 404, response.request.url


def test_names_travel_in_the_body_or_the_query_never_the_path():
    """A tracker, customer, level or tag name can hold "/": no route takes
    one as a path segment, and every path is under the two sections."""
    paths = {(route.path, *route.methods) for route in routes_work_item_settings.router.routes}
    assert paths == {
        ("/settings/work-items/form-defaults", "GET"),
        ("/settings/work-items/form-defaults", "PUT"),
        ("/settings/work-items/templates", "GET"), ("/settings/work-items/templates", "PUT"),
        ("/settings/work-items/templates/reset", "POST"),
        ("/settings/work-items/contacts", "GET"),
        ("/settings/work-items/contacts/people", "POST"),
        ("/settings/work-items/contacts/people", "DELETE"),
        ("/settings/work-items/contacts/default-assignee", "PUT"),
        ("/settings/work-items/contacts/members", "GET"),
        ("/settings/tags", "GET"), ("/settings/tags", "POST"), ("/settings/tags", "PUT"),
        ("/settings/tags", "DELETE"), ("/settings/tags/reset", "POST")}
    assert all("{" not in path for path, *_ in paths)
    assert {route.path for route in api_router().routes} >= {
        f"/api{path}" for path, *_ in paths}
