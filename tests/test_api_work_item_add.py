"""The add API (spec next-ui-build-8 D7, tickets 07 and 08): GET
/api/work-items/new (the add form's customers, and one customer's choices
for a project and a type, with the project's first repository where its
tracker makes branches) and POST /api/work-items (the create through
src/work_item_add.py, then the incremental sync that brings the item into
WorkTimer's copy); and the parts of work_item_add behind them, `options` and
`check`.

With the Demo tracker (WORKTIMER_DEMO=1), as the seed sets it up: user 1's
Demo Webshop on both its projects (Webshop on Agile, main; Data Platform on
a Basic process; its repositories in Webshop) and Demo Helpdesk on the
Jira-like Demo (its images wait for the item: staged on an add), both on the
Demo board; Acme has no tracker. User 1's settings hold a contacts list
(with a `default` block the add never reads) and form defaults for the Demo
board. The app as main.py puts it together, on a throwaway database of the
dev Postgres, inside one TestClient session so the engine the API starts
keeps connecting and syncing in the background between requests. Each test
has its own engine, so its own Demo items.
"""

import asyncio
import contextlib
import logging
import threading
import time
from zoneinfo import ZoneInfo

import psycopg
import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, CONFIG, token, verifier
from src import api, auth, clock, work_item_add, work_item_images, work_item_settings
from src import globals as wt_globals
from src.api import api_router, routes_tracker, routes_work_item_add
from src.api.models import MAX_TAGS, MAX_TITLE_CHARS
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.core import get_config_loader
from src.trackers.demo import (DATA_PLATFORM, HELPDESK, NEW_ITEM_COLUMN_MESSAGE, STATUSES,
                               WEBSHOP, DemoJiraProvider, DemoProvider)

SYNC_SECONDS = 15
DEMO_ORG = "https://demo.invalid"
TRACKER = "Demo board"
SHOP, HELP = "Demo Webshop", "Demo Helpdesk"
URL, NEW = "/api/work-items", "/api/work-items/new"
PNG = b"\x89PNG\r\n\x1a\nmade-up"
HELPDESK_FILES = f"{DEMO_ORG}/rest/api/3/attachment/content/"

WEBSHOP_REPOSITORY = {"id": "demo-repo-webshop", "name": "webshop", "default_branch": "main",
                      "branches": ["main", "develop"]}
"""The Webshop project's first repository, as the add's choices carry it."""

AGILE_STATES = ["New", "Active", "Resolved", "Closed", "Removed"]
AGILE_COLUMNS = ["New", "Active", "Resolved", "Closed"]
WEBSHOP_TYPES = [("Epic", False), ("Feature", False), ("User Story", True), ("Task", False)]
SHOP_EPICS, SHOP_FEATURES = {101, 111, 115}, {102, 108, 112, 116}
SHOP_STORIES = {103, 106, 107, 109, 110, 113, 114, 117}
HELP_EPICS, HELP_STORIES = {101, 108, 111}, {102, 105, 106, 109, 110, 112}

CONTACTS = """\
customers:
  "Demo Webshop":
    contacts: ["Kim Contact"]
    assignees: ["Robin Demo", "Sam Demo"]
    default_assignee: "Sam Demo"
default:
  contacts: ["Default Contact"]
  assignees: ["Anyone Demo"]
"""

FORM_DEFAULTS = """\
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
    Epic:
      state: Bogus
      board_column: Nowhere
      priority: 9
"""


def _quiet(name="test.api_work_item_add") -> logging.Logger:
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
    start lock, pause, background start, sync or staged image left from
    another test. One TestClient session: the engine's start and syncs, and
    the adds' syncs, run on in its loop."""
    monkeypatch.setenv(api.SWITCH, "1")
    monkeypatch.setenv("WORKTIMER_DEMO", "1")
    monkeypatch.setattr(routes_tracker, "SYNCS", routes_tracker.UserSyncs())
    monkeypatch.setattr(routes_work_item_add, "SYNCS_AFTER_ADD", set())
    monkeypatch.setattr(core_app, "_tracker_engines", {})
    monkeypatch.setattr(core_app, "_tracker_init_locks", {})
    monkeypatch.setattr(core_app, "_tracker_resets", {})
    monkeypatch.setattr(core_app, "_tracker_not_connected", {})
    monkeypatch.setattr(core_app, "_tracker_background_starts", {})
    monkeypatch.setattr(core_app, "_app_cores", {})
    monkeypatch.setattr(work_item_images, "_STAGED", {})
    app = _App()
    main.install_routes(app)
    with TestClient(app) as test_client:
        yield test_client
        tasks = [*core_app._tracker_background_starts.values(),
                 *routes_tracker.SYNCS.tasks.values(),
                 *routes_work_item_add.SYNCS_AFTER_ADD]
        for task in tasks:
            test_client.portal.call(_settle, task)
        for engine in list(core_app._tracker_engines.values()):
            test_client.portal.call(engine.stop_scheduled_updates)


