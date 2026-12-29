"""One Board tab's Hierarchy as indented rows (src/work_tree.py, spec
next-ui-build-7 D4): the rows and their depth, progress by level, folded
tasks, Focus, Closed and the default focus, and the one Done rule (D2 e), by
each customer's own tracker.

No database and no network: a TrackerEngine over a TrackerManager holding a
Demo connection (Webshop on Agile, Data Platform on a Basic process) and an
unconnected Jira connection with made-up cached items, loaded as load_df
loads them; the Done rule's tests add the Demo's Jira-like Helpdesk. The
Jira items' ids repeat the Webshop's.
"""

import logging

import pandas as pd
import pytest

from src import globals as wt_globals
from src import work_tree
from src.globals import TrackerEngine
from src.tracker_manager import TrackerManager
from src.trackers.base import WORK_ITEM_COLUMNS
from src.trackers.demo import DATA_PLATFORM, HELPDESK, WEBSHOP
from src.trackers.jira import JiraProvider
from src.work_tree import Levels, Progress

_log = logging.getLogger("test_work_tree")

SHOP, HELP, DESK = "Shop", "Help", "Desk"

# Desk's customers row: the Demo tracker's Helpdesk, a DemoJiraProvider.
_DESK_ROW = {"customer_name": DESK, "integration_type": "demo", "pat_token": "demo",
             "org_url": "demo", "tracker_project": HELPDESK}

# A Jira project's items: (id, type, title, status, parent). The status is the
# board column, and Jira has no process: board_column_done is its status
# category, set as jira.py's fetch sets it (Done is in the Done category).
_JIRA_ITEMS = (
    (101, "Epic", "HELP-101 Self-service portal", "In Progress", None),
    (102, "Story", "HELP-102 Reset a password", "In Progress", 101),
    (103, "Sub-task", "HELP-103 Send the reset mail", "In Review", 102),
    (104, "Sub-task", "HELP-104 Design the form", "Done", 102),
    (105, "Story", "HELP-105 Show open tickets", "Done", 101),
    (106, "Story", "HELP-106 Close a ticket", "To Do", 101),
    (107, "Epic", "HELP-107 Old tooling", "Done", None),
)


def _jira_frame() -> pd.DataFrame:
    return pd.DataFrame([
        {"customer_name": HELP, "type": wtype, "id": wid, "title": title, "state": status,
         "parent_id": parent, "board_column": status,
         "board_column_done": int(status == "Done"),
         "assigned_to": "Lena Dahl" if wid % 2 else "", "changed_date": "2026-12-01T10:00:00",
         "priority": 3, "description": "", "project": "HELP"}
        for wid, wtype, title, status, parent in _JIRA_ITEMS], columns=WORK_ITEM_COLUMNS)


def _load(engine, *frames) -> None:
    """The cache as load_df builds it: the Demo connection's items, then the
    Jira ones (and `frames`), each with its display name and state category."""
    df = pd.concat([engine.manager.clients[SHOP].fetch_work_items(), _jira_frame(), *frames],
                   ignore_index=True)
    df["display_name"] = [f"{t}: {int(i)} - {n}" for t, i, n in
                          zip(df["type"], df["id"], df["title"])]
    df["state_category"] = engine._state_categories(df)
    engine.df = df


@pytest.fixture
def engine(monkeypatch):
    """Shop on the Demo tracker (both projects, Webshop main) and Help on Jira."""
    monkeypatch.setenv("WORKTIMER_DEMO", "1")
    rows = pd.DataFrame([{"customer_name": SHOP, "integration_type": "demo", "pat_token": "demo",
                          "org_url": "demo", "tracker_project": WEBSHOP}])
    manager = TrackerManager(rows, _log)
    manager.clients[HELP] = JiraProvider("help@example.invalid", "token",
                                         "https://help.example.invalid", _log, "HELP")
    engine = TrackerEngine(query_engine=None, log_engine=_log)
    engine.manager = manager
    _load(engine)
    return engine


def _demo(engine):
    return engine.manager.clients[SHOP]


def _rows(tree) -> list:
    """(id, depth) of each row, in tree order."""
    return [(r.id, r.depth) for r in tree.rows]


def _row(tree, wid):
    return next(r for r in tree.rows if r.id == wid)


# ── the rows ────────────────────────────────────────────────────────────────


