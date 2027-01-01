"""The work-item settings both apps change (spec next-ui-build-8 D2; decision
57's Q13, Q15): src/work_item_settings.py reads the user's four files fresh
and changes one entry at a time, so two tabs (or a tab and the API) saving
different entries both survive, for each file: the form defaults, the
description templates, the contacts and the tags. Each change is written
atomically (beside the file, then moved over it) and reloads the loader's
cached copy, which NiceGUI's dialogs read. Removing the default assignee from
a customer's Assignees clears the default. A rename carries a tracker's form
defaults and a customer's contacts to the new name (D3), never over settings
the new name has of its own.

The loaders read a temp copy of config/, as tests/test_per_user_settings.py's
do: a write that went astray would land in the copy, never in the checkout.
"""

import logging
import os
import shutil
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml

from src import work_item_settings as wis
from src.config import DEFAULT_TAG_COLOR, ConfigLoader
from src.tracker_defaults import ALL_TYPES, load_tracker_defaults
from src.trackers.base import TrackerCapabilities

REPO_CONFIG = Path(__file__).resolve().parents[1] / "config"
TAGS_TEMPLATE = yaml.safe_load((REPO_CONFIG / "devops_tags.yml.template").read_text("utf-8"))
CONTACTS_TEMPLATE = yaml.safe_load(
    (REPO_CONFIG / "devops_contacts.yml.template").read_text("utf-8"))
USER_FILES = (wis.FORM_DEFAULTS_FILE, wis.TEMPLATES_FILE, wis.CONTACTS_FILE, wis.TAGS_FILE)


@pytest.fixture
def config(tmp_path, monkeypatch):
    """A copy of config/ (only what ships) as user 1's settings folder, data/
    beside it, and the working directory its parent."""
    folder = tmp_path / "app" / "config"
    shutil.copytree(REPO_CONFIG, folder)
    for written in USER_FILES:
        (folder / written).unlink(missing_ok=True)
    monkeypatch.setenv("DB_NAME", str(tmp_path / "data" / "worktimer.db"))
    monkeypatch.delenv("WORKTIMER_SETTINGS_DIR", raising=False)
    monkeypatch.chdir(folder.parent)
    return folder


@pytest.fixture
def loader(config):
    """User 2's loader, loaded as the app's are (get_config_loader): its
    files in data/users/2/config, created from the templates."""
    loader = ConfigLoader(str(config), user_key=2)
    loader.load_all()
    return loader


def _file(loader, name) -> dict:
    return yaml.safe_load(loader.user_path(name).read_text("utf-8"))


def _ui_templates(loader) -> dict:
    """The templates the loader's UI config gives the add form."""
    fields = loader.get_raw_dict("ui")["board_devops_forms"]["add"]["fields"]
    return next(f for f in fields if f.get("name") == "description_editor")["templates"]


def _shipped() -> dict:
    ui_yaml = yaml.safe_load((REPO_CONFIG / "config_ui.yml").read_text("utf-8"))
    fields = ui_yaml["board_devops_forms"]["add"]["fields"]
    return next(f for f in fields if f.get("name") == "description_editor")["templates"]


def test_the_files_are_the_users_own(loader, config):
    for name in USER_FILES:
        assert name in ConfigLoader.USER_FILES
        assert loader.user_path(name).parent == config.parent.parent / "data" / "users" / "2" / (
            "config")


# ── form defaults ───────────────────────────────────────────────────────────


def test_two_tabs_saving_form_defaults_both_survive(loader):
    tab_a = wis.read_form_defaults(loader)  # what a tab loaded as it opened
    assert tab_a == {}

    wis.save_form_defaults(loader, "Ops", "*", {"priority": 3})  # tab B
    wis.save_form_defaults(loader, "Ops", "Bug", {"state": "New"})  # tab A, later
    wis.save_form_defaults(loader, "Jira", None, {"source": " Teams "})

    assert wis.read_form_defaults(loader) == {
        "Ops": {"*": {"priority": 3}, "Bug": {"state": "New"}},
        "Jira": {"*": {"source": "Teams"}}}
    assert load_tracker_defaults(loader.user_folder) == wis.read_form_defaults(loader)