@pytest.fixture
def app_db(pg_schema_db, pg_logins, tmp_path, monkeypatch):
    """A fresh database as the app's DATABASE_URL, single-user; the data
    folder (and its token key) and user 1's settings in tmp_path, with their
    contacts list (CONTACTS) and form defaults (FORM_DEFAULTS). Yields the
    admin conninfo."""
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
    (settings / work_item_settings.CONTACTS_FILE).write_text(CONTACTS, encoding="utf-8")
    (settings / work_item_settings.FORM_DEFAULTS_FILE).write_text(FORM_DEFAULTS,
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
    """User 1 as the seed makes them: Demo Webshop on both Demo projects,
    Demo Helpdesk on the Jira-like one, both on the Demo board, and Acme on
    no tracker."""
    layer = _data_layer(1, tmp_path)
    layer.insert_tracker(TRACKER, "demo", org_url=DEMO_ORG, pat_token="no token needed")
    layer.insert_customer(SHOP, "2025-01-01", 1100, tracker_name=TRACKER,
                          tracker_project=WEBSHOP, color="#a3e635")
    layer.update_customer(SHOP, SHOP, extra_tracker_projects=[DATA_PLATFORM])
    layer.insert_customer(HELP, "2025-01-01", 1000, tracker_name=TRACKER,
                          tracker_project=HELPDESK, color="#a78bfa")
    layer.insert_customer("Acme", "2025-01-01", 1000, color="#38bdf8")
    return layer


@pytest.fixture
def helpdesk_down(db, monkeypatch):
    """The Helpdesk's tracker does not connect; its items are cached from an
    earlier sync."""
    earlier = DemoJiraProvider(_quiet(), project_name=HELPDESK)
    earlier.customer_name = HELP
    db.update_devops_data(df=earlier.fetch_work_items(), mode="merge")

    def down(self):
        raise ConnectionError("The Helpdesk does not answer")

    monkeypatch.setattr(DemoJiraProvider, "connect", down)
    return db


@pytest.fixture
def hosted(monkeypatch):
    """Sign-in through Cloudflare Access, its keys local."""
    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())


