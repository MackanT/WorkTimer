"""Characterisation tests: the entity dialogs' data sources (add_data.py —
customers, projects, trackers, bonus), pinned as they behave in 5.1.x now that
they live in the data layer.

Part of the Postgres-port oracle (docs/v6_implementation.md, Phase 0.2).
Everything goes through public ``Database`` methods — no SQL in this file.

Two pinned quirks are reviewed diffs on Postgres (Phase 2):
``test_customer_dropdown_order`` and ``test_disabled_project_with_a_name_in_use``.
One is a reviewed diff of 6.6.0 (spec next-ui-build-2 decision 36): a project
name the customer has is refused, in the data layer and on the Add project
form (``test_a_project_name_the_customer_has_is_refused``, and the page test
at the end). Since 6.12.0 (spec next-ui-build-8 D3) the Update customer and
Update tracker forms carry a renamed one's contacts and form defaults to the
new name in the user's own files (the last page test).
"""

import asyncio
import logging

import pandas as pd
import pytest
from nicegui import ui
from nicegui.storage import Storage
from nicegui.testing.user_interaction import UserInteraction

from _smoke import REAL_STORAGE, app_url, page_built  # noqa: F401
from src.pages import root

pytestmark = pytest.mark.postgres


def _values(df, *cols):
    return [tuple(r) for r in df[list(cols)].itertuples(index=False)]


# ── customers ───────────────────────────────────────────────────────────────


def test_customer_dropdown_order(db):
    """REVIEWED DIFF (Phase 2) — decided: the Time Tracker's order.

    5.x's (SQLite) query had no ORDER BY, so dropdowns showed its row order:
    creation order, except that a wage change created a new row and moved
    that customer to the end. Postgres guarantees no order, so the port uses
    the user's sort order, then the name — unchanged by a raise."""
    for name in ["Charlie", "Alpha", "Bravo", "Delta"]:
        db.insert_customer(name, "2026-01-01", 1000)
    db.disable_customer("Delta")
    assert db.get_current_customer_names()["customer_name"].tolist() == [
        "Alpha", "Bravo", "Charlie"]

    db.insert_customer("Charlie", "2026-09-01", 1200)  # raise: a new wage period

    assert db.get_current_customer_names()["customer_name"].tolist() == [
        "Alpha", "Bravo", "Charlie"]


def test_current_customer_details_for_the_update_dialog(db):
    db.insert_tracker("Ops DevOps", "devops", org_url="https://dev.azure.com/ops", pat_token="pat")
    db.insert_customer("Acme", "2026-01-01", 1000, tracker_name="Ops DevOps",
                       tracker_project="Platform", expected_work_pct=40, color="#123456")
    db.insert_customer("Beta", "2026-01-01", 800)  # no tracker

    rows = {r["customer_name"]: r for r in db.get_current_customer_details().to_dict("records")}

    assert rows["Acme"]["tracker_name"] == "Ops DevOps"
    assert rows["Acme"]["tracker_project"] == "Platform"
    assert rows["Acme"]["expected_work_pct"] == 40
    assert rows["Acme"]["color"] == "#123456"
    assert rows["Beta"]["tracker_name"] is None


def test_disabled_customers_offered_for_re_enable(db):
    db.insert_customer("Acme", "2026-01-01", 1000)
    db.insert_customer("Acme", "2026-09-01", 1200)  # old version disabled by the raise
    db.insert_customer("Beta", "2026-01-01", 800)
    db.disable_customer("Beta")

    names = db.get_disabled_customer_names()["customer_name"].tolist()

    # Acme's superseded version is not a candidate — Acme is still current.
    assert names == ["Beta"]


# ── projects ────────────────────────────────────────────────────────────────


def test_enabled_projects_with_their_customer_and_work_item(db):
    db.insert_customer("Acme", "2026-01-01", 1000)
    db.insert_project("Acme", "Build", git_id=101)
    db.insert_project("Acme", "Old")
    db.disable_project("Acme", "Old")

    df = db.get_current_projects_with_customer()

    assert _values(df, "project_name", "customer_name") == [("Build", "Acme")]
    assert df["git_id"].tolist() == [101]
    assert db.get_current_project_names()["project_name"].tolist() == ["Build"]


def test_disabled_projects_offered_for_re_enable(db):
    db.insert_customer("Acme", "2026-01-01", 1000)
    db.insert_project("Acme", "Build")
    db.insert_project("Acme", "Old")
    db.disable_project("Acme", "Old")

    df = db.get_disabled_projects_with_customer()

    assert _values(df, "project_name", "customer_name") == [("Old", "Acme")]


def test_adding_a_project_says_whether_it_enabled_a_disabled_one(db):
    """A new name adds the project (False); a disabled project's name enables
    it again (True), with its own default work item."""
    db.insert_customer("Acme", "2026-01-01", 1000)

    assert db.insert_project("Acme", "Build", git_id=101) is False
    db.disable_project("Acme", "Build")
    assert db.insert_project("Acme", "Build", git_id=202) is True

    df = db.get_current_projects_with_customer()
    assert _values(df, "project_name", "customer_name", "git_id") == [("Build", "Acme", 101)]
    assert db.get_disabled_projects_with_customer().empty