def test_a_form_defaults_entry_whose_values_are_all_empty_goes(loader):
    wis.save_form_defaults(loader, "Ops", "*", {"priority": 3})
    wis.save_form_defaults(loader, "Ops", "Bug", {"state": "New", "contact_person": "Ada"})
    wis.save_form_defaults(loader, "Jira", "*", {"source": "Teams"})

    saved = wis.save_form_defaults(loader, "Ops", "Bug", {
        "state": "", "priority": None, "contact_person": "   ", "branch_template": None})
    assert saved == {}
    assert wis.read_form_defaults(loader) == {"Ops": {"*": {"priority": 3}},
                                              "Jira": {"*": {"source": "Teams"}}}

    wis.save_form_defaults(loader, "Ops", "*", {})  # its last entry: the tracker goes
    assert _file(loader, wis.FORM_DEFAULTS_FILE) == {"trackers": {"Jira": {"*": {
        "source": "Teams"}}}}


def test_a_form_defaults_save_keeps_a_legacy_flat_entry_as_all_types(loader):
    path = loader.user_path(wis.FORM_DEFAULTS_FILE)
    path.write_text("note: kept\ntrackers:\n  Old:\n    state: New\n    priority: 1\n"
                    "  Other:\n    '*':\n      priority: 4\n", "utf-8")

    wis.save_form_defaults(loader, "Old", "Bug", {"priority": 2})

    assert _file(loader, wis.FORM_DEFAULTS_FILE) == {"note": "kept", "trackers": {
        "Old": {"*": {"state": "New", "priority": 1}, "Bug": {"priority": 2}},
        "Other": {"*": {"priority": 4}}}}


def test_a_form_default_that_is_no_field_is_refused_before_the_file_is_touched(loader):
    wis.save_form_defaults(loader, "Ops", "*", {"priority": 3})
    before = loader.user_path(wis.FORM_DEFAULTS_FILE).read_text("utf-8")

    with pytest.raises(ValueError, match="area_path"):
        wis.save_form_defaults(loader, "Ops", "*", {"area_path": "Ops\\Team"})
    with pytest.raises(ValueError):
        wis.save_form_defaults(loader, " ", "*", {"priority": 2})

    assert loader.user_path(wis.FORM_DEFAULTS_FILE).read_text("utf-8") == before


def test_a_file_that_is_not_yaml_is_refused_and_kept(loader):
    path = loader.user_path(wis.FORM_DEFAULTS_FILE)
    path.write_text("trackers: [not closed\n", "utf-8")

    assert wis.read_form_defaults(loader) == {}  # the form degrades to no defaults
    with pytest.raises(ValueError, match="not valid YAML"):
        wis.save_form_defaults(loader, "Ops", "*", {"priority": 3})

    assert path.read_text("utf-8") == "trackers: [not closed\n"


def _counting_writes(monkeypatch) -> list:
    """Each path the module writes from now on."""
    written = []
    write = wis._write

    def counted(path, how):
        written.append(path)
        write(path, how)

    monkeypatch.setattr(wis, "_write", counted)
    return written


def test_two_tabs_updating_one_entry_keep_each_others_fields(loader):
    """The API's PUT (spec D21 Q21): a field left out keeps what the file
    has, so a State saved in one tab survives a Priority saved in another."""
    wis.save_form_defaults(loader, "Ops", "*", {"priority": 3})

    assert wis.update_form_defaults(loader, "Ops", "Bug", {"state": " New "}) == {
        "state": "New"}  # tab A
    assert wis.update_form_defaults(loader, "Ops", "Bug", {"priority": 2}) == {
        "state": "New", "priority": 2}  # tab B, which never saw tab A's State

    assert wis.read_form_defaults(loader) == {"Ops": {"*": {"priority": 3},
                                                      "Bug": {"state": "New", "priority": 2}}}


def test_an_update_clears_a_field_given_as_none_or_empty_and_an_empty_entry_goes(loader):
    wis.save_form_defaults(loader, "Ops", "*", {"priority": 3})
    wis.save_form_defaults(loader, "Ops", "Bug", {"state": "New", "priority": 2,
                                                   "source": "Teams"})
    wis.save_form_defaults(loader, "Jira", "*", {"source": "Email"})

    saved = wis.update_form_defaults(loader, "Ops", "Bug", {
        "state": None, "source": "  ", "contact_person": " Ada "})
    assert saved == {"priority": 2, "contact_person": "Ada"}  # the whole entry as saved

    # With no field left the entry goes; a tracker's last entry takes the tracker with it.
    assert wis.update_form_defaults(loader, "Ops", "Bug", {"priority": None,
                                                           "contact_person": ""}) == {}
    assert wis.read_form_defaults(loader) == {"Ops": {"*": {"priority": 3}},
                                              "Jira": {"*": {"source": "Email"}}}
    assert wis.update_form_defaults(loader, "Ops", None, {"priority": None}) == {}
    assert _file(loader, wis.FORM_DEFAULTS_FILE) == {"trackers": {"Jira": {"*": {
        "source": "Email"}}}}


