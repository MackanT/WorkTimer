"""The branch API (spec next-ui-build-8 D8, ticket 08): GET and POST
/api/work-items/{customer_id}/{item_id}/branches (an item's repositories with
their branches and the suggested name; making a branch linked to it), and
src/work_item_branches.py behind them; and the update drawer's detail
telling whether the item's tracker makes branches (WorkItemDetail.branches).

With the Demo tracker (WORKTIMER_DEMO=1), as the seed sets it up: user 1's
Demo Webshop on both its projects (Webshop on Agile, main, with the
repositories "webshop" and "webshop-infra", each with main and develop; Data
Platform with none) and Demo Helpdesk on the Jira-like Demo, which has no
branches; Acme has no tracker. User 1's form defaults hold a branch template
for the Demo board's User Stories. The app as main.py puts it together, on a
throwaway database of the dev Postgres, inside one TestClient session so the
engine the API starts keeps connecting and syncing in the background between
requests. Each test has its own engine, so its own Demo branches.
"""

import asyncio
import contextlib
import logging
import threading
import time

import psycopg
import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, CONFIG, token, verifier
from src import api, auth, work_item_branches, work_item_settings
from src import globals as wt_globals
from src.api import routes_tracker, routes_work_items
from src.api.models import MAX_FIELD_CHARS
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.trackers.azure import AzureDevOpsProvider
from src.trackers.demo import (DATA_PLATFORM, HELPDESK, WEBSHOP, DemoJiraProvider,
                               DemoProvider)
from src.trackers.jira import JiraProvider

SYNC_SECONDS = 15
DEMO_ORG = "https://demo.invalid"
TRACKER = "Demo board"
SHOP, HELP = "Demo Webshop", "Demo Helpdesk"

# The Webshop's repositories as the Demo lists them, the one named like the project first.
WEBSHOP_REPOS = [
    {"id": "demo-repo-webshop", "name": "webshop", "default_branch": "main",
     "branches": ["main", "develop"]},
    {"id": "demo-repo-webshop-infra", "name": "webshop-infra", "default_branch": "main",
     "branches": ["main", "develop"]},
]
STORY = 103  # "Show the order summary beside the payment form", a Webshop User Story
FEATURE = 102  # "One-page checkout"
ISSUE = 202  # "Load the daily orders into the warehouse", in Data Platform
LINKED = "Branch '{name}' created and linked"

FORM_DEFAULTS = """\
trackers:
  "Demo board":
    "*":
      branch_template: "work/{{id}}"
    "User Story":
      branch_template: "feat/{{id}}-{{title}}"
"""


def _quiet(name="test.api_work_item_branches") -> logging.Logger:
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
    start lock, pause, background start or sync left from another test. One
    TestClient session: the engine's start and syncs run on in its loop."""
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
    folder (and its token key) and user 1's settings in tmp_path, with their
    form defaults (FORM_DEFAULTS). Yields the admin conninfo."""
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
    (tmp_path / "settings").mkdir()
    _defaults_file(tmp_path).write_text(FORM_DEFAULTS, encoding="utf-8")
    yield pg_schema_db
    for key in [k for k in wt_globals._shared_databases if k[0] == url]:
        wt_globals._shared_databases.pop(key)
    if url in wt_globals._shared_pools:
        wt_globals._shared_pools.pop(url).close()


def _defaults_file(tmp_path):
    """User 1's form defaults: in the settings folder."""
    return tmp_path / "settings" / work_item_settings.FORM_DEFAULTS_FILE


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


def _ready(client, headers=None):
    """The user's tracker engine, once their trackers are connected and
    nothing syncs any more (the sync status polled as the page polls it)."""
    def settled():
        status = client.get("/api/tracker/sync", headers=headers).json()
        return status["state"] != "connecting" and not status["running"]

    _until(settled)
    assert client.get("/api/tracker/sync", headers=headers).json()["state"] == "ready"
    return core_app.get_tracker_engine(1)


def _ids(layer) -> dict:
    return {c.customer_name: c.customer_id for c in layer.get_customer_list()}


def _url(customer_id, wid) -> str:
    return f"/api/work-items/{customer_id}/{wid}/branches"


