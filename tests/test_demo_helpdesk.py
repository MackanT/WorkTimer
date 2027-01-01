"""What the Demo tracker learned for the Board (src/trackers/demo.py, spec
next-ui-build-7 D1): the Jira-like Demo a Helpdesk customer gets, the stories
in Active's Done half, the story that refuses every move, and the items'
addresses. In memory, only while WORKTIMER_DEMO=1, as test_demo_tracker.py.
"""

import logging
import re

import pandas as pd
import pytest

from src.globals import TrackerEngine
from src.tracker_manager import TrackerManager
from src.trackers.base import WORK_ITEM_COLUMNS
from src.trackers.demo import (
    DATA_PLATFORM, DONE_HALF, HELPDESK, PEOPLE, REFUSED_ID, REFUSED_MESSAGE, STATUSES, WEBSHOP,
    DemoJiraProvider, DemoProvider,
)
from src.trackers.registry import create_provider_for_row, get_provider_class

_log = logging.getLogger("test_demo_helpdesk")


def _row(name="Demo Customer", project=None):
    """A customers row of a Demo tracker customer: no token, no organisation."""
    return {"customer_name": name, "integration_type": "demo", "pat_token": None,
            "org_url": None, "tracker_project": project}


@pytest.fixture
def demo_on(monkeypatch):
    monkeypatch.setenv("WORKTIMER_DEMO", "1")


def _connected(project=None, name="Demo Customer"):
    provider = create_provider_for_row(_row(name, project), _log)
    provider.connect()
    return provider


@pytest.fixture
def webshop(demo_on):
    return _connected()


@pytest.fixture
def helpdesk(demo_on):
    return _connected(HELPDESK, "Demo Helpdesk")


def _item(provider, wid) -> pd.Series:
    return provider.fetch_work_items().set_index("id").loc[wid]


# ── the Jira-like Demo ──────────────────────────────────────────────────────

def test_a_helpdesk_customer_gets_the_jira_like_demo_under_the_same_key(demo_on):
    provider = create_provider_for_row(_row(project=HELPDESK), _log)

    assert type(provider) is DemoJiraProvider and isinstance(provider, DemoProvider)
    assert provider.provider_key == "demo" and provider.display_name == "Demo"
    # The registry still names the Demo tracker: the tracker types stay as they are.
    assert get_provider_class("demo") is DemoProvider
    for project in (None, WEBSHOP, DATA_PLATFORM, "helpdesk"):
        assert type(create_provider_for_row(_row(project=project), _log)) is DemoProvider


def test_it_is_built_like_jira(helpdesk):
    caps = helpdesk.capabilities()

    # Images on an existing issue only, as Jira's; no branches (spec next-ui-build-8 D1).
    assert (caps.distinct_board_column, caps.attachments, caps.attachments_require_item,
            caps.branches) == (False, True, True, False)
    assert caps.board_columns and caps.hierarchy and caps.comments
    assert helpdesk.process() is None and helpdesk.process(HELPDESK) is None
    assert helpdesk.type_hierarchy() == ("Epic", "Story", "Sub-task")
    assert helpdesk.preferred_type() == "Story"
    assert helpdesk.projects == [] and helpdesk.project_name == HELPDESK
    # The Demo tracker's every project, as a Jira connection lists its site's.
    assert helpdesk.available_projects == [WEBSHOP, DATA_PLATFORM, HELPDESK]
    assert helpdesk.split_columns("Story") == set() and helpdesk.split_columns(None) == set()


def test_its_statuses_are_every_types_columns(helpdesk):
    assert list(STATUSES) == ["To Do", "In Progress", "In Review", "Done"]
    assert helpdesk.state_options() == list(STATUSES)
    for wtype in ("Epic", "Story", "Sub-task", None):
        assert helpdesk.get_board_columns_via_team_autodetect(wtype) == (True, list(STATUSES))

    df = helpdesk.fetch_work_items()
    assert set(df["state"]) == set(STATUSES)
    assert (df["board_column"] == df["state"]).all()
    # As jira.py's fetch: done by the status's category.
    assert (df["board_column_done"] == (df["state"] == "Done").astype(int)).all()