def test_an_update_that_changes_nothing_writes_nothing(loader, monkeypatch):
    path = loader.user_path(wis.FORM_DEFAULTS_FILE)
    written = _counting_writes(monkeypatch)

    assert wis.update_form_defaults(loader, "Ops", "Bug", {"state": None}) == {}
    assert wis.update_form_defaults(loader, "Ops", "Bug", {}) == {}
    assert not path.exists() and written == []

    wis.update_form_defaults(loader, "Ops", "Bug", {"state": "New", "board_column": None})
    assert written == [path]
    assert wis.update_form_defaults(loader, "Ops", "Bug", {}) == {"state": "New"}
    assert wis.update_form_defaults(loader, "Ops", "Bug", {"state": " New ",
                                                           "priority": None}) == {
        "state": "New"}
    assert wis.update_form_defaults(loader, "Ops", "Epic", {"source": ""}) == {}
    assert written == [path]


def test_an_update_keeps_a_legacy_flat_entry_as_all_types_and_refuses_another_field(loader):
    path = loader.user_path(wis.FORM_DEFAULTS_FILE)
    path.write_text("note: kept\ntrackers:\n  Old:\n    state: New\n    priority: 1\n", "utf-8")

    assert wis.update_form_defaults(loader, "Old", "*", {"priority": 2}) == {
        "state": "New", "priority": 2}
    assert wis.update_form_defaults(loader, "Old", "Bug", {"source": "Call"}) == {
        "source": "Call"}
    assert _file(loader, wis.FORM_DEFAULTS_FILE) == {"note": "kept", "trackers": {"Old": {
        "*": {"state": "New", "priority": 2}, "Bug": {"source": "Call"}}}}

    before = path.read_text("utf-8")
    with pytest.raises(ValueError, match="area_path"):
        wis.update_form_defaults(loader, "Old", "*", {"area_path": "Ops\\Team"})
    with pytest.raises(ValueError):
        wis.update_form_defaults(loader, " ", "*", {"priority": 2})
    assert path.read_text("utf-8") == before

    path.write_text("trackers: [not closed\n", "utf-8")
    with pytest.raises(wis.Unreadable):
        wis.update_form_defaults(loader, "Old", "*", {"priority": 3})
    assert path.read_text("utf-8") == "trackers: [not closed\n"


class _Engine:
    """A ready engine whose customers are connected with the given
    distinct_board_column, with no projects of their own."""

    def __init__(self, own_column: dict):
        self.manager = SimpleNamespace(clients=dict.fromkeys(own_column))
        self._own_column = own_column

    def capabilities(self, customer):
        return TrackerCapabilities(distinct_board_column=self._own_column[customer])

    def projects(self, customer):
        return []

    def levels(self, customer, project):
        return []


def test_a_trackers_status_is_its_column_where_the_add_form_says_status(loader):
    """Q23: as work_item_add.options decides it (the capability
    distinct_board_column off), from the tracker's connected customers;
    with none connected, from its kind."""
    engine = _Engine({"Shop": True, "Desk": False, "Alone": False, "Cloud co": False})
    found = wis.form_default_trackers(
        engine, loader,
        {"Azure": "devops", "Jira": "jira", "Idle Jira": "jira", "Both": "demo",
         "Helpdesk": "demo"},
        {"Shop": "Both", "Desk": "Both", "Alone": "Helpdesk", "Cloud co": "Jira"})

    assert {t.name: t.status_is_column for t in found} == {
        "Azure": False,  # none connected: Azure DevOps' own board column
        "Jira": True,  # its connected customer's status is its column
        "Idle Jira": True,  # none connected: Jira's
        "Both": False,  # a customer of it has its own board column (the Demo Webshop)
        "Helpdesk": True}  # the Demo Helpdesk alone
    assert all(t.levels[0].level == ALL_TYPES for t in found)

    unconnected = wis.form_default_trackers(None, loader, {"Azure": "devops", "Jira": "jira"},
                                            {"Shop": "Azure"})
    assert [(t.name, t.status_is_column) for t in unconnected] == [("Azure", False),
                                                                    ("Jira", True)]


# ── description templates ───────────────────────────────────────────────────