def _branches(client, customer_id, wid, headers=None) -> dict:
    response = client.get(_url(customer_id, wid), headers=headers)
    assert response.status_code == 200, response.text
    return response.json()


def _make(client, customer_id, wid, headers=None, **body):
    body = {"repository": "demo-repo-webshop", "name": "feat/x", "source": "main", **body}
    return client.post(_url(customer_id, wid), json=body, headers=headers)


def _provider(engine, customer):
    return engine.manager.clients[customer]


def _linked(engine, customer, wid) -> list:
    """The branches the tracker links to the item."""
    return _provider(engine, customer)._items[wid]["branches"]


def _repo_branches(engine, name) -> list:
    """A Webshop repository's branches, as the tracker holds them."""
    repos = _provider(engine, SHOP)._repositories[WEBSHOP]
    return next(r for r in repos if r["name"] == name)["branches"]


def _spy(engine, monkeypatch) -> list:
    """The branches the Webshop's tracker is asked to make, as their arguments."""
    calls = []
    provider = _provider(engine, SHOP)
    real = provider.create_branch

    def record(*args):
        calls.append(args)
        return real(*args)

    monkeypatch.setattr(provider, "create_branch", record)
    return calls


def _user_key(app_db, sub: str) -> int:
    with psycopg.connect(app_db) as admin:
        [(key,)] = admin.execute("select key_user from users where bk_user = %s",
                                 (sub,)).fetchall()
    return key


# ── GET …/branches ──────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_a_webshop_storys_repositories_and_its_suggested_name(client, db):
    _ready(client)
    ids = _ids(db)

    assert _branches(client, ids[SHOP], STORY) == {
        "repositories": WEBSHOP_REPOS,
        # The User Story's own template among the form defaults, filled in.
        "suggested": "feat/103-show-the-order-summary-beside-the-paymen",
        "message": None,
    }
    # A type without its own template takes "All types"'.
    assert _branches(client, ids[SHOP], FEATURE)["suggested"] == "work/102"


@pytest.mark.postgres
def test_without_a_template_the_name_is_type_id_and_slug(client, db, tmp_path):
    _ready(client)
    ids = _ids(db)
    _defaults_file(tmp_path).unlink()  # read from disk every time

    assert _branches(client, ids[SHOP], STORY)["suggested"] == (
        "story/103-show-the-order-summary-beside-the-paymen")
    assert _branches(client, ids[SHOP], FEATURE)["suggested"] == "feature/102-one-page-checkout"


@pytest.mark.postgres
def test_a_project_without_repositories_says_why(client, db):
    _ready(client)
    ids = _ids(db)

    assert _branches(client, ids[SHOP], ISSUE) == {
        "repositories": [],
        "suggested": "work/202",  # an Issue: "All types"' template
        "message": "No repositories found — the token may lack Code (Read & Write) scope",
    }