def test_about_twelve_items_from_101_their_titles_keyed(helpdesk):
    df = helpdesk.fetch_work_items()

    assert list(df.columns) == WORK_ITEM_COLUMNS
    assert 10 <= len(df) <= 14 and df["id"].is_unique and df["id"].min() == 101
    assert set(df["type"]) == {"Epic", "Story", "Sub-task"}
    assert df["project"].isna().all()  # one project per customer, as Jira's
    assert set(df["customer_name"]) == {"Demo Helpdesk"}
    for wid, title in zip(df["id"], df["title"]):
        assert re.fullmatch(r"HELP-\d+ \S.*", title), title
        assert title.split()[0] != f"HELP-{wid}"  # a key is not the id
    assert df.set_index("id").loc[101, "title"] == "HELP-118 Customer portal"
    assigned = set(df["assigned_to"])
    assert "" in assigned and assigned - {""} <= set(PEOPLE) and len(assigned - {""}) >= 2
    assert df["priority"].isna().any() and df["priority"].notna().any()


def test_its_ids_repeat_the_webshops(helpdesk, webshop):
    ours, theirs = helpdesk.fetch_work_items(), webshop.fetch_work_items()

    shared = set(ours["id"]) & set(theirs["id"])
    assert {101, 102, 103} <= shared
    assert ours.set_index("id").loc[101, "title"] != theirs.set_index("id").loc[101, "title"]


def test_every_parent_is_on_the_level_above(helpdesk):
    df = helpdesk.fetch_work_items().set_index("id")
    above = {"Story": "Epic", "Sub-task": "Story"}

    for wid, item in df.iterrows():
        if item["type"] == "Epic":
            assert pd.isna(item["parent_id"]), wid
        elif pd.notna(item["parent_id"]):
            assert df.loc[int(item["parent_id"]), "type"] == above[item["type"]], wid
    assert df.loc[df["type"] == "Sub-task", "parent_id"].notna().all()


def test_one_item_in_in_review_may_move_only_to_in_progress_or_done(helpdesk):
    df = helpdesk.fetch_work_items()
    [wid] = df.loc[df["state"] == "In Review", "id"]

    for target in ("To Do", "Closed"):
        assert helpdesk.set_board_column(wid, target) == (
            False, f"The workflow allows no move from 'In Review' to '{target}' "
                   "(allowed: Done, In Progress)")
    assert _item(helpdesk, wid)["state"] == "In Review"

    assert helpdesk.set_board_column(wid, "Done") == (True, "Moved to 'Done'")
    item = _item(helpdesk, wid)
    assert (item["state"], item["board_column"], item["board_column_done"]) == (
        "Done", "Done", 1)


def test_any_other_move_is_a_transition_the_workflow_allows(helpdesk):
    assert helpdesk.set_board_column(105, "In Progress") == (True, "Moved to 'In Progress'")
    assert _item(helpdesk, 105)["state"] == "In Progress"
    assert helpdesk.set_board_column(105, "In Progress") == (True, "Already in 'In Progress'")
    # A status the project has not: refused, with the statuses it may move to.
    assert helpdesk.set_board_column(105, "Closed") == (
        False, "The workflow allows no move from 'In Progress' to 'Closed' "
               "(allowed: Done, In Review, To Do)")
    assert helpdesk.set_board_column(999, "Done")[0] is False


def test_a_refused_state_keeps_the_fields_and_warns_as_jira_does(helpdesk):
    ok, message = helpdesk.update_work_item_fields(102, {
        "System.State": "To Do", "System.AssignedTo": "Sam Demo",
        "Microsoft.VSTS.Common.Priority": 1})

    assert ok and message == (
        "Updated work item 102 — The workflow allows no move from 'In Review' to 'To Do' "
        "(allowed: Done, In Progress)")
    item = _item(helpdesk, 102)
    assert (item["state"], item["assigned_to"], item["priority"]) == ("In Review", "Sam Demo", 1)
    assert helpdesk.update_work_item_fields(102, {"System.State": "In Progress"}) == (
        True, "Updated work item 102")
    assert _item(helpdesk, 102)["state"] == "In Progress"