def test_a_project_name_the_customer_has_is_refused(db):
    """REVIEWED DIFF (6.6.0, spec next-ui-build-2 decision 36) — a bug fixed.

    Adding a name the customer has enabled logged a warning and changed
    nothing, while Data Input said "added!"; now it raises, and the form
    shows the error. Another customer's project of that name is no conflict."""
    db.insert_customer("Acme", "2026-01-01", 1000)
    db.insert_customer("Beta", "2026-01-01", 800)
    db.insert_project("Acme", "Build", git_id=101)

    with pytest.raises(ValueError, match="^Build already exists$"):
        db.insert_project("Acme", "Build", git_id=202)

    assert db.insert_project("Beta", "Build") is False
    df = db.get_current_projects_with_customer()
    assert sorted(_values(df, "customer_name", "git_id")) == [("Acme", 101), ("Beta", 0)]


def test_disabled_project_with_a_name_in_use(db):
    """REVIEWED DIFF (Phase 2) — a 5.x (SQLite) bug, fixed on Postgres.

    5.x's re-enable candidates excluded any project whose *name* was enabled
    anywhere, so Beta's disabled "Build" could not be re-enabled from the
    dialog while Acme had an enabled "Build". Postgres goes by the project.
    """
    db.insert_customer("Acme", "2026-01-01", 1000)
    db.insert_customer("Beta", "2026-01-01", 800)
    db.insert_project("Acme", "Build")
    db.insert_project("Beta", "Build")
    db.disable_project("Beta", "Build")

    candidates = _values(db.get_disabled_projects_with_customer(), "project_name", "customer_name")
    assert candidates == [("Build", "Beta")]


# ── trackers ────────────────────────────────────────────────────────────────


def test_trackers_by_name_with_credentials_as_stored(db):
    db.insert_tracker("Zeta DevOps", "devops", org_url="https://dev.azure.com/zeta",
                      pat_token="pat-zeta", token_expires="2027-01-31")
    db.insert_tracker("Alpha Jira", "jira", jira_site="https://alpha.atlassian.net",
                      jira_email="me@example.com", jira_api_token="tok")

    assert db.get_tracker_names()["tracker_name"].tolist() == ["Alpha Jira", "Zeta DevOps"]

    rows = db.get_trackers().to_dict("records")
    assert [r["tracker_name"] for r in rows] == ["Alpha Jira", "Zeta DevOps"]
    jira, devops = rows
    assert (jira["integration_type"], jira["org_url"]) == ("jira", "https://alpha.atlassian.net")
    assert (devops["integration_type"], devops["org_url"]) == ("devops", "https://dev.azure.com/zeta")
    assert devops["token_expires"] == "2027-01-31"
    # Credentials come back encrypted, never in plaintext.
    assert all(r["pat_token"].startswith("enc:") for r in rows)
    assert pd.isna(jira["token_expires"])


# ── the Add project form (Data Input), on a page ────────────────────────────


@pytest.fixture
def app_on_pg(app_url, tmp_path_factory, monkeypatch):
    """The app on tests/_smoke.py's seeded database (Acme with Build and
    Support), offline, as user 1. Listed before `user`, so it runs before
    NiceGUI's fixtures reset storage."""
    from src.core import app as core_app
    from src.services import update_checker

    assert Storage.path.resolve() != REAL_STORAGE
    monkeypatch.setenv("DATABASE_URL", app_url)
    monkeypatch.setenv("DB_NAME", str(tmp_path_factory.mktemp("data") / "worktimer.db"))
    monkeypatch.setattr(core_app, "_config_loaders", {})
    monkeypatch.setattr(update_checker, "_fetch_latest_blocking", update_checker._current_version)

    async def offline(self):
        return False

    monkeypatch.setattr(core_app.AppCore, "_check_internet", offline)


@pytest.mark.module_under_test(root)
@pytest.mark.asyncio(loop_scope="module")
async def test_the_add_project_form_shows_the_refusal(app_on_pg, user, caplog):
    """Data Input's Add project with the name of one of the customer's
    projects shows "Error: Build already exists" (decision 36), not "project
    Build added!"."""
    from src.core import app as core_app
    from src.pages.add_data import open_entity_dialog

    await user.open("/time")  # not "/": its redirect builds the page in a second client
    await page_built()
    core = core_app._app_cores[user.client.id]
    with user.client:
        await open_entity_dialog(core, "project", "add", presets={"customer_name": "Acme"})
        panel = next(e for e in user.client.elements.values()
                     if isinstance(e, ui.tab_panel) and e.props.get("name") == "add")
        [name] = [e for e in panel.descendants()
                  if isinstance(e, ui.input) and e.props.get("label") == "Project Name"]
        [add] = [e for e in panel.descendants() if isinstance(e, ui.button) and e.text == "Add"]
        name.value = "Build"
    UserInteraction(user, {add}, None).click()

    await user.should_see("Error: Build already exists", retries=50)
    await user.should_not_see("project Build added!")
    # The form also logs the refusal at ERROR, which reaches caplog whenever
    # the app's logger propagates (after other tests have set logging up).
    # The user fixture fails a test on any ERROR log: this one is expected.
    for record in [r for r in caplog.records if r.levelno >= logging.ERROR
                   and r.getMessage().endswith("Error in add project: Build already exists")]:
        caplog.records.remove(record)