def test_webshop_rows_in_tree_order_with_their_depth(engine):
    tree = work_tree.tree(engine, SHOP, WEBSHOP)

    # Epic → Feature → User Story; Closed 110, 115–118 and Removed 114 hidden,
    # Resolved 107 shown; the tasks 104 and 105 folded under 103.
    assert _rows(tree) == [(101, 0), (102, 1), (103, 2), (106, 2), (107, 2), (108, 1),
                           (109, 2), (111, 0), (112, 1), (113, 2)]
    story = _row(tree, 103)
    assert (story.type, story.title, story.parent_id) == (
        "User Story", "Show the order summary beside the payment form", 102)
    assert (story.column, story.done, story.assignee) == ("Active", False, "Alex Demo")
    assert _row(tree, 101).parent_id is None
    assert _row(tree, 106).assignee is None  # nobody: None, not ""
    assert tree.focus is None and tree.default_focus is None


def test_only_the_tabs_customer_and_project(engine):
    shop = work_tree.tree(engine, SHOP, WEBSHOP, closed=True)
    platform = work_tree.tree(engine, SHOP, DATA_PLATFORM, closed=True)
    jira = work_tree.tree(engine, HELP, closed=True)

    def ids(tree):
        return {r.id for r in tree.rows} | {t.id for r in tree.rows if r.tasks
                                            for t in r.tasks.rows}

    assert ids(shop) == set(range(101, 119))
    assert ids(platform) == set(range(201, 213))
    # Help's ids repeat the Webshop's: only its own items, by their titles.
    assert ids(jira) == set(range(101, 108))
    assert all(r.title.startswith("HELP-") for r in jira.rows)


def test_an_unknown_customer_or_an_empty_cache_has_no_tree(engine):
    assert work_tree.tree(engine, "Nobody", None) == work_tree.EMPTY
    assert work_tree.tree(None, SHOP, WEBSHOP) == work_tree.EMPTY
    engine.df = None
    assert work_tree.tree(engine, SHOP, WEBSHOP) == work_tree.EMPTY


def test_an_item_whose_parent_is_not_shown_is_a_root(engine):
    # Story 117 reopened under the closed Feature 116 (Epic 115 closed too).
    _demo(engine).update_work_item_fields(117, {"System.State": "Active"})
    _load(engine)

    tree = work_tree.tree(engine, SHOP, WEBSHOP)
    assert _rows(tree)[-1] == (117, 0)  # after the Epics' trees: a story's level
    assert _row(tree, 117).parent_id == 116  # its parent all the same

    with_closed = work_tree.tree(engine, SHOP, WEBSHOP, closed=True)
    assert _rows(with_closed)[-3:] == [(115, 0), (116, 1), (117, 2)]


def test_a_parent_loop_still_shows_its_items(engine):
    engine.df.loc[engine.df["id"].isin([111]) & (engine.df["customer_name"] == SHOP),
                  "parent_id"] = 113  # 111 → 112 → 113 → 111

    tree = work_tree.tree(engine, SHOP, WEBSHOP)
    assert [i for i, _ in _rows(tree)][-3:] == [111, 112, 113]


# ── progress ────────────────────────────────────────────────────────────────


def test_progress_on_agile_epics_and_features(engine):
    tree = work_tree.tree(engine, SHOP, WEBSHOP)

    # Epic 101's stories: 103 Active, 106 New, 107 Resolved, 109 New, 110 Closed
    # (hidden, still counted); Resolved is not done (its category is not Completed).
    assert _row(tree, 101).progress == Progress(1, 5)
    assert _row(tree, 102).progress == Progress(0, 3)
    assert _row(tree, 108).progress == Progress(1, 2)
    # Epic 111: 113, and 114 Removed is left out.
    assert _row(tree, 111).progress == Progress(0, 1)
    # The working level and its tasks carry none.
    assert _row(tree, 103).progress is None
    assert _row(tree, 103).tasks.rows[0].progress is None
    with_closed = work_tree.tree(engine, SHOP, WEBSHOP, closed=True)
    assert _row(with_closed, 115).progress == Progress(1, 1)