def test_the_description_has_jiras_live_fields(helpdesk):
    ok, text, kind, live = helpdesk.get_work_item_description(106)

    assert ok and text and kind == "markdown"
    assert live == {"state": "In Progress", "assigned_to": "Sam Demo", "priority": 2}


def test_a_new_issue_gets_a_key_and_its_state_by_transition(helpdesk):
    ok, message = helpdesk.create_item("Sub-task", "Made-up sub-task", parent=106,
                                       additional_fields={"System.State": "In Review"})

    assert ok and message == "Created Sub-task with ID 113 (HELP-130)"
    item = _item(helpdesk, 113)
    assert (item["title"], item["state"], item["parent_id"]) == (
        "HELP-130 Made-up sub-task", "In Review", 106)
    assert helpdesk.create_item("Task", "x")[0] is False


def test_only_the_webshop_story_refuses_its_moves(helpdesk):
    """The Helpdesk has an item of the same id: it moves."""
    assert helpdesk.set_board_column(REFUSED_ID, "In Progress")[0] is True


def test_through_the_engine_it_is_a_jira_customer(demo_on):
    manager = TrackerManager(pd.DataFrame([_row("Demo Webshop", WEBSHOP),
                                           _row("Demo Helpdesk", HELPDESK)]), _log)
    engine = TrackerEngine(query_engine=None, log_engine=_log)
    engine.manager = manager
    engine.df = pd.concat([c.fetch_work_items() for c in manager.clients.values()],
                          ignore_index=True)

    assert [key for key, _, _ in engine.boards()] == [
        "Demo Helpdesk", f"Demo Webshop · {WEBSHOP}", f"Demo Webshop · {DATA_PLATFORM}"]
    # Whichever connection the customer form asks, the Webshop's projects are offered.
    for listed in engine.get_available_projects().values():
        assert {WEBSHOP, DATA_PLATFORM} <= set(listed)
    assert engine.process("Demo Helpdesk") is None
    assert engine.type_hierarchy("Demo Helpdesk") == ("Epic", "Story", "Sub-task")
    assert engine.preferred_type("Demo Helpdesk") == "Story"
    assert engine.task_types("Demo Helpdesk") == ()
    assert engine.state_options("Demo Helpdesk") == list(STATUSES)
    assert engine.capabilities("Demo Helpdesk").distinct_board_column is False
    assert engine.capabilities("Demo Webshop").distinct_board_column is True
    # Both customers have a 101, each its own.
    rows = engine.df[engine.df["id"] == 101]
    assert sorted(rows["customer_name"]) == ["Demo Helpdesk", "Demo Webshop"]


# ── the Done half ───────────────────────────────────────────────────────────

def test_agiles_active_column_is_split_on_its_working_board_only(webshop):
    assert webshop.split_columns("Stories") == {"Active"}
    assert webshop.split_columns("Stories", WEBSHOP) == {"Active"}
    assert webshop.split_columns(None) == {"Active"}  # the working level's board
    for board in ("Epics", "Features", "Tasks", "Issues"):
        assert webshop.split_columns(board) == set(), board
    assert webshop.split_columns("Issues", DATA_PLATFORM) == set()
    assert webshop.split_columns("Stories", DATA_PLATFORM) == set()
    assert _connected(DATA_PLATFORM).split_columns(None) == set()


def test_two_webshop_stories_sit_in_actives_done_half(webshop):
    df = webshop.fetch_work_items().set_index("id")

    done = df[df["board_column_done"] == 1]
    assert sorted(done.index) == sorted(DONE_HALF) and len(done) == 2
    assert set(done["project"]) == {WEBSHOP} and set(done["type"]) == {"User Story"}
    assert set(done["board_column"]) == set(done["state"]) == {"Active"}
    # Active's Doing half has a story too.
    doing = df[(df["board_column"] == "Active") & (df["type"] == "User Story")
               & (df["board_column_done"] == 0)]
    assert len(doing) >= 1
    for wid in DONE_HALF:
        ok, _, _, live = webshop.get_work_item_description(wid)
        assert ok and (live["board_column"], live["board_column_done"]) == ("Active", 1)