def test_two_tabs_saving_templates_both_survive_and_reach_the_loader(loader):
    shipped = _shipped()
    tab_a = wis.read_templates(loader)
    assert tab_a == shipped

    wis.save_template(loader, "Epic", "MY EPIC")  # tab B
    wis.save_template(loader, "Feature", "MY FEATURE")  # tab A, later

    assert _file(loader, wis.TEMPLATES_FILE) == {"templates": {
        "Epic": "MY EPIC", "Feature": "MY FEATURE"}}
    assert wis.own_templates(loader) == {"Epic": "MY EPIC", "Feature": "MY FEATURE"}
    merged = wis.read_templates(loader)
    assert (merged["Epic"], merged["Feature"]) == ("MY EPIC", "MY FEATURE")
    assert merged["User Story"] == shipped["User Story"]  # shipped
    assert _ui_templates(loader) == merged  # the loader's UI config, reloaded


def test_a_level_the_user_added_comes_after_the_shipped_ones(loader):
    wis.save_template(loader, "Sub-task", "MY SUB-TASK")

    merged = wis.read_templates(loader)
    assert list(merged) == [*_shipped(), "Sub-task"]
    assert merged["Sub-task"] == "MY SUB-TASK"


def test_a_reset_gives_the_shipped_template_back_and_keeps_the_other_levels(loader):
    shipped = _shipped()
    wis.save_template(loader, "Epic", "MY EPIC")
    wis.save_template(loader, "Feature", "MY FEATURE")

    assert wis.reset_template(loader, "Epic") == shipped["Epic"]

    assert _file(loader, wis.TEMPLATES_FILE) == {"templates": {"Feature": "MY FEATURE"}}
    assert _ui_templates(loader)["Epic"] == shipped["Epic"]
    assert wis.reset_template(loader, "Sub-task") == ""  # none ships


def test_a_reset_without_a_template_of_ones_own_writes_nothing(loader):
    assert wis.reset_template(loader, "Epic") == _shipped()["Epic"]

    assert not loader.user_path(wis.TEMPLATES_FILE).exists()


# ── contacts and assignees ──────────────────────────────────────────────────


def test_two_tabs_changing_contacts_both_survive_and_reach_the_loader(loader):
    tab_a = wis.customer_contacts(loader, "Acme")  # what a tab rendered
    assert tab_a == wis.Contacts()

    assert wis.add_person(loader, "Acme", "contacts", "Ada")  # tab B
    assert wis.add_person(loader, "Acme", "assignees", "ada@acme.test")  # tab A, later
    wis.set_default_assignee(loader, "Acme", "ada@acme.test")
    assert wis.add_people(loader, "Beta", "assignees", ["bo@beta.test", "cy@beta.test"]) == 2

    assert wis.customer_contacts(loader, "Acme") == wis.Contacts(
        ("Ada",), ("ada@acme.test",), "ada@acme.test")
    assert wis.customer_contacts(loader, "Beta").assignees == ("bo@beta.test", "cy@beta.test")
    stored = _file(loader, wis.CONTACTS_FILE)
    assert stored["customers"]["Example Customer A"] == CONTACTS_TEMPLATE["customers"][
        "Example Customer A"]  # the others as they were
    assert stored["default"] == CONTACTS_TEMPLATE["default"]  # kept, never read
    cached = loader.get("devops_contacts").customers  # the loader's copy, reloaded
    assert cached["Acme"].assignees == ["ada@acme.test"]
    assert cached["Acme"].default_assignee == "ada@acme.test"
    assert cached["Beta"].assignees == ["bo@beta.test", "cy@beta.test"]


def test_adding_a_person_already_listed_adds_nothing(loader):
    wis.add_person(loader, "Acme", "assignees", "ada@acme.test")

    assert not wis.add_person(loader, "Acme", "assignees", " ada@acme.test ")
    assert wis.add_people(loader, "Acme", "assignees", ["ada@acme.test", "", "bo@acme.test"]) == 1
    assert wis.customer_contacts(loader, "Acme").assignees == ("ada@acme.test", "bo@acme.test")
    with pytest.raises(ValueError):
        wis.add_person(loader, "Acme", "watchers", "x")