def test_progress_on_a_basic_epic_over_issues(engine):
    tree = work_tree.tree(engine, SHOP, DATA_PLATFORM)

    # Basic: Epic → Issue; the Epic is the level above the working one.
    assert _rows(tree) == [(201, 0), (202, 1), (205, 1), (207, 0), (208, 1), (210, 1)]
    assert _row(tree, 201).progress == Progress(1, 3)  # 206 Done; 202 Doing, 205 To Do
    assert _row(tree, 207).progress == Progress(0, 2)
    assert _row(tree, 202).progress is None
    assert [o.label for o in tree.focus_options] == [
        "Epic #201: Sales reporting", "Epic #207: Data quality"]


def test_progress_map_gives_every_upper_level_item_its_own(engine):
    items = work_tree.items_of(engine, SHOP, WEBSHOP)
    progress = work_tree.progress_map(items, work_tree.levels_of(engine, SHOP, WEBSHOP))

    assert set(progress) == {101, 102, 108, 111, 112, 115, 116}
    assert progress[116] == Progress(1, 1)


# ── tasks ───────────────────────────────────────────────────────────────────


def test_a_working_items_tasks_fold_under_it(engine):
    tree = work_tree.tree(engine, SHOP, WEBSHOP)

    tasks = _row(tree, 103).tasks
    assert tasks.count == 2
    assert [(t.id, t.depth, t.parent_id, t.column, t.type) for t in tasks.rows] == [
        (104, 3, 103, None, "Task"), (105, 3, 103, None, "Task")]
    assert tasks.rows[1].assignee is None
    # A working item without tasks folds none; the upper levels fold nothing.
    assert _row(tree, 106).tasks == work_tree.Tasks(0, ())
    assert _row(tree, 101).tasks is None and _row(tree, 102).tasks is None


def test_closed_tasks_fold_only_with_closed(engine):
    issue = _row(work_tree.tree(engine, SHOP, DATA_PLATFORM), 202)
    assert [t.id for t in issue.tasks.rows] == [204]  # 203 is Done

    issue = _row(work_tree.tree(engine, SHOP, DATA_PLATFORM, closed=True), 202)
    assert [(t.id, t.done) for t in issue.tasks.rows] == [(203, True), (204, False)]
    assert issue.tasks.count == 2


# ── a tracker without a process (Jira) ──────────────────────────────────────


def test_jira_levels_come_from_its_type_hierarchy(engine):
    levels = work_tree.levels_of(engine, HELP)

    assert levels.types == (("Epic",), ("Story",), ("Sub-task",))
    assert levels.working_types == ("Story",) and levels.upper == ("Epic",)
    assert levels.tasks == ()  # Sub-task is a plain level
    # Each customer its own levels: the Demo's Agile beside it.
    assert work_tree.levels_of(engine, SHOP, WEBSHOP).types == (
        ("Epic",), ("Feature",), ("User Story",), ("Task",))


def test_jira_sub_tasks_are_plain_rows_and_nothing_folds(engine):
    tree = work_tree.tree(engine, HELP)

    # 104, 105 and 107 are Done (flagged); In Review is not.
    assert _rows(tree) == [(101, 0), (102, 1), (103, 2), (106, 1)]
    assert all(r.tasks is None for r in tree.rows)
    assert _row(tree, 103).type == "Sub-task" and _row(tree, 103).column == "In Review"
    assert _row(tree, 101).progress == Progress(1, 3)  # Stories 102, 105 Done, 106
    assert _row(tree, 102).progress is None
    assert [(o.id, o.label) for o in tree.focus_options] == [
        (101, "Epic #101: HELP-101 Self-service portal")]
    assert tree.columns == ("In Progress", "In Review", "To Do")


# ── Focus and Closed ────────────────────────────────────────────────────────


def test_focus_shows_that_items_subtree(engine):
    tree = work_tree.tree(engine, SHOP, WEBSHOP, focus=102)

    assert tree.focus == 102
    assert _rows(tree) == [(102, 0), (103, 1), (106, 1), (107, 1)]
    assert [t.depth for t in _row(tree, 103).tasks.rows] == [2, 2]
    # The options stay the whole tree's.
    assert [o.id for o in tree.focus_options] == [101, 111, 102, 108, 112]


@pytest.mark.parametrize("focus", [None, 0, "", 9999, 115])
def test_no_focus_or_one_not_shown_is_the_whole_tree(engine, focus):
    # 9999 is no item, 115 a closed one while Closed is off.
    tree = work_tree.tree(engine, SHOP, WEBSHOP, focus=focus)

    assert tree.focus is None and len(tree.rows) == 10