@pytest.fixture
def rejected_token(monkeypatch):
    """The Demo tracker refuses the token at once, as an expired one is
    refused: the start ends NO_CUSTOMERS and the user's trackers are
    not_connected within the pause after it."""
    def refused(self):
        raise ConnectionError("401 Unauthorized: the token has expired")

    for provider in (DemoProvider, DemoJiraProvider):
        monkeypatch.setattr(provider, "connect", refused)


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
    nothing syncs any more (the sync status polled as the page polls it)."""
    _until(lambda: _settled(client, headers))
    assert client.get("/api/tracker/sync", headers=headers).json()["state"] == "ready"
    return core_app.get_tracker_engine(1)


def _ids(layer) -> dict:
    return {c.customer_name: c.customer_id for c in layer.get_customer_list()}


def _new(client, headers=None, **params) -> dict:
    response = client.get(NEW, params=params, headers=headers)
    assert response.status_code == 200, response.text
    return response.json()


def _choices(client, customer_id, **params) -> dict:
    return _new(client, customer_id=customer_id, **params)["choices"]


def _add(client, customer_id, headers=None, **body):
    return client.post(URL, json={"customer_id": customer_id, **body}, headers=headers)


def _item(engine, customer, wid) -> dict:
    """The item as its tracker holds it."""
    return engine.manager.clients[customer]._items[wid]


def _items(engine, customer) -> dict:
    return engine.manager.clients[customer]._items


def _cached_ids(layer, customer) -> set:
    """The customer's item ids in WorkTimer's copy (the database)."""
    df = layer.get_visible_devops_items()
    return {int(i) for i in df.loc[df["customer_name"] == customer, "id"]}


def _user_key(app_db, sub: str) -> int:
    with psycopg.connect(app_db) as admin:
        [(key,)] = admin.execute("select key_user from users where bk_user = %s",
                                 (sub,)).fetchall()
    return key


def _shipped(level) -> str:
    return work_item_settings.shipped_templates(get_config_loader(1))[level]


# ── GET /api/work-items/new: the customers ──────────────────────────────────


@pytest.mark.postgres
def test_the_customers_are_the_enabled_ones_whose_tracker_is_connected(client, db):
    _ready(client)
    ids = _ids(db)

    answer = _new(client)
    assert answer["state"] == "ready" and answer["choices"] is None
    assert {c["customer"]: c for c in answer["customers"]} == {
        SHOP: {"customer_id": ids[SHOP], "customer": SHOP, "color": "#a3e635",
               "tracker": TRACKER, "kind": "demo", "projects": [WEBSHOP, DATA_PLATFORM],
               "main_project": WEBSHOP},
        HELP: {"customer_id": ids[HELP], "customer": HELP, "color": "#a78bfa",
               "tracker": TRACKER, "kind": "demo", "projects": [], "main_project": None},
    }  # Acme has no tracker

    db.disable_customer(HELP)
    assert [c["customer"] for c in _new(client)["customers"]] == [SHOP]


@pytest.mark.postgres
def test_a_customer_whose_tracker_is_not_connected_is_left_out(client, helpdesk_down):
    _ready(client)
    ids = _ids(helpdesk_down)

    assert [c["customer"] for c in _new(client)["customers"]] == [SHOP]
    for response in (client.get(NEW, params={"customer_id": ids[HELP]}),
                     _add(client, ids[HELP], type="Story", title="Not now")):
        assert (response.status_code, response.json()) == (
            409, {"detail": f"Not connected to {TRACKER}"})


# ── GET /api/work-items/new?customer_id=: one customer's choices ────────────


@pytest.mark.postgres
def test_a_webshop_storys_choices(client, db):
    _ready(client)
    ids = _ids(db)

    answer = _new(client, customer_id=ids[SHOP])
    assert answer["state"] == "ready" and len(answer["customers"]) == 2
    choices = answer["choices"]
    parents = choices.pop("parents")
    assert choices == {
        "customer_id": ids[SHOP], "customer": SHOP, "tracker": TRACKER, "kind": "demo",
        "projects": [WEBSHOP, DATA_PLATFORM], "project": WEBSHOP,
        "types": [{"name": n, "preferred": p} for n, p in WEBSHOP_TYPES],
        "type": "User Story", "states": AGILE_STATES, "columns": AGILE_COLUMNS,
        "status_is_column": False,  # Azure's board column is its own: "State"
        "takes_parent": True, "shows_source": True,
        # The customer's own lists: the contacts file's default block is never read.
        "assignees": ["Robin Demo", "Sam Demo"], "contacts": ["Kim Contact"],
        "default_assignee": "Sam Demo",
        "tags": [{"name": "Bug", "icon": "bug_report", "color": "#b71c1c"},
                 {"name": "Feature", "icon": "star", "color": "#ffb300"},
                 {"name": "Estimate", "icon": "assignment", "color": "#e57399"},
                 {"name": "Change Request", "icon": "edit", "color": "#1976d2"},
                 {"name": "New", "icon": "new_releases", "color": "#388e3c"}],
        "defaults": {"state": "Active", "priority": 3, "column": "Resolved",
                     "source": "Email", "contact_person": "Kim Contact",
                     "branch_template": "feat/{{id}}-{{title}}"},
        "template": _shipped("User Story"),
        "placeholders": ["today", "source", "contact_person"],
        "today": str(clock.today_local(ZoneInfo(clock.DEFAULT_ZONE))),
        "capabilities": {"attachments": True, "staging": False, "branches": True},
        # Where "Create a git branch too" makes it: the project's first repository.
        "repository": WEBSHOP_REPOSITORY,
    }
    # Strictly higher levels in its own project: the Webshop's Epics and Features.
    assert {p["id"] for p in parents} == SHOP_EPICS | SHOP_FEATURES
    assert {"id": 102, "type": "Feature", "title": "One-page checkout"} in parents


@pytest.mark.postgres
def test_each_type_and_project_has_its_own_choices(client, db):
    _ready(client)
    ids = _ids(db)

    task = _choices(client, ids[SHOP], type="Task")
    assert (task["type"], task["columns"], task["takes_parent"], task["shows_source"]) == (
        "Task", [], True, False)  # the task level: no board column
    assert task["states"] == ["New", "Active", "Closed", "Removed"]
    assert {p["id"] for p in task["parents"]} == SHOP_EPICS | SHOP_FEATURES | SHOP_STORIES
    assert task["template"] == "" and task["placeholders"] == []
    assert task["repository"] == WEBSHOP_REPOSITORY  # the project's, whatever the type

    epic = _choices(client, ids[SHOP], type="Epic")
    assert (epic["takes_parent"], epic["parents"], epic["shows_source"]) == (False, [], False)
    assert epic["template"] == _shipped("Epic") and epic["placeholders"] == ["today"]
    # Its defaults: a state and column it does not offer, a priority outside 1–4, left out.
    assert epic["defaults"] == {"state": None, "priority": None, "column": None,
                                "source": "Email", "contact_person": None,
                                "branch_template": None}

    issue = _choices(client, ids[SHOP], project=DATA_PLATFORM, type="Issue")
    assert (issue["project"], issue["type"]) == (DATA_PLATFORM, "Issue")
    assert issue["types"] == [{"name": "Epic", "preferred": False},
                              {"name": "Issue", "preferred": True},
                              {"name": "Task", "preferred": False}]
    assert (issue["states"], issue["columns"]) == (["To Do", "Doing", "Done"],
                                                   ["To Do", "Doing", "Done"])
    assert {p["id"] for p in issue["parents"]} == {201, 207, 211}  # Data Platform's Epics
    assert issue["shows_source"] is True
    assert issue["status_is_column"] is False  # Basic, but Azure-like: its own board column
    assert issue["repository"] is None  # Data Platform has no repositories

    # A project or type that is not the customer's: the main one, its preferred type.
    other = _choices(client, ids[SHOP], project=HELPDESK, type="Sub-task")
    assert (other["project"], other["type"]) == (WEBSHOP, "User Story")
    on_platform = _choices(client, ids[SHOP], project=DATA_PLATFORM, type="Feature")
    assert (on_platform["project"], on_platform["type"]) == (DATA_PLATFORM, "Issue")


@pytest.mark.postgres
def test_the_helpdesks_choices_are_its_own(client, db):
    _ready(client)
    ids = _ids(db)

    story = _choices(client, ids[HELP])
    assert (story["projects"], story["project"], story["type"]) == ([], None, "Story")
    assert story["types"] == [{"name": "Epic", "preferred": False},
                              {"name": "Story", "preferred": True},
                              {"name": "Sub-task", "preferred": False}]
    assert story["states"] == list(STATUSES)
    assert story["columns"] == []  # the status is the column
    assert story["status_is_column"] is True  # kind demo, Jira-like: the form says "Status"
    # Its own Epics, never the Webshop's, whose ids repeat them.
    assert {p["id"] for p in story["parents"]} == HELP_EPICS
    assert all(p["title"].startswith("HELP-") for p in story["parents"])
    assert (story["shows_source"], story["template"]) == (True, _shipped("Story"))
    assert (story["assignees"], story["contacts"], story["default_assignee"]) == ([], [], None)
    assert story["defaults"] == {"state": None, "priority": 3, "column": None,
                                 "source": "Email", "contact_person": None,
                                 "branch_template": None}
    assert story["capabilities"] == {"attachments": True, "staging": True, "branches": False}
    assert story["repository"] is None  # no branches: never asked

    sub_task = _choices(client, ids[HELP], type="Sub-task")
    assert {p["id"] for p in sub_task["parents"]} == HELP_EPICS | HELP_STORIES
    assert (sub_task["shows_source"], sub_task["columns"]) == (False, [])


@pytest.mark.postgres
def test_the_users_own_template_and_the_board_columns_read_once(client, db, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    loader = get_config_loader(1)
    work_item_settings.save_template(loader, "User Story", "Asked by {{contact}} on {{date}}")
    reads = []
    real = DemoProvider.get_board_columns_via_team_autodetect

    def counted(self, board_type=None, project=None):
        reads.append((board_type, project))
        return real(self, board_type, project)

    monkeypatch.setattr(DemoProvider, "get_board_columns_via_team_autodetect", counted)
    engine.columns_cache.clear()

    for _ in range(2):
        story = _choices(client, ids[SHOP])
        assert story["template"] == "Asked by {{contact}} on {{date}}"
        assert story["placeholders"] == ["contact_person", "today"]
        assert story["columns"] == AGILE_COLUMNS
    assert reads == [("Stories", WEBSHOP)]  # then kept, as NiceGUI's add form keeps them
    assert engine.columns_cache[f"{SHOP} · {WEBSHOP}"]["User Story"] == AGILE_COLUMNS
    assert engine.columns_cache[SHOP]["User Story"] == AGILE_COLUMNS


@pytest.mark.postgres
def test_the_repository_carries_its_branches_the_default_first(client, db, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    provider = engine.manager.clients[SHOP]
    webshop = provider._repositories[WEBSHOP][0]
    webshop["default_branch"] = "develop"
    webshop["branches"].append("release")

    assert _choices(client, ids[SHOP])["repository"] == {
        **WEBSHOP_REPOSITORY, "default_branch": "develop",
        "branches": ["develop", "main", "release"]}

    # Its branches can't be listed: the default alone, as NiceGUI's form offers it.
    monkeypatch.setattr(provider, "list_branches", lambda repo_id, project=None: [])
    assert _choices(client, ids[SHOP])["repository"]["branches"] == ["develop"]

    # No repository can be listed: none, and the form still answers.
    def broken(project=None):
        raise ConnectionError("no answer")

    monkeypatch.setattr(provider, "list_repositories", broken)
    assert _choices(client, ids[SHOP])["repository"] is None


# ── POST /api/work-items: the create ────────────────────────────────────────


@pytest.mark.postgres
def test_a_webshop_story_sends_what_the_form_shows(client, db):
    engine = _ready(client)
    ids = _ids(db)
    expected = max(_items(engine, SHOP)) + 1

    response = _add(client, ids[SHOP], type="User Story", title="  Pay by card ",
                    description="Steps", state="Active", priority=1, assignee="Robin Demo",
                    parent=102, tags=["Bug", "Feature"], column="Resolved", branch=True)

    assert response.status_code == 201, response.text
    # The branch as made, the new id filled in: the form's "Branch <name> made in <repo>".
    assert response.json() == {"id": expected, "title": "Pay by card", "warnings": [],
                               "branch": {"name": f"feat/{expected}-pay-by-card",
                                          "repository": "webshop"}}
    item = _item(engine, SHOP, expected)
    assert (item["project"], item["type"], item["title"], item["state"], item["priority"],
            item["assigned_to"], item["parent_id"], item["description"]) == (
        WEBSHOP, "User Story", "Pay by card", "Resolved", 1, "Robin Demo", 102, "Steps")
    # Azure separates its tags with ";": two tags, not one "Bug, Feature".
    assert item["tags"] == "Bug; Feature"
    assert item["board_column"] == "Resolved"  # the initial column, set after the create
    # The branch, from the tracker's template among the form defaults.
    assert item["branches"] == [{"repository": "webshop",
                                 "branch": f"feat/{expected}-pay-by-card"}]


@pytest.mark.postgres
def test_only_the_form_lists_branches_never_the_create(client, db, monkeypatch):
    """GET /new reads the first repository's branches; the create's check
    reads none, also for an add that makes a branch (which needs only the
    repository's default)."""
    engine = _ready(client)
    ids = _ids(db)
    provider = engine.manager.clients[SHOP]
    listed, real = [], provider.list_branches

    def counted(repo_id, project=None):
        listed.append(repo_id)
        return real(repo_id, project)

    monkeypatch.setattr(provider, "list_branches", counted)

    assert _choices(client, ids[SHOP])["repository"] == WEBSHOP_REPOSITORY
    assert listed == ["demo-repo-webshop"]

    listed.clear()
    response = _add(client, ids[SHOP], type="User Story", title="Made with a branch",
                    branch=True)
    assert response.status_code == 201, response.text
    assert _item(engine, SHOP, response.json()["id"])["branches"] != []
    assert listed == []


@pytest.mark.postgres
def test_an_item_in_another_project_with_nothing_but_its_type_and_title(client, db):
    engine = _ready(client)
    ids = _ids(db)

    response = _add(client, ids[SHOP], project=DATA_PLATFORM, type="Issue",
                    title="Count the rows", description="", assignee="")

    assert response.status_code == 201, response.text
    assert response.json()["branch"] is None  # none asked for
    item = _item(engine, SHOP, response.json()["id"])
    assert (item["project"], item["state"], item["assigned_to"], item["priority"],
            item["parent_id"], item["description"], item["tags"]) == (
        DATA_PLATFORM, "To Do", "", None, None, "", "")


@pytest.mark.postgres
def test_a_jira_like_create_places_its_staged_image_and_labels(client, db):
    engine = _ready(client)
    ids = _ids(db)
    staged = client.post("/api/work-item-images",
                         params={"customer_id": ids[HELP], "stage": "true", "name": "shot.png"},
                         content=PNG, headers={"Content-Type": "image/png"})
    assert staged.status_code == 201, staged.text
    url = staged.json()["url"]

    response = _add(client, ids[HELP], type="Story", title="Reset by text message",
                    description=f"Steps\n\n![image]({url})", parent=101,
                    tags=["Bug", "Change Request"], state="In Progress")

    assert response.status_code == 201, response.text
    added = response.json()
    assert added["warnings"] == [] and added["title"] == "Reset by text message"
    item = _item(engine, HELP, added["id"])
    assert (item["type"], item["state"], item["parent_id"]) == ("Story", "In Progress", 101)
    assert item["tags"] == ["Bug", "Change-Request"]  # Jira's labels
    assert HELPDESK_FILES in item["description"] and url not in item["description"]
    assert work_item_images._STAGED == {}  # taken by the create


@pytest.mark.postgres
def test_each_step_that_failed_once_the_item_exists_is_a_warning(client, db):
    engine = _ready(client)
    ids = _ids(db)

    response = _add(client, ids[SHOP], type="User Story", title="Starts closed",
                    column="Closed", branch=True, branch_source="nope")

    assert response.status_code == 201, response.text
    added = response.json()
    assert added["warnings"] == [
        work_item_add.COLUMN_NOT_SET.format(
            reason=NEW_ITEM_COLUMN_MESSAGE.format(column="Closed")),
        work_item_add.BRANCH_NOT_MADE.format(reason="Source branch 'nope' not found"),
    ]
    assert added["branch"] is None  # it could not be made
    assert _item(engine, SHOP, added["id"])["board_column"] == "New"  # it exists, in its first


@pytest.mark.postgres
def test_a_branch_made_but_not_linked_is_named_and_a_warning(client, db, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    provider = engine.manager.clients[SHOP]
    real = provider.create_branch

    def item_gone(*args):
        provider._items.pop(args[-1])
        return real(*args)

    monkeypatch.setattr(provider, "create_branch", item_gone)
    response = _add(client, ids[SHOP], type="User Story", title="Lost link", branch=True)

    assert response.status_code == 201, response.text
    added = response.json()
    assert added["branch"] == {"name": f"feat/{added['id']}-lost-link", "repository": "webshop"}
    assert added["warnings"] == [work_item_add.BRANCH_NOT_LINKED.format(
        reason=f"Work item with ID {added['id']} does not exist.")]


@pytest.mark.postgres
def test_a_refused_create_is_409_with_the_trackers_message_and_makes_nothing(
        client, db, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    before = dict(_items(engine, SHOP))
    syncs = []
    monkeypatch.setattr(engine, "refresh_tracker_data",
                        lambda incremental=False: syncs.append(incremental))
    monkeypatch.setattr(engine.manager.clients[SHOP], "create_item",
                        lambda *args, **kwargs: (False, "TF401320: The Title field is wrong."))

    response = _add(client, ids[SHOP], type="User Story", title="Refused")

    assert (response.status_code, response.json()) == (
        409, {"detail": f"{TRACKER} says “TF401320: The Title field is wrong.”"})
    assert _items(engine, SHOP) == before and syncs == []


@pytest.mark.postgres
def test_the_add_writes_nothing_and_the_sync_it_starts_brings_the_item(client, db,
                                                                       monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    release, asked = threading.Event(), []
    fetch = engine.manager.get_epics_feature_df

    def held(**kwargs):  # the sync's fetch, in its worker thread
        asked.append(kwargs)
        release.wait(SYNC_SECONDS)
        return fetch(**kwargs)

    monkeypatch.setattr(engine.manager, "get_epics_feature_df", held)

    response = _add(client, ids[SHOP], type="User Story", title="Arrives by the sync",
                    parent=102, column="Active")
    assert response.status_code == 201, response.text
    wid = response.json()["id"]

    # The incremental sync runs from the answer on; the copy has nothing new yet.
    assert client.get("/api/tracker/sync").json()["running"] is True
    assert wid not in _cached_ids(db, SHOP)
    _until(lambda: asked)
    assert asked[0]["max_ids"] is not None  # incremental: from the watermarks
    assert client.post("/api/tracker/sync", json={"full": False}).json() == {
        "detail": routes_tracker.SYNC_RUNNING}

    release.set()
    _until(lambda: _settled(client))
    assert wid in _cached_ids(db, SHOP)
    detail = client.get(f"/api/work-items/{ids[SHOP]}/{wid}").json()
    assert (detail["title"], detail["column"], detail["parent"]["id"]) == (
        "Arrives by the sync", "Active", 102)
    assert routes_work_item_add.SYNCS_AFTER_ADD == set()


@pytest.mark.postgres
def test_the_values_must_be_ones_the_choices_offer(client, db, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    before = {c: dict(_items(engine, c)) for c in (SHOP, HELP)}
    syncs = []
    monkeypatch.setattr(engine, "refresh_tracker_data",
                        lambda incremental=False: syncs.append(incremental))
    story = {"type": "User Story", "title": "A story"}

    for customer, body, detail in (
            (SHOP, {**story, "project": HELPDESK},
             f"'{HELPDESK}' is not one of {SHOP}'s tracker projects"),
            (HELP, {"type": "Story", "title": "x", "project": WEBSHOP},
             f"'{WEBSHOP}' is not one of {HELP}'s tracker projects"),
            (SHOP, {**story, "type": "Issue"}, f"'Issue' is not a work item type of {WEBSHOP}"),
            (SHOP, {**story, "type": "User Story", "project": DATA_PLATFORM},
             f"'User Story' is not a work item type of {DATA_PLATFORM}"),
            (HELP, {"type": "Task", "title": "x"}, f"'Task' is not a work item type of {HELP}"),
            (SHOP, {**story, "state": "Doing"}, "'Doing' is not a state of User Story"),
            (SHOP, {"type": "Epic", "title": "x", "parent": 101}, "Epic items take no parent"),
            (SHOP, {**story, "parent": 104},  # a Task: not higher
             "#104 can't be the parent of a new User Story: it is not one of its choices"),
            (SHOP, {**story, "parent": 201},  # Data Platform's, not the Webshop's
             "#201 can't be the parent of a new User Story: it is not one of its choices"),
            (SHOP, {"type": "Task", "title": "x", "column": "Active"},
             "Task items have no board column of their own to start in"),
            (HELP, {"type": "Story", "title": "x", "column": "Done"},
             "Story items have no board column of their own to start in"),
            (SHOP, {**story, "column": "Doing"}, "'Doing' is not a board column of User Story"),
            (HELP, {"type": "Story", "title": "x", "branch": True},
             f"{TRACKER} has no git branches"),
            # Azure separates its tags with ";": one tag would arrive as two.
            (SHOP, {**story, "tags": ["Bug", "Front; end"]}, "A tag can't contain ;"),
            (HELP, {"type": "Story", "title": "x", "tags": ["a;b"]}, "A tag can't contain ;")):
        response = _add(client, ids[customer], **body)
        assert (response.status_code, response.json()) == (422, {"detail": detail}), body

    for body in ({**story, "title": " "}, {**story, "title": "x" * (MAX_TITLE_CHARS + 1)},
                 {"title": "No type"}, {**story, "type": ""}, {**story, "priority": 5},
                 {**story, "priority": 0}, {**story, "state": ""}, {**story, "column": ""},
                 {**story, "assignee": "x" * 256}, {**story, "tags": ["Bug", " "]},
                 {**story, "tags": "Bug"}, {**story, "tags": ["x"] * (MAX_TAGS + 1)},
                 {**story, "parent": 0}, {**story, "description": "x" * 1_000_001},
                 {**story, "sent_to": "someone"}):
        response = _add(client, ids[SHOP], **body)
        assert response.status_code == 422, body
        assert all("input" not in error for error in response.json()["detail"])
    assert _add(client, 0, **story).status_code == 422
    assert {c: _items(engine, c) for c in (SHOP, HELP)} == before and syncs == []


# ── Every route: 404, connecting, each user's own, sign-in and the switch ───


@pytest.mark.postgres
def test_an_unknown_or_disabled_customer_is_404_and_one_without_a_tracker_409(client, db):
    engine = _ready(client)
    ids = _ids(db)
    before = dict(_items(engine, HELP))

    for customer_id in (max(ids.values()) + 100, ids[HELP]):
        if customer_id == ids[HELP]:
            db.disable_customer(HELP)  # its connection still open
        for response in (client.get(NEW, params={"customer_id": customer_id}),
                         _add(client, customer_id, type="Story", title="x")):
            assert (response.status_code, response.json()) == (
                404, {"detail": routes_work_item_add.NO_SUCH_CUSTOMER})
    for response in (client.get(NEW, params={"customer_id": ids["Acme"]}),
                     _add(client, ids["Acme"], type="Story", title="x")):
        assert (response.status_code, response.json()) == (409, {"detail": "Acme has no tracker"})
    assert _items(engine, HELP) == before
    assert client.get(NEW, params={"customer_id": 0}).status_code == 422


@pytest.mark.postgres
def test_while_the_trackers_connect_nothing_waits(client, db, slow_connect):
    ids = _ids(db)

    assert _new(client) == {"state": "connecting", "customers": [], "choices": None}
    for response in (client.get(NEW, params={"customer_id": ids[SHOP]}),
                     _add(client, ids[SHOP], type="User Story", title="x")):
        assert (response.status_code, response.json()) == (
            409, {"detail": f"Connecting to {TRACKER}…"})
    assert 1 in core_app._tracker_background_starts  # started, never waited for

    slow_connect.set()
    _ready(client)
    assert _add(client, ids[SHOP], type="User Story", title="x").status_code == 201


@pytest.mark.postgres
def test_when_the_trackers_could_not_connect_every_route_says_so(client, db, rejected_token):
    ids = _ids(db)
    assert client.get("/api/tracker/sync").json()["state"] == "connecting"
    started = core_app._tracker_background_starts[1]
    _until(started.done)

    assert _new(client) == {"state": "not_connected", "customers": [], "choices": None}
    for response in (client.get(NEW, params={"customer_id": ids[SHOP]}),
                     _add(client, ids[SHOP], type="User Story", title="x")):
        assert (response.status_code, response.json()) == (
            409, {"detail": f"Not connected to {TRACKER}"})
    assert core_app._tracker_background_starts[1] is started  # nothing started meanwhile


@pytest.mark.postgres
def test_another_users_customer_is_404(client, db, app_db, tmp_path, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    before = dict(_items(engine, SHOP))

    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())
    ada = {ACCESS_HEADER: token(sub=ADA)}
    assert _new(client, ada) == {"state": "none", "customers": [], "choices": None}
    for response in (client.get(NEW, params={"customer_id": ids[SHOP]}, headers=ada),
                     _add(client, ids[SHOP], ada, type="User Story", title="Ada's")):
        assert (response.status_code, response.json()) == (
            404, {"detail": routes_work_item_add.NO_SUCH_CUSTOMER})

    # Her own customer on her own Demo board: her own engine, never user 1's.
    layer = _data_layer(_user_key(app_db, ADA), tmp_path)
    layer.insert_tracker(TRACKER, "demo", org_url=DEMO_ORG, pat_token="no token needed")
    layer.insert_customer("Ada's shop", "2025-01-01", 1000, tracker_name=TRACKER,
                          tracker_project=WEBSHOP)
    _ready(client, ada)
    hers = _ids(layer)["Ada's shop"]
    assert [c["customer"] for c in _new(client, ada)["customers"]] == ["Ada's shop"]
    # Her contacts list has no entry for it: user 1's never shows.
    assert _new(client, ada, customer_id=hers)["choices"]["assignees"] == []
    assert _add(client, hers, ada, type="User Story", title="Ada's").status_code == 201

    monkeypatch.setattr(auth, "_config", AuthConfig())  # user 1 again: theirs as before
    assert _items(engine, SHOP) == before
    _until(lambda: not routes_work_item_add.SYNCS_AFTER_ADD)


@pytest.mark.postgres
def test_a_cross_site_add_is_refused(client, db):
    engine = _ready(client)
    ids = _ids(db)
    before = dict(_items(engine, SHOP))

    for site in ({"Sec-Fetch-Site": "cross-site"}, {"Origin": "https://evil.example"}):
        response = _add(client, ids[SHOP], site, type="User Story", title="x")
        assert (response.status_code, response.json()) == (
            403, {"error": "cross-site request refused"})
    assert _items(engine, SHOP) == before


def _every_route(client, headers=None) -> list:
    return [client.get(NEW, headers=headers),
            client.get(NEW, params={"customer_id": 1}, headers=headers),
            _add(client, 1, headers, type="User Story", title="x")]


def test_the_add_routes_need_a_sign_in(client, hosted):
    for response in _every_route(client):
        assert (response.status_code, response.json()) == (401, {"detail": "Not signed in"})
    assert core_app._tracker_background_starts == {}


def test_with_the_switch_off_there_are_no_add_routes(monkeypatch):
    monkeypatch.delenv(api.SWITCH, raising=False)
    app = _App()
    main.install_routes(app)
    off = TestClient(app)

    for response in _every_route(off):
        assert response.status_code == 404


def test_the_router_has_its_two_paths_and_no_two_segment_one():
    """FastAPI takes the first path that matches: a /work-items/<a>/<b> path
    of anyone's but the item router's would be read as {customer_id}/
    {item_id} (spec D7's note)."""
    assert {(route.path, *route.methods) for route in routes_work_item_add.router.routes} == {
        ("/work-items/new", "GET"), ("/work-items", "POST")}
    item = "/api/work-items/{customer_id}/{item_id}"
    for route in api_router().routes:
        rest = route.path.removeprefix("/api/work-items/")
        if rest != route.path and not route.path.startswith(item):
            assert "/" not in rest, route.path


# ── The plain module: options and check, without the app ────────────────────


def test_check_takes_what_options_offers_and_refuses_anything_else():
    caps = work_item_add.TrackerCapabilities(branches=False)
    choices = work_item_add.Choices(
        customer="C", tracker="T", projects=("P", "Q"), project="P",
        types=("Epic", "Story"), preferred="Story", type="Story", states=("New", "Done"),
        columns=("Doing",), status_is_column=False, takes_parent=True,
        parents=(work_item_add.ParentChoice(7, "Epic", "Big"),), shows_source=True,
        contacts=work_item_settings.Contacts(), tags=(), defaults=work_item_add.Defaults(),
        template="", placeholders=(), capabilities=caps, repository=None)

    work_item_add.check(choices, {"type": "Story", "title": "t", "project": "P",
                                  "state": "Done", "parent": 7, "column": "Doing"})
    work_item_add.check(choices, {"type": "Story", "title": "t", "state": "", "column": ""})
    for values, detail in (
            ({"project": "R"}, "'R' is not one of C's tracker projects"),
            ({"type": "Task"}, "'Task' is not a work item type of P"),
            ({"state": "Gone"}, "'Gone' is not a state of Story"),
            ({"parent": 8}, "#8 can't be the parent of a new Story: it is not one of its choices"),
            ({"column": "Done"}, "'Done' is not a board column of Story"),
            ({"branch": True}, "T has no git branches"),
            ({"tags": ["Bug", "x;y"]}, "A tag can't contain ;"),
            ({"colour": "red"}, "Not a work item's value: colour")):
        with pytest.raises(ValueError, match="^" + detail.replace("(", r"\(")
                                             .replace(")", r"\)") + "$"):
            work_item_add.check(choices, {"type": "Story", "title": "t", **values})