def test_removing_the_default_assignee_clears_the_default(loader):
    customer = "Example Customer A"  # the template's: alice is its default
    assert wis.customer_contacts(loader, customer).default_assignee == "alice@company.com"

    assert wis.remove_person(loader, customer, "assignees", "bob@company.com")
    assert wis.customer_contacts(loader, customer).default_assignee == "alice@company.com"

    assert wis.remove_person(loader, customer, "assignees", "alice@company.com")

    after = wis.customer_contacts(loader, customer)
    assert after.assignees == ("charlie@company.com",)
    assert after.default_assignee is None
    assert _file(loader, wis.CONTACTS_FILE)["customers"][customer]["default_assignee"] is None
    assert loader.get("devops_contacts").customers[customer].default_assignee is None


def test_removing_a_contact_named_as_the_default_assignee_keeps_the_default(loader):
    wis.add_person(loader, "Acme", "assignees", "Ada")
    wis.add_person(loader, "Acme", "contacts", "Ada")
    wis.set_default_assignee(loader, "Acme", "Ada")

    assert wis.remove_person(loader, "Acme", "contacts", "Ada")

    assert wis.customer_contacts(loader, "Acme") == wis.Contacts((), ("Ada",), "Ada")
    assert not wis.remove_person(loader, "Nobody", "contacts", "Ada")


def test_the_default_assignee_is_one_of_the_assignees(loader):
    wis.add_person(loader, "Acme", "assignees", "ada@acme.test")
    before = loader.user_path(wis.CONTACTS_FILE).read_text("utf-8")

    with pytest.raises(ValueError, match="not one of Acme's assignees"):
        wis.set_default_assignee(loader, "Acme", "eve@acme.test")
    assert loader.user_path(wis.CONTACTS_FILE).read_text("utf-8") == before

    wis.set_default_assignee(loader, "Acme", "ada@acme.test")
    wis.set_default_assignee(loader, "Acme", None)
    assert wis.customer_contacts(loader, "Acme").default_assignee is None


def _acme(loader) -> dict:
    return _file(loader, wis.CONTACTS_FILE)["customers"]["Acme"]


def test_names_that_differ_only_in_letter_case_are_one_person(loader):
    """Spec D21 Q20, in both apps: a read lists each person once, in the
    first spelling; Add and Import selected skip one there in another case;
    the default assignee matches its assignee case aside."""
    loader.user_path(wis.CONTACTS_FILE).write_text(yaml.safe_dump({"customers": {"Acme": {
        "contacts": ["Alice Smith", "alice smith", "Bo"],
        "assignees": ["Alice Smith", "ALICE SMITH", "bo@acme.test"],
        "default_assignee": "alice smith"}}}), "utf-8")

    assert wis.customer_contacts(loader, "Acme") == wis.Contacts(
        ("Alice Smith", "Bo"), ("Alice Smith", "bo@acme.test"), "Alice Smith")

    assert not wis.add_person(loader, "Acme", "contacts", " alice SMITH ")
    assert wis.add_people(loader, "Acme", "assignees",
                          ["BO@acme.test", "Cy Jones", "cy jones", "alice smith"]) == 1
    assert _acme(loader)["assignees"] == ["Alice Smith", "ALICE SMITH", "bo@acme.test",
                                          "Cy Jones"]  # as spelled, the file's own kept

    wis.set_default_assignee(loader, "Acme", "CY JONES")  # accepted, in the list's spelling
    assert _acme(loader)["default_assignee"] == "Cy Jones"
    assert wis.customer_contacts(loader, "Acme").default_assignee == "Cy Jones"


def test_removing_a_person_takes_out_every_spelling(loader):
    loader.user_path(wis.CONTACTS_FILE).write_text(yaml.safe_dump({"customers": {"Acme": {
        "contacts": ["Alice Smith", "alice smith", "Bo"],
        "assignees": ["Alice Smith", "ALICE SMITH", "bo@acme.test"],
        "default_assignee": "alice smith"}}}), "utf-8")

    assert wis.remove_person(loader, "Acme", "contacts", "ALICE smith")
    assert _acme(loader)["contacts"] == ["Bo"]
    assert _acme(loader)["default_assignee"] == "alice smith"  # a contact's removal keeps it

    # The default assignee removed from the Assignees, in any case: no default.
    assert wis.remove_person(loader, "Acme", "assignees", "Alice SMITH")
    assert _acme(loader)["assignees"] == ["bo@acme.test"]
    assert _acme(loader)["default_assignee"] is None
    assert wis.customer_contacts(loader, "Acme") == wis.Contacts(("Bo",), ("bo@acme.test",))
    assert not wis.remove_person(loader, "Acme", "assignees", "alice smith")