# ── Renames carry their settings (spec next-ui-build-8 D3), on a page ───────


@pytest.fixture
def own_settings(app_on_pg, tmp_path, monkeypatch):
    """User 1's settings files in tmp_path, not the checkout's config/: set
    before the page's loader is made (app_on_pg forgot the loaders)."""
    monkeypatch.setenv("WORKTIMER_SETTINGS_DIR", str(tmp_path / "settings"))


async def _until(condition, what: str) -> None:
    for _ in range(100):
        if condition():
            return
        await asyncio.sleep(0.05)
    raise AssertionError(f"never {what}")


@pytest.mark.module_under_test(root)
@pytest.mark.asyncio(loop_scope="module")
async def test_niceguis_renames_carry_the_contacts_and_the_form_defaults(
        app_on_pg, own_settings, user, app_url, tmp_path, caplog):
    """Data Input's Update customer and Update tracker: after a rename the
    customer's contacts, assignees and default assignee, and the tracker's
    form defaults, are the new name's in the user's own files; a refused
    rename moves nothing. Its own customers and tracker: the seed is the
    module's."""
    from src import work_item_settings as wis
    from src.core import app as core_app
    from src.pages.add_data import open_entity_dialog
    from src.pg_connection import PgConfig, Pools
    from src.pg_database import PgDatabase

    pools = Pools(PgConfig(app_url), max_size=1)
    db = PgDatabase(pools, logging.getLogger("smoke.seed"), secrets_dir=str(tmp_path))
    db.insert_tracker("Rename Board", "devops", org_url="rename")
    db.insert_customer("Rename AB", "2026-01-01", 1000)
    db.insert_customer("Taken AB", "2026-01-01", 1000)
    pools.close()
    loader = core_app.get_config_loader(1)  # the page's: the same, shared
    assert loader.user_folder == tmp_path / "settings"
    wis.add_person(loader, "Rename AB", "contacts", "Ada")
    wis.add_person(loader, "Rename AB", "assignees", "ada@rename.test")
    wis.set_default_assignee(loader, "Rename AB", "ada@rename.test")
    wis.save_form_defaults(loader, "Rename Board", "*", {"priority": 3})
    wis.save_form_defaults(loader, "Rename Board", "Bug", {"state": "New"})
    contacts, defaults = wis.customer_contacts(loader, "Rename AB"), wis.read_form_defaults(loader)

    await user.open("/time")  # not "/": its redirect builds the page in a second client
    await page_built()
    core = core_app._app_cores[user.client.id]
    assert core.config_loader is loader

    async def update_form(entity: str, name: str):
        """The entity's Update tab opened on `name`: its New Name input, once
        filled with the name, and its Update button."""
        with user.client:
            await open_entity_dialog(core, entity, "update", presets={f"{entity}_name": name})
            panel = max((e for e in user.client.elements.values()
                         if isinstance(e, ui.tab_panel) and e.props.get("name") == "update"),
                        key=lambda e: e.id)
            [new_name] = [e for e in panel.descendants()
                          if isinstance(e, ui.input) and e.props.get("label") == "New Name"]
            [update] = [e for e in panel.descendants()
                        if isinstance(e, ui.button) and e.text == "Update"]
        await _until(lambda: new_name.value == name, f"showed {name} as its new name")
        return new_name, update

    # A customer: a refused rename first (another customer's name), then one that is done.
    new_name, update = await update_form("customer", "Rename AB")
    with user.client:
        new_name.value = "Taken AB"
    UserInteraction(user, {update}, None).click()
    await user.should_see("Error:", retries=50)
    assert wis.customer_contacts(loader, "Rename AB") == contacts
    assert wis.customer_contacts(loader, "Taken AB") == wis.Contacts()
    with user.client:
        new_name.value = "Renamed AB"
    UserInteraction(user, {update}, None).click()
    await user.should_see("customer Rename AB updated!", retries=50)
    await _until(lambda: wis.customer_contacts(loader, "Renamed AB") == contacts,
                 "moved the contacts")
    assert wis.customer_contacts(loader, "Rename AB") == wis.Contacts()
    assert loader.get("devops_contacts").customers["Renamed AB"].default_assignee == (
        "ada@rename.test")

    # A tracker.
    new_name, update = await update_form("tracker", "Rename Board")
    with user.client:
        new_name.value = "Renamed Board"
    UserInteraction(user, {update}, None).click()
    await user.should_see("tracker Rename Board updated!", retries=50)
    await _until(lambda: wis.read_form_defaults(loader) == {
        "Renamed Board": defaults["Rename Board"]}, "moved the form defaults")

    # The refused rename logged its error at ERROR, which the user fixture
    # fails a test on: this one is expected.
    for record in [r for r in caplog.records if r.levelno >= logging.ERROR
                   and r.getMessage().startswith("Error in update customer: ")]:
        caplog.records.remove(record)
