"""The Demo tracker (src/trackers/demo.py, spec next-ui-build-1 B8): made-up
work items over two processes, in memory, only while WORKTIMER_DEMO=1."""

import logging

import pandas as pd
import pytest

from src.trackers import process as proc
from src.trackers.base import WORK_ITEM_COLUMNS
from src.trackers.demo import DATA_PLATFORM, DONE_HALF, WEBSHOP, DemoProvider
from src.trackers.registry import available_providers, create_provider_for_row, get_provider_class
from src.tracker_manager import TrackerManager

_log = logging.getLogger("test_demo_tracker")


def _row(**over):
    """A customers row of a demo tracker: no token, no organisation."""
    return {"customer_name": "Demo Customer", "integration_type": "demo", "pat_token": None,
            "org_url": None, "tracker_project": None, **over}


@pytest.fixture
def demo_on(monkeypatch):
    monkeypatch.setenv("WORKTIMER_DEMO", "1")


@pytest.fixture
def provider(demo_on):
    p = create_provider_for_row(_row(), _log)
    p.connect()
    return p


def _items(p) -> pd.DataFrame:
    return p.fetch_work_items()


# ── the gate ────────────────────────────────────────────────────────────────

def test_with_the_variable_the_demo_provider_exists(demo_on):
    assert get_provider_class("demo") is DemoProvider
    assert "demo" in available_providers()
    assert isinstance(create_provider_for_row(_row(), _log), DemoProvider)


@pytest.mark.parametrize("value", [None, "", "0", "true", "yes", "11"])
def test_without_the_variable_it_does_not_exist(monkeypatch, value):
    # The module is imported here already: imported or not, the gate decides.
    if value is None:
        monkeypatch.delenv("WORKTIMER_DEMO", raising=False)
    else:
        monkeypatch.setenv("WORKTIMER_DEMO", value)

    assert get_provider_class("demo") is None
    assert "demo" not in available_providers()
    assert create_provider_for_row(_row(), _log) is None


# ── the item set ────────────────────────────────────────────────────────────

def test_about_thirty_made_up_items_over_two_projects(provider):
    df = _items(provider)

    assert list(df.columns) == WORK_ITEM_COLUMNS
    assert 25 <= len(df) <= 35 and df["id"].is_unique
    assert set(df["project"]) == {WEBSHOP, DATA_PLATFORM}
    assert set(df["customer_name"]) == {"Demo Customer"}
    assert df["title"].str.len().gt(0).all() and df["changed_date"].str.len().gt(0).all()
    # Two stories sit in Active's Done half (spec next-ui-build-7 D1; test_demo_helpdesk.py).
    assert sorted(df.loc[df["board_column_done"] == 1, "id"]) == sorted(DONE_HALF)
    assert set(df["board_column_done"]) == {0, 1}


def test_every_parent_is_on_the_level_above_in_the_same_project(provider):
    df = _items(provider).set_index("id")

    for wid, item in df.iterrows():
        process = provider.process(item["project"])
        levels = [lv.types for lv in process.levels]
        level = next(i for i, types in enumerate(levels) if item["type"] in types)
        if level == 0:
            assert pd.isna(item["parent_id"]), wid
            continue
        parent = df.loc[int(item["parent_id"])]
        assert parent["project"] == item["project"], wid
        assert parent["type"] in levels[level - 1], wid


def test_both_processes_have_their_own_levels(provider):
    agile, basic = provider.process(WEBSHOP), provider.process(DATA_PLATFORM)

    assert agile.types == ("Epic", "Feature", "User Story") and agile.task_types == ("Task",)
    assert basic.types == ("Epic", "Issue") and basic.task_types == ("Task",)
    assert (agile.working_type, basic.working_type) == ("User Story", "Issue")
    df = _items(provider)
    for project, process in ((WEBSHOP, agile), (DATA_PLATFORM, basic)):
        in_project = df[df["project"] == project]
        assert set(in_project["type"]) == set(process.types + process.task_types)


def test_items_spread_over_each_process_states_and_categories(provider):
    df = _items(provider)

    for project in (WEBSHOP, DATA_PLATFORM):
        process = provider.process(project)
        rows = df[df["project"] == project]
        for wtype, state in zip(rows["type"], rows["state"]):
            assert state in process.states[wtype], (project, wtype, state)
        categories = [process.category(t, s) for t, s in zip(rows["type"], rows["state"])]
        assert {proc.PROPOSED, proc.IN_PROGRESS, proc.COMPLETED} <= set(categories)
        assert rows["state"].nunique() >= 3
    done = [proc.is_closed(provider.process(p).category(t, s))
            for p, t, s in zip(df["project"], df["type"], df["state"])]
    assert 0 < sum(done) < len(df) / 2  # a few done


def test_the_boards_columns_follow_each_process(provider):
    assert provider.get_board_columns_via_team_autodetect("Stories", WEBSHOP) == (
        True, ["New", "Active", "Resolved", "Closed"])
    assert provider.get_board_columns_via_team_autodetect("Issues", DATA_PLATFORM) == (
        True, ["To Do", "Doing", "Done"])
    assert provider.get_board_columns_via_team_autodetect("Tasks", WEBSHOP)[0] is False
    assert provider.get_board_columns_via_team_autodetect("Issues", WEBSHOP)[0] is False

    df = _items(provider)
    tasks = df["type"] == "Task"
    assert (df.loc[tasks, "board_column"] == "").all()
    on_board = df[~tasks & (df["state"] != "Removed")]
    assert (on_board["board_column"] == on_board["state"]).all()