def test_fetch_members_tells_an_assignee_case_aside():
    """NiceGUI's Fetch members dialog and the API tick and lock a member by
    has_person."""
    assignees = ("Alice Smith", "bo@acme.test")

    assert wis.has_person(assignees, "alice smith")
    assert wis.has_person(assignees, " BO@ACME.TEST ")
    assert not wis.has_person(assignees, "Alice")
    assert not wis.has_person(assignees, "")
    assert not wis.has_person((), "Alice Smith")


def test_a_first_change_without_a_file_keeps_the_templates_entries(config):
    loader = ConfigLoader(str(config), user_key=3)  # not loaded: no file yet
    assert not loader.user_path(wis.CONTACTS_FILE).exists()
    assert wis.contact_customers(loader) == list(CONTACTS_TEMPLATE["customers"])

    wis.add_person(loader, "Acme", "contacts", "Ada")

    assert wis.contact_customers(loader) == [*CONTACTS_TEMPLATE["customers"], "Acme"]
    assert not loader.configs  # an unloaded loader loads everything when it loads
    assert loader.load_all()["devops_contacts"].customers["Acme"].contacts == ["Ada"]


def test_nicegui_s_add_and_delete_customer_and_reset_contacts(loader):
    assert wis.add_customer(loader, "Acme")
    assert not wis.add_customer(loader, "Acme")
    assert wis.customer_contacts(loader, "Acme") == wis.Contacts()
    assert "Acme" in wis.contact_customers(loader)

    assert wis.delete_customer(loader, "Acme")
    assert not wis.delete_customer(loader, "Acme")
    wis.add_person(loader, "Beta", "contacts", "Bo")

    wis.reset_contacts(loader)

    assert _file(loader, wis.CONTACTS_FILE) == CONTACTS_TEMPLATE
    assert "Beta" not in loader.get("devops_contacts").customers


# ── tags ────────────────────────────────────────────────────────────────────


def test_two_tabs_changing_tags_both_survive_and_reach_the_loader(loader):
    tab_a = wis.read_tags(loader)  # what a tab rendered
    assert [t.name for t in tab_a] == [t["name"] for t in TAGS_TEMPLATE["devops_tags"]]

    wis.add_tag(loader, "Ops", "flag", "#123456")  # tab B
    wis.edit_tag(loader, "Feature", "Feature", None, "#000000")  # tab A, later
    wis.delete_tag(loader, "New")

    names = ["Bug", "Feature", "Estimate", "Change Request", "Ops"]
    assert [t.name for t in wis.read_tags(loader)] == names
    stored = _file(loader, wis.TAGS_FILE)["devops_tags"]
    assert stored[1] == {"name": "Feature", "icon": "star", "color": "#000000"}
    assert stored[-1] == {"name": "Ops", "icon": "flag", "color": "#123456"}
    assert [t.name for t in loader.get("devops_tags").devops_tags] == names  # reloaded


def test_a_tag_add_or_rename_onto_another_tags_name_is_refused_case_aside(loader):
    before = loader.user_path(wis.TAGS_FILE).read_text("utf-8")

    with pytest.raises(wis.NameTaken, match=r"^A tag named 'bug' already exists\.$"):
        wis.edit_tag(loader, "Feature", "bug")
    with pytest.raises(wis.NameTaken, match="'BUG'"):
        wis.add_tag(loader, "BUG")
    with pytest.raises(ValueError, match="Name is required"):
        wis.add_tag(loader, "  ")
    assert loader.user_path(wis.TAGS_FILE).read_text("utf-8") == before

    renamed = wis.edit_tag(loader, "Feature", "feature")  # its own name, another case
    assert renamed == wis.Tag("feature", "star", "#ffb300")
    assert [t.name for t in wis.read_tags(loader)][1] == "feature"


def test_a_renamed_tag_keeps_its_place_and_an_empty_colour_or_icon_keeps_its_own(loader):
    tag = wis.edit_tag(loader, "Feature", "Enhancement", icon="", color="  ")

    assert tag == wis.Tag("Enhancement", "star", "#ffb300")
    assert [t["name"] for t in _file(loader, wis.TAGS_FILE)["devops_tags"]] == [
        "Bug", "Enhancement", "Estimate", "Change Request", "New"]
    assert wis.add_tag(loader, "Plain").color == DEFAULT_TAG_COLOR
    assert _file(loader, wis.TAGS_FILE)["devops_tags"][-1] == {
        "name": "Plain", "color": DEFAULT_TAG_COLOR}