def test_focus_options_root_level_first_then_by_id(engine):
    tree = work_tree.tree(engine, SHOP, WEBSHOP)

    assert [o.label for o in tree.focus_options] == [
        "Epic #101: Checkout redesign", "Epic #111: Product search",
        "Feature #102: One-page checkout", "Feature #108: Payment options",
        "Feature #112: Search suggestions"]
    with_closed = work_tree.tree(engine, SHOP, WEBSHOP, closed=True)
    assert [o.id for o in with_closed.focus_options] == [101, 111, 115, 102, 108, 112, 116]


def test_closed_shows_closed_and_removed_items(engine):
    tree = work_tree.tree(engine, SHOP, WEBSHOP, closed=True)

    assert _rows(tree) == [(101, 0), (102, 1), (103, 2), (106, 2), (107, 2), (108, 1),
                           (109, 2), (110, 2), (111, 0), (112, 1), (113, 2), (114, 2),
                           (115, 0), (116, 1), (117, 2)]
    assert _row(tree, 110).done and _row(tree, 115).done
    assert not _row(tree, 114).done  # Removed: shown, not done
    assert [t.id for t in _row(tree, 117).tasks.rows] == [118]
    # Done rows lend the colours no column: Closed is not among them.
    assert tree.columns == ("Active", "New", "Resolved")


def test_the_columns_in_view_follow_the_focus(engine):
    assert work_tree.tree(engine, SHOP, DATA_PLATFORM).columns == ("Doing", "To Do")
    assert work_tree.tree(engine, SHOP, DATA_PLATFORM, focus=207).columns == (
        "Doing", "To Do")
    # Story 113 under Feature 112 is Active (a Done-half item of the split column).
    assert work_tree.tree(engine, SHOP, WEBSHOP, focus=111).columns == ("Active", "New")


# ── the default focus ───────────────────────────────────────────────────────


def _stories(engine, count, wtype="User Story", parent=112) -> None:
    for i in range(count):
        ok, _ = _demo(engine).create_item(wtype, f"Made-up {i}", parent=parent, project=WEBSHOP)
        assert ok
    _load(engine)


def test_a_tree_over_60_rows_opens_on_its_first_root_level_item(engine):
    _stories(engine, 51)  # 10 rows + 51

    tree = work_tree.tree(engine, SHOP, WEBSHOP)
    assert len(tree.rows) == 61 and tree.default_focus == 101
    # The default is offered, not applied: `focus` decides the rows.
    assert tree.focus is None


def test_a_tree_of_60_rows_opens_whole(engine):
    _stories(engine, 50)

    tree = work_tree.tree(engine, SHOP, WEBSHOP)
    assert len(tree.rows) == 60 and tree.default_focus is None


def test_folded_tasks_are_no_rows_for_the_default_focus(engine):
    _stories(engine, 70, wtype="Task", parent=106)

    tree = work_tree.tree(engine, SHOP, WEBSHOP)
    assert len(tree.rows) == 10 and _row(tree, 106).tasks.count == 70
    assert tree.default_focus is None


def test_the_default_focus_goes_by_level_not_by_the_name_epic():
    rows = [{"customer_name": "A", "id": i, "type": t, "title": f"{t} {i}", "state": "Active",
             "parent_id": p} for i, t, p in
            [(7, "Initiative", None), (3, "Initiative", None), (1, "Epic", 3)]]
    rows += [{"customer_name": "A", "id": 100 + i, "type": "Story", "title": f"S{i}",
              "state": "New", "parent_id": 1} for i in range(5)]
    levels = Levels.of([("Initiative",), ("Epic",), ("Story",)], "Story")

    assert work_tree.default_focus_id(pd.DataFrame(rows), levels, threshold=5) == 3
    assert work_tree.default_focus_id(pd.DataFrame(rows), levels, threshold=8) is None


# ── the Done rule ───────────────────────────────────────────────────────────