def test_the_configured_project_comes_first(demo_on):
    p = create_provider_for_row(_row(tracker_project=DATA_PLATFORM), _log)
    p.connect()

    assert p.projects == [DATA_PLATFORM, WEBSHOP] and p.project_name == DATA_PLATFORM
    assert p.process().working_type == "Issue"
    assert p.project_for(101) == WEBSHOP


# ── changes stay in memory ──────────────────────────────────────────────────

def test_a_comment_round_trip(provider):
    assert provider.get_work_item_comments(103) == (True, [])

    assert provider.add_comment_to_work_item(103, "First")[0] is True
    assert provider.add_comment_to_work_item(103, "Second\nline")[0] is True

    ok, comments = provider.get_work_item_comments(103)
    assert ok and [c["text"] for c in comments] == ["Second\nline", "First"]
    assert all(c["author"] and c["date"] for c in comments)
    assert provider.add_comment_to_work_item(999, "Nobody")[0] is False
    assert provider.get_work_item_comments(999)[0] is False


def test_field_updates_change_the_item_and_a_sync_picks_them_up(provider):
    before = _items(provider)
    watermark = before["changed_date"].max()[:19]  # as get_devops_watermarks gives it

    ok, _ = provider.update_work_item_fields(205, {
        "System.State": "Doing", "System.AssignedTo": "Sam Demo",
        "Microsoft.VSTS.Common.Priority": 1, "System.Tags": ""})

    assert ok
    item = _items(provider).set_index("id").loc[205]
    assert (item["state"], item["board_column"], item["assigned_to"], item["priority"]) == (
        "Doing", "Doing", "Sam Demo", 1)
    changed = provider.fetch_work_items(min_id=int(before["id"].max()),
                                        min_changed_date=watermark)
    assert changed["id"].tolist() == [205]
    ok, _, _, live = provider.get_work_item_description(205)
    assert ok and live["state"] == "Doing"


def test_an_update_the_tracker_cannot_take_is_refused(provider):
    assert provider.update_work_item_fields(205, {"System.State": "Active"})[0] is False
    assert provider.update_work_item_fields(205, {"Custom.Field": "x"})[0] is False
    assert provider.update_work_item_fields(999, {"System.Title": "x"})[0] is False
    assert _items(provider).set_index("id").loc[205, "state"] == "To Do"


def test_a_board_move_sets_the_column_and_the_state(provider):
    assert provider.set_board_column(106, "Active")[0] is True
    item = _items(provider).set_index("id").loc[106]
    assert (item["board_column"], item["state"]) == ("Active", "Active")

    assert provider.set_board_column(106, "Doing")[0] is False  # a Basic column
    assert provider.set_board_column(104, "Closed")[0] is False  # a task: no board


def test_a_new_item_gets_the_next_id_in_its_project(provider):
    ok, msg = provider.create_item("Issue", "Made-up issue", parent=207, project=DATA_PLATFORM,
                                   additional_fields={"System.State": "To Do"})

    assert ok and msg == "Created Issue with ID 213"
    item = _items(provider).set_index("id").loc[213]
    assert (item["project"], item["type"], item["parent_id"], item["board_column"]) == (
        DATA_PLATFORM, "Issue", 207, "To Do")
    assert provider.create_item("Feature", "x", project=DATA_PLATFORM)[0] is False


def test_each_provider_starts_from_the_made_up_items(provider):
    provider.set_board_column(106, "Active")
    fresh = create_provider_for_row(_row(), _log)
    fresh.connect()

    assert _items(fresh).set_index("id").loc[106, "state"] == "New"


# ── through the manager and the engine ──────────────────────────────────────

def test_a_demo_customer_connects_through_the_manager(demo_on):
    mgr = TrackerManager(pd.DataFrame([_row()]), _log)

    assert list(mgr.clients) == ["Demo Customer"]
    assert mgr.projects("Demo Customer") == [WEBSHOP, DATA_PLATFORM]
    assert mgr.get_available_projects() == {"Demo Customer": [WEBSHOP, DATA_PLATFORM]}
    status, df, failed = mgr.get_epics_feature_df()
    assert status and not failed
    assert list(df.columns) == WORK_ITEM_COLUMNS and len(df) == len(_items(mgr.clients[
        "Demo Customer"]))

    assert mgr.save_comment("Demo Customer", "Stored from the stop dialog", 202)[0] is True
    ok, comments = mgr.get_comments("Demo Customer", 202)
    assert ok and comments[0]["text"] == "Stored from the stop dialog"


def test_without_the_variable_the_manager_skips_a_demo_customer(monkeypatch):
    monkeypatch.delenv("WORKTIMER_DEMO", raising=False)

    assert TrackerManager(pd.DataFrame([_row()]), _log).clients == {}


def test_the_engine_answers_per_demo_project(provider):
    from src.globals import TrackerEngine

    manager = TrackerManager.__new__(TrackerManager)
    manager.clients, manager.log = {"Demo Customer": provider}, _log
    engine = TrackerEngine.__new__(TrackerEngine)
    engine.manager, engine.log, engine.df = manager, _log, None

    assert engine.provider_label("Demo Customer") == "Demo"
    assert engine.type_hierarchy("Demo Customer") == ("Epic", "Feature", "User Story")
    assert engine.type_hierarchy("Demo Customer", DATA_PLATFORM) == ("Epic", "Issue")
    assert engine.preferred_type("Demo Customer", DATA_PLATFORM) == "Issue"
    assert engine.state_options("Demo Customer", DATA_PLATFORM, "Task") == [
        "To Do", "Doing", "Done"]
    assert [key for key, _, _ in engine.boards()] == [
        f"Demo Customer · {WEBSHOP}", f"Demo Customer · {DATA_PLATFORM}"]