def test_editing_a_tag_gone_meanwhile_adds_it_anew(loader):
    wis.delete_tag(loader, "Feature")  # another tab

    wis.edit_tag(loader, "Feature", "Feature", "star", "#ffb300")

    assert [t.name for t in wis.read_tags(loader)] == [
        "Bug", "Estimate", "Change Request", "New", "Feature"]


def test_the_tags_reset_to_the_template(loader):
    wis.add_tag(loader, "Ops")
    wis.delete_tag(loader, "Bug")

    wis.reset_tags(loader)

    assert _file(loader, wis.TAGS_FILE) == TAGS_TEMPLATE
    assert [t.name for t in loader.get("devops_tags").devops_tags] == [
        t["name"] for t in TAGS_TEMPLATE["devops_tags"]]


@pytest.mark.parametrize("reset, filename", [
    (wis.reset_tags, wis.TAGS_FILE), (wis.reset_contacts, wis.CONTACTS_FILE),
], ids=["tags", "contacts"])
def test_a_reset_of_a_file_that_holds_its_template_writes_nothing(loader, reset, filename):
    """A change that changes nothing writes nothing (ticket 02), the resets
    too: the file, created from its template, keeps its mtime."""
    path = loader.user_path(filename)
    template = (REPO_CONFIG / f"{filename}.template").read_text("utf-8")
    assert path.read_text("utf-8") == template  # as the loader created it
    os.utime(path, ns=(1_000_000_000, 1_000_000_000))  # a stamp a write would change

    reset(loader)

    assert path.stat().st_mtime_ns == 1_000_000_000
    assert path.read_text("utf-8") == template
    assert not path.with_name(f"{filename}.saving").exists()


def test_a_reset_of_a_changed_file_still_writes_the_template(loader):
    path = loader.user_path(wis.TAGS_FILE)
    wis.add_tag(loader, "Ops")
    wis.delete_tag(loader, "Ops")  # the same tags, no longer the template's text
    os.utime(path, ns=(1_000_000_000, 1_000_000_000))

    wis.reset_tags(loader)

    assert path.stat().st_mtime_ns != 1_000_000_000
    assert path.read_text("utf-8") == (REPO_CONFIG / "devops_tags.yml.template").read_text(
        "utf-8")


# ── renames (D3) ────────────────────────────────────────────────────────────

RENAME_LOG = "worktimer.tests.rename"


@pytest.fixture
def log(caplog) -> logging.Logger:
    """The log a rename is given, as a caller gives the user's log; its
    warnings reach caplog (_warnings)."""
    caplog.set_level(logging.WARNING, logger=RENAME_LOG)
    return logging.getLogger(RENAME_LOG)


def _warnings(caplog) -> list:
    return [r.getMessage() for r in caplog.records
            if r.name == RENAME_LOG and r.levelno == logging.WARNING]


def test_a_tracker_rename_moves_its_form_defaults_in_their_place(loader, log, caplog):
    wis.save_form_defaults(loader, "Jira", "*", {"source": "Teams"})
    wis.save_form_defaults(loader, "Ops", "*", {"priority": 3})
    wis.save_form_defaults(loader, "Ops", "Bug", {"state": "New"})
    wis.save_form_defaults(loader, "Zeta", "*", {"priority": 1})
    tab_a = wis.read_form_defaults(loader)  # what a tab loaded before the rename

    assert wis.rename_tracker(loader, "Ops", "Ops Board", log)

    assert list(_file(loader, wis.FORM_DEFAULTS_FILE)["trackers"]) == ["Jira", "Ops Board", "Zeta"]
    assert wis.read_form_defaults(loader) == {
        "Jira": tab_a["Jira"], "Ops Board": tab_a["Ops"], "Zeta": tab_a["Zeta"]}
    assert _warnings(caplog) == []


def test_a_customer_rename_moves_its_contacts_assignees_and_default(loader, log, caplog):
    wis.add_person(loader, "Acme", "contacts", "Ada")
    wis.add_person(loader, "Acme", "assignees", "ada@acme.test")
    wis.set_default_assignee(loader, "Acme", "ada@acme.test")
    wis.add_person(loader, "Beta", "contacts", "Bo")
    before = wis.customer_contacts(loader, "Acme")

    assert wis.rename_customer(loader, "Acme", "Acme AB", log)

    assert wis.customer_contacts(loader, "Acme AB") == before
    assert wis.customer_contacts(loader, "Acme") == wis.Contacts()
    assert wis.contact_customers(loader) == [*CONTACTS_TEMPLATE["customers"], "Acme AB", "Beta"]
    stored = _file(loader, wis.CONTACTS_FILE)
    assert stored["default"] == CONTACTS_TEMPLATE["default"]  # kept, never read
    cached = loader.get("devops_contacts").customers  # the loader's copy, reloaded
    assert "Acme" not in cached
    assert cached["Acme AB"].default_assignee == "ada@acme.test"
    assert _warnings(caplog) == []