@pytest.mark.parametrize("state, category, column, flag, done", [
    # A tracker with a process (its flag passed as None): the category.
    ("Closed", "Completed", "Closed", None, True),
    ("Active", "InProgress", "Done", None, False),  # the category decides where there is one
    ("Resolved", "Resolved", "Resolved", None, False),
    ("Active", "InProgress", "Active", None, False),  # Azure's Done half
    # Neither a flag nor a category: the column's name, else the state's.
    ("Shipped", None, "Done", None, True),
    ("Released", None, "Released", None, False),
    ("Completed", None, None, None, True),
    ("Waiting", None, "", None, False),
    ("Closed", None, "Closed", float("nan"), True),  # a flag not known: none
    # A tracker without a process (Jira): its flag, the status category.
    ("Won't Do", None, "Won't Do", 1, True),
    ("Done", "Completed", "Done", 0, False),
    ("In Review", None, "In Review", 0, False),
])
def test_one_done_rule(state, category, column, flag, done):
    assert work_tree.is_done(state, category, column, flag) is done


def _wont_do(frame: pd.DataFrame, wid: int = 109) -> pd.DataFrame:
    """`frame` with its item `wid` in a done status named otherwise: "Won't
    Do", flagged as Jira's fetch flags a status in the Done category."""
    frame = frame.copy()
    frame.loc[frame["id"] == wid, ["state", "board_column", "board_column_done"]] = [
        "Won't Do", "Won't Do", 1]
    return frame


def _with_desk(engine) -> None:
    """Desk beside them, on the Demo's Helpdesk (Jira-like, no process),
    connected, its Story 109 in "Won't Do"."""
    desk = TrackerManager(pd.DataFrame([_DESK_ROW]), _log).clients[DESK]
    engine.manager.clients[DESK] = desk
    _load(engine, _wont_do(desk.fetch_work_items()))


def test_a_helpdesk_item_in_a_done_status_named_otherwise_is_done(engine):
    """The Demo's Helpdesk has no process: its flag is its status category,
    so Story 109 in "Won't Do" is done, though no category and no done name
    says so. Epic 108's stories, 109 and 110 (Done), are both done."""
    _with_desk(engine)
    assert work_tree.levels_of(engine, DESK).flag_done

    tree = work_tree.tree(engine, DESK)
    assert 109 not in [r.id for r in tree.rows]  # done: shown only with Closed
    assert _row(tree, 108).progress == Progress(2, 2)
    row = _row(work_tree.tree(engine, DESK, closed=True), 109)
    assert (row.column, row.done) == ("Won't Do", True)
    assert "Won't Do" not in work_tree.tree(engine, DESK, closed=True).columns


def test_an_azure_item_in_a_done_half_is_not_done(engine):
    """Webshop's 109 sits in Active's Done half (board_column_done 1). On a
    tracker with a process the flag is only that half: its state, Active, is
    in progress, so it is not done, beside a Helpdesk 109 that is."""
    _with_desk(engine)
    assert not work_tree.levels_of(engine, SHOP, WEBSHOP).flag_done
    flag = engine.df.loc[(engine.df["customer_name"] == SHOP) & (engine.df["id"] == 109),
                         "board_column_done"]
    assert flag.tolist() == [1]

    tree = work_tree.tree(engine, SHOP, WEBSHOP)
    assert (_row(tree, 109).column, _row(tree, 109).done) == ("Active", False)
    assert _row(tree, 108).progress == Progress(1, 2)  # 110 Closed only
    assert _row(work_tree.tree(engine, DESK, closed=True), 109).done


def test_a_disconnected_jira_like_customer_follows_the_same_rule(engine):
    """Not connected, the Helpdesk's tracker still has no process, as the
    engine read it from its customers row before connecting (setup_manager):
    its tree is the connected one, 109 done. A customer whose tracker is not
    known has only the names, and "Won't Do" is none."""
    _with_desk(engine)
    connected = work_tree.tree(engine, DESK, closed=True)

    del engine.manager.clients[DESK]
    engine._has_process = {DESK: wt_globals._has_process(_DESK_ROW)}  # as setup_manager
    assert not engine.connected(DESK) and engine._has_process == {DESK: False}
    assert work_tree.levels_of(engine, DESK).flag_done
    assert work_tree.tree(engine, DESK, closed=True) == connected
    assert _row(connected, 109).done

    engine._has_process = {}  # no tracker known: neither a flag nor a category
    assert not work_tree.levels_of(engine, DESK).flag_done
    assert not _row(work_tree.tree(engine, DESK, closed=True), 109).done