@pytest.mark.postgres
def test_the_default_branch_comes_first_and_alone_where_none_are_listed(client, db,
                                                                        monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    provider = _provider(engine, SHOP)
    infra = provider._repositories[WEBSHOP][1]
    infra["default_branch"] = "develop"
    _repo_branches(engine, "webshop")[:] = []  # an empty listing

    repos = _branches(client, ids[SHOP], STORY)["repositories"]
    assert repos == [
        {"id": "demo-repo-webshop", "name": "webshop", "default_branch": "main",
         "branches": ["main"]},
        {"id": "demo-repo-webshop-infra", "name": "webshop-infra",
         "default_branch": "develop", "branches": ["develop", "main"]},
    ]

    # A listing that raises: the default alone, and the rest still answered.
    real = provider.list_branches

    def broken(repo_id, project=None):
        if repo_id == "demo-repo-webshop-infra":
            raise ConnectionError("no answer")
        return real(repo_id, project)

    monkeypatch.setattr(provider, "list_branches", broken)
    repos = _branches(client, ids[SHOP], STORY)["repositories"]
    assert [r["branches"] for r in repos] == [["main"], ["develop"]]


@pytest.mark.postgres
def test_a_tracker_that_cannot_list_its_repositories_is_409(client, db, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)

    def broken(project=None):
        raise ConnectionError("no answer")

    monkeypatch.setattr(_provider(engine, SHOP), "list_repositories", broken)
    response = client.get(_url(ids[SHOP], STORY))
    assert (response.status_code, response.json()) == (
        409, {"detail": f"Could not reach {TRACKER}: no answer"})


# ── POST …/branches ─────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_a_branch_is_made_from_the_source_and_linked(client, db, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    calls = _spy(engine, monkeypatch)

    response = _make(client, ids[SHOP], STORY, repository="demo-repo-webshop-infra",
                     name="  /feat/103-summary/ ", source="develop")

    assert response.status_code == 201, response.text
    assert response.json() == {"name": "feat/103-summary", "repository": "webshop-infra",
                               "warning": None,
                               "message": LINKED.format(name="feat/103-summary")}
    assert calls == [("demo-repo-webshop-infra", "demo-project-webshop", "feat/103-summary",
                      "develop", STORY)]
    assert _linked(engine, SHOP, STORY) == [{"repository": "webshop-infra",
                                             "branch": "feat/103-summary"}]
    # It is one of the repository's branches now, offered as a source.
    infra = _branches(client, ids[SHOP], STORY)["repositories"][1]
    assert infra["branches"] == ["main", "develop", "feat/103-summary"]


@pytest.mark.postgres
def test_a_refusal_is_409_with_the_trackers_message(client, db):
    engine = _ready(client)
    ids = _ids(db)

    for body, said in (
            ({"name": "Main"},
             "Branch create refused: a branch named 'Main' already exists in webshop"),
            ({"source": "nope"}, "Source branch 'nope' not found")):
        response = _make(client, ids[SHOP], STORY, **body)
        assert (response.status_code, response.json()) == (
            409, {"detail": f"{TRACKER} says “{said}”"}), body
    assert _linked(engine, SHOP, STORY) == []
    assert _repo_branches(engine, "webshop") == ["main", "develop"]


@pytest.mark.postgres
def test_a_branch_made_but_not_linked_answers_201_with_a_warning(client, db, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    unlinked = (f"Branch 'feat/x' created, but linking it to #{STORY} failed: "
                "TF401019: the item is locked")
    monkeypatch.setattr(_provider(engine, SHOP), "create_branch",
                        lambda *args: (True, unlinked))

    response = _make(client, ids[SHOP], STORY)

    assert response.status_code == 201, response.text
    assert response.json() == {"name": "feat/x", "repository": "webshop", "warning": unlinked,
                               "message": unlinked}


@pytest.mark.postgres
def test_a_repository_that_is_not_the_items_projects_is_422(client, db, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    calls = _spy(engine, monkeypatch)

    for customer, wid, repository in ((SHOP, STORY, "demo-repo-nope"),
                                      (SHOP, ISSUE, "demo-repo-webshop")):  # Data Platform's
        response = _make(client, ids[customer], wid, repository=repository)
        assert (response.status_code, response.json()) == (
            422, {"detail": f"'{repository}' is not a repository of #{wid}'s project"})
    assert calls == []


@pytest.mark.postgres
def test_a_body_that_fails_validation_is_422_and_makes_nothing(client, db, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    calls = _spy(engine, monkeypatch)

    for body in ({"name": " "}, {"name": "x" * (MAX_FIELD_CHARS + 1)}, {"source": ""},
                 {"repository": ""}, {"name": None}, {"name": "x", "linked_to": 5}):
        response = _make(client, ids[SHOP], STORY, **body)
        assert response.status_code == 422, body
        assert all("input" not in error for error in response.json()["detail"])
    response = client.post(_url(ids[SHOP], STORY), json={"name": "x", "source": "main"})
    assert response.status_code == 422
    # Only a "/" around it: no name left.
    response = _make(client, ids[SHOP], STORY, name="//")
    assert (response.status_code, response.json()) == (
        422, {"detail": work_item_branches.NO_NAME})
    assert calls == []


# ── The detail's `branches`: where "Create branch" shows ─────────────────────


@pytest.mark.postgres
def test_the_detail_says_whether_the_items_tracker_makes_branches(client, db):
    """Both Demo customers are kind demo: the capability tells them apart."""
    _ready(client)
    ids = _ids(db)

    for customer, wid, branches in ((SHOP, STORY, True),
                                    (SHOP, ISSUE, True),  # its project has no repositories
                                    (HELP, 102, False)):
        detail = client.get(f"/api/work-items/{ids[customer]}/{wid}").json()
        assert (detail["kind"], detail["branches"]) == ("demo", branches), (customer, wid)


@pytest.mark.postgres
def test_a_tracker_that_is_not_connected_offers_no_branches(client, helpdesk_down,
                                                            monkeypatch):
    _ready(client)
    ids = _ids(helpdesk_down)
    # As if the Helpdesk made branches: not connected, the drawer is read-only.
    monkeypatch.setattr(DemoJiraProvider, "capabilities", DemoProvider.capabilities)

    detail = client.get(f"/api/work-items/{ids[HELP]}/102").json()
    assert (detail["connected"], detail["branches"]) == (False, False)


def test_azure_devops_makes_branches_and_jira_does_not():
    """The detail's `branches` is the connected tracker's capability: Azure
    DevOps' (Azure Repos) on, Jira's off (its branches live outside its API),
    as NiceGUI's update dialog shows its branch button."""
    assert AzureDevOpsProvider.capabilities().branches is True
    assert JiraProvider.capabilities().branches is False


# ── A tracker without branches, and one that is not connected ───────────────


@pytest.mark.postgres
def test_the_helpdesk_has_no_branches(client, db, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    asked = []
    for method in ("list_repositories", "list_branches", "create_branch"):
        monkeypatch.setattr(_provider(engine, HELP), method,
                            lambda *args, _m=method, **kwargs: asked.append(_m))

    for response in (client.get(_url(ids[HELP], 102)), _make(client, ids[HELP], 102)):
        assert (response.status_code, response.json()) == (
            409, {"detail": f"{TRACKER} has no git branches"}), response.request.method
    assert asked == []  # the tracker is not called


@pytest.mark.postgres
def test_a_customer_whose_tracker_is_not_connected_is_409(client, helpdesk_down):
    _ready(client)
    ids = _ids(helpdesk_down)

    for response in (client.get(_url(ids[HELP], 102)), _make(client, ids[HELP], 102)):
        assert (response.status_code, response.json()) == (
            409, {"detail": f"Not connected to {TRACKER}"}), response.request.method


# ── Every route: 404, connecting, each user's own, sign-in and the switch ───


def _every_route(client, customer_id, wid, headers=None) -> list:
    return [client.get(_url(customer_id, wid), headers=headers),
            _make(client, customer_id, wid, headers)]


@pytest.mark.postgres
def test_an_unknown_customer_or_item_is_404(client, db):
    _ready(client)
    ids = _ids(db)

    for customer_id, wid, detail in (
            (max(ids.values()) + 100, STORY, routes_work_items.NO_SUCH_CUSTOMER),
            (ids["Acme"], STORY, routes_work_items.NO_SUCH_ITEM),  # no tracker
            (ids[SHOP], 999, routes_work_items.NO_SUCH_ITEM),
            (ids[HELP], 113, routes_work_items.NO_SUCH_ITEM)):  # the Webshop's, not its own
        for response in _every_route(client, customer_id, wid):
            assert (response.status_code, response.json()) == (404, {"detail": detail}), (
                customer_id, wid, response.request.method)
    assert client.get(_url(0, STORY)).status_code == 422


@pytest.mark.postgres
def test_a_disabled_customer_is_404(client, db):
    engine = _ready(client)
    ids = _ids(db)

    db.disable_customer(SHOP)  # its items still cached, its connection still open

    for response in _every_route(client, ids[SHOP], STORY):
        assert (response.status_code, response.json()) == (
            404, {"detail": routes_work_items.NO_SUCH_CUSTOMER}), response.request.method
    assert _linked(engine, SHOP, STORY) == []


@pytest.mark.postgres
def test_while_the_trackers_connect_nothing_waits(client, db, slow_connect):
    ids = _ids(db)

    for response in _every_route(client, ids[SHOP], STORY):
        assert (response.status_code, response.json()) == (
            409, {"detail": f"Connecting to {TRACKER}…"}), response.request.method
    assert 1 in core_app._tracker_background_starts  # started, never waited for

    slow_connect.set()
    _ready(client)
    assert _make(client, ids[SHOP], STORY).status_code == 201


@pytest.mark.postgres
def test_when_the_trackers_could_not_connect_every_route_says_so(client, db, rejected_token):
    ids = _ids(db)
    assert client.get("/api/tracker/sync").json()["state"] == "connecting"
    started = core_app._tracker_background_starts[1]
    _until(started.done)
    assert client.get("/api/tracker/sync").json()["state"] == "not_connected"

    for response in _every_route(client, ids[SHOP], STORY):
        assert (response.status_code, response.json()) == (
            409, {"detail": f"Not connected to {TRACKER}"}), response.request.method
    assert core_app._tracker_background_starts[1] is started  # nothing started meanwhile


@pytest.mark.postgres
def test_another_users_customer_is_404(client, db, app_db, tmp_path, monkeypatch):
    engine = _ready(client)
    ids = _ids(db)
    calls = _spy(engine, monkeypatch)

    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())
    ada = {ACCESS_HEADER: token(sub=ADA)}
    for response in _every_route(client, ids[SHOP], STORY, ada):
        assert (response.status_code, response.json()) == (
            404, {"detail": routes_work_items.NO_SUCH_CUSTOMER}), response.request.method

    # Her own customer on her own Demo board: her own engine and form defaults.
    layer = _data_layer(_user_key(app_db, ADA), tmp_path)
    layer.insert_tracker(TRACKER, "demo", org_url=DEMO_ORG, pat_token="no token needed")
    layer.insert_customer("Ada's shop", "2025-01-01", 1000, tracker_name=TRACKER,
                          tracker_project=WEBSHOP)
    _ready(client, ada)
    hers = _ids(layer)["Ada's shop"]
    # User 1's template never shows for her.
    assert _branches(client, hers, STORY, ada)["suggested"] == (
        "story/103-show-the-order-summary-beside-the-paymen")
    assert _make(client, hers, STORY, ada).status_code == 201

    monkeypatch.setattr(auth, "_config", AuthConfig())  # user 1 again: theirs as before
    assert calls == [] and _linked(engine, SHOP, STORY) == []
    assert "feat/x" not in _repo_branches(engine, "webshop")


@pytest.mark.postgres
def test_a_cross_site_branch_is_refused(client, db):
    engine = _ready(client)
    ids = _ids(db)

    for site in ({"Sec-Fetch-Site": "cross-site"}, {"Origin": "https://evil.example"}):
        response = _make(client, ids[SHOP], STORY, site)
        assert (response.status_code, response.json()) == (
            403, {"error": "cross-site request refused"})
    assert _linked(engine, SHOP, STORY) == []


def test_the_branch_routes_need_a_sign_in(client, hosted):
    for response in _every_route(client, 1, STORY):
        assert (response.status_code, response.json()) == (401, {"detail": "Not signed in"})
    assert core_app._tracker_background_starts == {}


def test_with_the_switch_off_there_are_no_branch_routes(monkeypatch):
    monkeypatch.delenv(api.SWITCH, raising=False)
    app = _App()
    main.install_routes(app)
    off = TestClient(app)

    for response in _every_route(off, 1, STORY):
        assert response.status_code == 404


def test_the_branch_routes_are_on_the_item_router():
    """No other router's path may have two segments under /work-items/
    (spec D7's note): the branch routes hang on the item router."""
    assert {(route.path, *route.methods) for route in routes_work_items.router.routes
            if route.path.endswith("/branches")} == {
        ("/work-items/{customer_id}/{item_id}/branches", "GET"),
        ("/work-items/{customer_id}/{item_id}/branches", "POST")}


# ── The plain module ────────────────────────────────────────────────────────


def test_not_linked_reads_the_clients_words():
    assert work_item_branches.not_linked(
        "Branch 'a/b' created, but linking it to #12 failed: boom\nmore") == "boom\nmore"
    for message in ("Branch 'a' created and linked", "", None,
                    "Created branch 'a' (linked to #12)"):
        assert work_item_branches.not_linked(message) is None, message