def test_a_new_name_with_settings_of_its_own_keeps_them_and_a_warning_is_logged(loader, log,
                                                                                caplog):
    wis.save_form_defaults(loader, "Ops", "*", {"priority": 3})
    wis.save_form_defaults(loader, "Board", "*", {"priority": 1})
    wis.add_person(loader, "Acme", "contacts", "Ada")
    wis.add_person(loader, "Acme AB", "assignees", "bo@acme.test")
    files = {name: loader.user_path(name).read_text("utf-8")
             for name in (wis.FORM_DEFAULTS_FILE, wis.CONTACTS_FILE)}

    assert not wis.rename_tracker(loader, "Ops", "Board", log)
    assert not wis.rename_customer(loader, "Acme", "Acme AB", log)

    for name, text in files.items():  # nothing merged, nothing written
        assert loader.user_path(name).read_text("utf-8") == text
    assert _warnings(caplog) == [
        "Tracker renamed to 'Board', but 'Board' has form defaults of its own: they are kept, "
        "and those of 'Ops' stay under 'Ops' in tracker_defaults.yml",
        "Customer renamed to 'Acme AB', but 'Acme AB' has contacts and assignees of its own: "
        "they are kept, and those of 'Acme' stay under 'Acme' in devops_contacts.yml"]


def test_an_empty_entry_of_the_new_names_gives_way(loader, log, caplog):
    """NiceGUI's Add customer gives a customer an entry with empty lists:
    nothing of its own to keep."""
    wis.add_customer(loader, "Acme AB")
    wis.add_person(loader, "Acme", "contacts", "Ada")

    assert wis.rename_customer(loader, "Acme", "Acme AB", log)

    assert wis.customer_contacts(loader, "Acme AB").contacts == ("Ada",)
    assert list(_file(loader, wis.CONTACTS_FILE)["customers"]).count("Acme AB") == 1
    assert _warnings(caplog) == []


def test_a_rename_with_nothing_to_carry_writes_nothing(loader, log, caplog):
    wis.add_person(loader, "Acme", "contacts", "Ada")
    contacts = loader.user_path(wis.CONTACTS_FILE).read_text("utf-8")

    assert not wis.rename_tracker(loader, "Ops", "Ops Board", log)  # no defaults
    assert not wis.rename_customer(loader, "Nobody", "Somebody", log)
    assert not wis.rename_customer(loader, "Acme", "Acme", log)  # the same name

    assert not loader.user_path(wis.FORM_DEFAULTS_FILE).exists()
    assert loader.user_path(wis.CONTACTS_FILE).read_text("utf-8") == contacts
    assert _warnings(caplog) == []


def test_a_rename_whose_file_cannot_be_read_warns_and_keeps_it(loader, log, caplog):
    path = loader.user_path(wis.FORM_DEFAULTS_FILE)
    path.write_text("trackers: [not closed\n", "utf-8")

    assert not wis.rename_tracker(loader, "Ops", "Ops Board", log)

    assert path.read_text("utf-8") == "trackers: [not closed\n"
    [warning] = _warnings(caplog)
    assert warning.startswith(
        "Tracker renamed to 'Ops Board', but its form defaults could not be moved from 'Ops': ")


# ── every file ──────────────────────────────────────────────────────────────


def test_a_write_that_fails_leaves_the_file_as_it_was(loader, monkeypatch):
    path = loader.user_path(wis.TAGS_FILE)
    before = path.read_text("utf-8")

    def broken(data, f, **kwargs):
        f.write("devops_tags:\n- name: Half")
        raise OSError("the disk is full")

    monkeypatch.setattr(wis.yaml, "safe_dump", broken)
    with pytest.raises(OSError, match="the disk is full"):
        wis.add_tag(loader, "Ops")

    assert path.read_text("utf-8") == before
    assert [p.name for p in path.parent.iterdir() if p.name.endswith(".saving")] == []


def test_changes_from_many_threads_at_once_all_survive(loader):
    names = [f"Tag {n}" for n in range(16)]
    threads = [threading.Thread(target=wis.add_tag, args=(loader, name)) for name in names]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert {t.name for t in wis.read_tags(loader)} >= set(names)