@pytest.mark.parametrize("column", ["Active", "Resolved"])
def test_a_move_clears_the_done_half_as_azures_does(webshop, column):
    wid = min(DONE_HALF)

    assert webshop.set_board_column(wid, column)[0] is True

    item = _item(webshop, wid)
    assert (item["board_column"], item["board_column_done"]) == (column, 0)
    assert webshop.get_work_item_description(wid)[3]["board_column_done"] == 0
    assert _item(webshop, max(DONE_HALF))["board_column_done"] == 1  # the other stays


def test_a_field_update_keeps_the_done_half_and_a_new_column_leaves_it(webshop):
    wid = min(DONE_HALF)

    assert webshop.update_work_item_fields(wid, {
        "System.AssignedTo": "Robin Demo", "System.State": "Active"})[0] is True
    assert _item(webshop, wid)["board_column_done"] == 1

    assert webshop.update_work_item_fields(wid, {"System.State": "Resolved"})[0] is True
    item = _item(webshop, wid)
    assert (item["board_column"], item["board_column_done"]) == ("Resolved", 0)


# ── the refused item ────────────────────────────────────────────────────────

def test_one_webshop_story_refuses_every_move(webshop):
    before = _item(webshop, REFUSED_ID)
    assert (before["type"], before["project"]) == ("User Story", WEBSHOP)

    for column in ("New", "Active", "Closed"):
        assert webshop.set_board_column(REFUSED_ID, column) == (False, REFUSED_MESSAGE)
    assert REFUSED_MESSAGE == "The field Acceptance Criteria must have a value."

    after = _item(webshop, REFUSED_ID)
    assert (after["state"], after["board_column"], after["changed_date"]) == (
        before["state"], before["board_column"], before["changed_date"])


def test_it_refuses_every_state_change_and_then_saves_nothing(webshop):
    before = _item(webshop, REFUSED_ID)

    assert webshop.update_work_item_fields(REFUSED_ID, {"System.State": "Closed"}) == (
        False, REFUSED_MESSAGE)
    assert webshop.update_work_item_fields(REFUSED_ID, {
        "System.State": "Active", "System.AssignedTo": "Sam Demo"}) == (False, REFUSED_MESSAGE)

    after = _item(webshop, REFUSED_ID)
    assert (after["state"], after["assigned_to"]) == (before["state"], before["assigned_to"])


def test_its_other_fields_still_save(webshop):
    state = _item(webshop, REFUSED_ID)["state"]

    ok, _ = webshop.update_work_item_fields(REFUSED_ID, {
        "System.AssignedTo": "Sam Demo", "Microsoft.VSTS.Common.Priority": 1,
        "System.Description": "Written down at last", "System.State": state})

    assert ok
    item = _item(webshop, REFUSED_ID)
    assert (item["state"], item["assigned_to"], item["priority"]) == (state, "Sam Demo", 1)
    assert webshop.get_work_item_description(REFUSED_ID)[1] == "Written down at last"


def test_other_items_still_move(webshop):
    assert webshop.set_board_column(106, "Active")[0] is True
    assert webshop.update_work_item_fields(205, {"System.State": "Doing"})[0] is True


# ── Open in tracker ─────────────────────────────────────────────────────────

def test_each_item_has_an_address_under_demo_invalid(webshop, helpdesk):
    assert webshop.get_work_item_url(103) == "https://demo.invalid/Webshop/_workitems/edit/103"
    # The item's own project, URL-quoted.
    assert webshop.get_work_item_url("202") == (
        "https://demo.invalid/Data%20Platform/_workitems/edit/202")
    assert helpdesk.get_work_item_url(101) == (
        "https://demo.invalid/Helpdesk/_workitems/edit/101")
    assert webshop.get_work_item_url("not a number") is None


def test_the_manager_hands_out_the_address(demo_on):
    manager = TrackerManager(pd.DataFrame([_row("Demo Webshop", WEBSHOP)]), _log)

    assert manager.get_work_item_url("Demo Webshop", 202) == (
        "https://demo.invalid/Data%20Platform/_workitems/edit/202")
