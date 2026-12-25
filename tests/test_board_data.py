"""The Board's data in a plain module (src/board_data.py, spec
next-ui-build-7 D2): the tabs, a tab's columns and cards, the Done zone and
its one Done rule, the columns seen earlier, a card's parent and open
children matched by customer + id, the search with "Incl. done", the
combined board, the priority and a card's changed time.

No database and no network: a TrackerEngine over a TrackerManager holding a
Demo connection (Shop: Webshop on Agile, Data Platform on a Basic process)
and a Jira connection that never connects, with made-up cached items, loaded
as load_df loads them; the Done rule's tests add the Demo's Jira-like
Helpdesk (Desk). The Jira items' ids repeat the Webshop's.
"""

import logging
from datetime import datetime, timezone

import pandas as pd
import pytest

from src import board_data
from src import globals as wt_globals
from src.globals import TrackerEngine
from src.tracker_manager import TrackerManager
from src.trackers.base import WORK_ITEM_COLUMNS
from src.trackers.demo import DATA_PLATFORM, HELPDESK, WEBSHOP
from src.trackers.jira import JiraProvider
from src.trackers.process import COMPLETED, IN_PROGRESS, PROPOSED, REMOVED, Level, Process

_log = logging.getLogger("test_board_data")

SHOP, HELP, DESK = "Shop", "Help", "Desk"
WEBSHOP_TAB, PLATFORM_TAB = f"{SHOP} · {WEBSHOP}", f"{SHOP} · {DATA_PLATFORM}"

CUSTOMERS = [{"customer_id": 1, "customer_name": SHOP, "color": "#e11d48"},
             {"customer_id": 2, "customer_name": HELP, "color": "#0ea5e9"}]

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
         "parent_id": parent, "board_column": status, "board_column_done": int(status == "Done"),
         "assigned_to": "Lena Dahl" if wid % 2 else "", "changed_date": f"2026-12-0{wid - 100}",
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
    engine._tracker_names = {SHOP: "Shop Demo", HELP: "Help Jira"}
    _load(engine)
    return engine


def _titles(items) -> dict:
    """{column: [its cards' ids]} of a board_data answer."""
    return {c.name: [card.id for card in c.cards] for c in items.columns}


def _ids(cards) -> list:
    return [card.id for card in cards]


def _card(items, wid, customer=SHOP):
    return next(card for column in items.columns for card in column.cards
                if card.id == wid and card.customer == customer)


# ── the tabs ────────────────────────────────────────────────────────────────


def test_the_tabs_with_their_colour_tracker_types_and_task_level(engine):
    tabs = {tab.key: tab for tab in board_data.boards(engine, CUSTOMERS)}

    assert list(tabs) == [HELP, WEBSHOP_TAB, PLATFORM_TAB]  # engine.boards()' order
    shop = tabs[WEBSHOP_TAB]
    assert (shop.label, shop.customer, shop.project) == (WEBSHOP_TAB, SHOP, WEBSHOP)
    assert (shop.customer_id, shop.color, shop.tracker, shop.connected) == (
        1, "#e11d48", "Shop Demo", True)
    assert shop.types == ("Task", "User Story", "Feature", "Epic")  # leaf first
    assert (shop.preferred_type, shop.moves_state) == ("User Story", ("Task",))
    platform = tabs[PLATFORM_TAB]
    assert (platform.types, platform.preferred_type) == (("Task", "Issue", "Epic"), "Issue")
    # Jira: no process, so no task level — its Sub-task is a board type.
    help_ = tabs[HELP]
    assert (help_.label, help_.project, help_.customer_id, help_.tracker) == (
        HELP, None, 2, "Help Jira")
    assert (help_.types, help_.preferred_type, help_.moves_state) == (
        ("Sub-task", "Story", "Epic"), "Story", ())

    # The customers rows may be a frame; without them, no colour or id.
    assert board_data.find_tab(engine, HELP, pd.DataFrame(CUSTOMERS)).color == "#0ea5e9"
    assert board_data.find_tab(engine, HELP).color is None
    assert board_data.find_tab(engine, "Nobody") is None
    assert board_data.boards(None) == []


def test_a_tab_not_connected_keeps_its_cached_types(engine):
    del engine.manager.clients[HELP]

    help_ = board_data.find_tab(engine, HELP, CUSTOMERS)
    assert help_.connected is False and help_.tracker == "Help Jira"
    assert help_.types == ("Sub-task", "Story", "Epic")
    assert help_.preferred_type == "Story"


def test_the_combined_levels(engine):
    assert board_data.combined_levels(engine) == ("Epics", "Features", "Working items", "Tasks")
    assert board_data.combined_levels(None) == ("Working items",)


# ── a tab's columns and the Done zone ───────────────────────────────────────


def test_a_tabs_columns_in_board_order_with_the_split_one(engine, monkeypatch):
    """Webshop's Stories board: New, Active (split), Resolved, Closed. Closed
    holds the done items, so it is the Done zone; Resolved is not done, so
    its item stays on the board; Removed shows nowhere."""
    engine.columns_cache[WEBSHOP_TAB]["User Story"] = ["New", "Active", "Resolved", "Closed"]
    demo = engine.manager.clients[SHOP]
    monkeypatch.setattr(demo, "split_columns",
                        lambda board, project=None: {"Active"} if board == "Stories" else set(),
                        raising=False)
    engine.df.loc[(engine.df["customer_name"] == SHOP) & (engine.df["id"] == 103),
                  "board_column_done"] = 1

    items = board_data.tab_items(engine, WEBSHOP_TAB, "User Story", customers=CUSTOMERS)

    # 109 and 113 sit in Active's Done half in the Demo (ticket 01).
    assert _titles(items) == {"New": [106], "Active": [103, 109, 113], "Resolved": [107]}
    assert [(c.name, c.split) for c in items.columns] == [
        ("New", False), ("Active", True), ("Resolved", False)]
    story = _card(items, 103)
    assert story.done_half is True and _card(items, 106).done_half is False
    assert (story.customer, story.customer_id, story.project, story.board) == (
        SHOP, 1, WEBSHOP, WEBSHOP_TAB)
    assert (story.type, story.title, story.state, story.column) == (
        "User Story", "Show the order summary beside the payment form", "Active", "Active")
    assert (story.priority, story.assignee) == (2, "Alex Demo")
    assert _card(items, 106).assignee is None  # nobody: None, not ""

    # The Done zone: Closed, its two items newest first; never 114 (Removed).
    assert (items.done.column, items.done.count) == ("Closed", 2)
    assert _ids(items.done.recent) == [110, 117]
    assert _ids(board_data.tab_items(engine, WEBSHOP_TAB, "User Story", limit=1).done.recent) == [
        110]


def test_the_task_level_s_columns_are_its_states(engine):
    """No board for tasks: the states, Removed left out; Closed holds the done
    one, so it is the Done zone."""
    items = board_data.tab_items(engine, WEBSHOP_TAB, "Task")

    assert _titles(items) == {"New": [105], "Active": [104]}
    assert _card(items, 104).column is None  # no board column
    assert (items.done.column, _ids(items.done.recent)) == ("Closed", [118])


def test_a_done_column_called_released(engine):
    """A process whose Completed state is "Released": the column its done
    items sit in is the Done zone, and without any done item the name still
    reads as done by the process. The old names would have found neither."""
    release = Process(
        levels=(Level("Epics", ("Epic",)), Level("Stories", ("Story",)),
                Level("Tasks", ("Task",), tasks=True)),
        states={t: {"Backlog": PROPOSED, "Building": IN_PROGRESS, "Released": COMPLETED,
                    "Dropped": REMOVED} for t in ("Epic", "Story", "Task")})

    class Releaser:
        """A connection whose tracker works on that process."""
        projects = ["Rel"]

        def process(self, project=None):
            return release

    engine.manager.clients["Rel"] = Releaser()
    rel = pd.DataFrame([
        {"customer_name": "Rel", "type": "Story", "id": wid, "title": f"Story {wid}",
         "state": state, "parent_id": None if wid == 1 else 1, "board_column": state,
         "board_column_done": 0,
         "assigned_to": "", "changed_date": f"2026-12-1{wid}", "priority": 2,
         "description": "", "project": "Rel"}
        for wid, state in ((1, "Backlog"), (2, "Building"), (3, "Released"), (4, "Released"))],
        columns=WORK_ITEM_COLUMNS)
    _load(engine, rel)
    engine.columns_cache["Rel"]["Story"] = ["Backlog", "Building", "Released"]

    items = board_data.tab_items(engine, "Rel", "Story")
    assert _titles(items) == {"Backlog": [1], "Building": [2]}
    assert (items.done.column, items.done.count, _ids(items.done.recent)) == ("Released", 2, [4, 3])
    shown = board_data.tab_items(engine, "Rel", "Story", q="story", done=True)
    assert _titles(shown) == {"Backlog": [1], "Building": [2], "Released": [3, 4]}

    # Nothing released yet: the name is the fallback, read by the process.
    engine.df = engine.df[~engine.df["id"].isin([3, 4]) | (engine.df["customer_name"] != "Rel")]
    items = board_data.tab_items(engine, "Rel", "Story")
    assert _titles(items) == {"Backlog": [1], "Building": [2]}
    assert (items.done.column, items.done.count) == ("Released", 0)

    # The combined board counts them as done too (category Completed).
    _load(engine, rel)
    combined = board_data.combined_items(engine, "Working items")
    assert [(c.id, c.customer) for c in combined.done.recent][:2] == [(4, "Rel"), (3, "Rel")]


def test_jira_s_done_is_its_status_category(engine):
    """Jira has no process: board_column_done, which its fetch sets from the
    status category, says done, whatever the status is called. "Won't Do"
    (flagged) is done; "Completed" (not flagged) is not, though its name
    reads as done; "In Review" stays open. A done item is no open child."""
    extra = _jira_frame().iloc[:2].assign(
        id=[108, 109], type="Story", parent_id=101,
        title=["HELP-108 Archive old tickets", "HELP-109 Merge duplicates"],
        state=["Won't Do", "Completed"], board_column=["Won't Do", "Completed"],
        board_column_done=[1, 0], changed_date=["2026-12-09", "2026-12-08"])
    _load(engine, extra)

    help_story = board_data.tab_items(engine, HELP, "Story")
    assert _titles(help_story) == {"To Do": [106], "In Progress": [102], "Completed": [109]}
    assert (help_story.done.column, help_story.done.count) == ("Done", 2)  # 105 and 108
    assert _ids(help_story.done.recent) == [108, 105]
    assert _titles(board_data.tab_items(engine, HELP, "Sub-task")) == {"In Review": [103]}
    epic = _card(board_data.tab_items(engine, HELP, "Epic"), 101, HELP)
    assert _ids(epic.children) == [102, 106, 109]  # 105 and 108 done
    # Its flag is its category, never a Done half.
    assert _card(board_data.tab_items(engine, HELP, "Story", q="archive", done=True),
                 108, HELP).done_half is False


def test_where_neither_is_known_the_names_say_done(engine):
    """A customer whose tracker is not known (not connected, and no customers
    row read for it): its board_column_done may be a split column's Done
    half, so it says nothing, and its category is guessed from the state's
    name. "Completed" has none and is done by its column's name; "Won't Do"
    has none and is no done name, flagged or not. Agile's Resolved has a
    category, which is not Completed: not done, though "resolved" is a done
    name."""
    old = pd.DataFrame([
        {"customer_name": "Old", "type": "Story", "id": wid, "title": f"Story {wid}",
         "state": state, "parent_id": None if wid == 1 else 1, "board_column": state,
         "board_column_done": flag,
         "assigned_to": "", "changed_date": f"2026-12-1{wid}", "priority": 2,
         "description": "", "project": "OLD"}
        for wid, state, flag in ((1, "Active", 0), (2, "Completed", 0), (3, "Won't Do", 1))],
        columns=WORK_ITEM_COLUMNS)
    _load(engine, old)
    assert not engine.connected("Old") and "Old" not in engine._has_process

    items = board_data.tab_items(engine, "Old", "Story")
    assert _titles(items) == {"Active": [1], "Won't Do": [3]}
    assert (items.done.column, items.done.count) == ("Completed", 1)
    assert _card(items, 3, "Old").done_half is True  # it may be one: kept as cached

    shop = board_data.tab_items(engine, WEBSHOP_TAB, "User Story")
    assert "Resolved" in _titles(shop)


def test_no_done_column_found(engine):
    """A board whose done items sit in no column, and no column whose name
    reads as done: the Done zone has no column and counts nothing. Jira's
    105 is done by its flag all the same, so it leaves the board."""
    engine.df.loc[engine.df["customer_name"] == HELP, "board_column"] = ""
    engine.df.loc[engine.df["customer_name"] == HELP, "state"] = "Waiting"
    engine.df["state_category"] = engine._state_categories(engine.df)

    items = board_data.tab_items(engine, HELP, "Story")
    assert items.done == board_data.NO_DONE_ZONE
    assert _titles(items) == {board_data.UNASSIGNED_COLUMN: [102, 106]}


def test_columns_seen_earlier_stay(engine):
    """Without the tracker's columns, a board's columns are those its items sit
    in — and one seen earlier stays when its items go, per engine."""
    before = board_data.tab_items(engine, PLATFORM_TAB, "Issue")
    assert _titles(before) == {"To Do": [205, 208], "Doing": [202, 210]}

    engine.df = engine.df[~((engine.df["customer_name"] == SHOP)
                            & engine.df["id"].isin([202, 210]))]
    after = board_data.tab_items(engine, PLATFORM_TAB, "Issue")
    assert _titles(after) == {"To Do": [205, 208], "Doing": []}

    # With the tracker's columns: those first, then the ones seen before.
    engine.columns_cache[PLATFORM_TAB]["Issue"] = ["Backlog", "To Do", "Done"]
    cached = board_data.tab_items(engine, PLATFORM_TAB, "Issue")
    assert [c.name for c in cached.columns] == ["Backlog", "To Do", "Doing"]
    assert cached.done.column == "Done"

    # Another engine (another user, or a restart) starts afresh.
    fresh = TrackerEngine(query_engine=None, log_engine=_log)
    fresh.manager, fresh.df = engine.manager, engine.df
    assert _titles(board_data.tab_items(fresh, PLATFORM_TAB, "Issue")) == {"To Do": [205, 208]}


def test_an_unknown_tab(engine):
    with pytest.raises(LookupError):
        board_data.tab_items(engine, "Nobody", "User Story")
    with pytest.raises(LookupError):
        board_data.tab_items(None, HELP, "Story")
    # A type the tab doesn't have: no cards.
    assert all(not c.cards for c in board_data.tab_items(engine, HELP, "Feature").columns)


# ── matched by customer + id ────────────────────────────────────────────────


def test_each_card_has_its_own_customers_parent(engine):
    """Shop and Help both hold ids 101–107: each card's parent is its own
    customer's item of that id."""
    combined = board_data.combined_items(engine, "Working items", q="#106", customers=CUSTOMERS)

    cards = [card for column in combined.columns for card in column.cards]
    assert [(c.customer, c.id) for c in cards] == [(SHOP, 106), (HELP, 106)]
    shop, help_ = cards
    assert shop.parent == board_data.Parent(102, "Feature", "One-page checkout")
    assert help_.parent == board_data.Parent(101, "Epic", "HELP-101 Self-service portal")
    assert (shop.board, help_.board) == (WEBSHOP_TAB, HELP)
    assert (shop.customer_id, help_.customer_id) == (1, 2)

    # On the tabs alike.
    story = _card(board_data.tab_items(engine, HELP, "Story"), 102, HELP)
    assert story.parent == board_data.Parent(101, "Epic", "HELP-101 Self-service portal")
    shop_story = _card(board_data.tab_items(engine, WEBSHOP_TAB, "User Story"), 103)
    assert shop_story.parent == board_data.Parent(102, "Feature", "One-page checkout")
    assert _card(board_data.tab_items(engine, HELP, "Epic"), 101, HELP).parent is None


def test_the_search_follows_each_customers_own_ancestors(engine):
    """A parent's title finds its children's cards — only its own customer's,
    though the other's items have the same ids."""
    found = board_data.combined_items(engine, "Working items", q="self-service")
    assert [(c.customer, c.id) for col in found.columns for c in col.cards] == [
        (HELP, 106), (HELP, 102)]

    found = board_data.combined_items(engine, "Working items", q="checkout redesign")
    assert sorted((c.customer, c.id) for col in found.columns for c in col.cards) == [
        (SHOP, 103), (SHOP, 106), (SHOP, 109)]

    # Its parent's "#id" and title, and the grandparent's, on a tab too.
    tab = board_data.tab_items(engine, WEBSHOP_TAB, "User Story", q="#108")
    assert _titles(tab) == {"New": [], "Active": [109], "Resolved": []}
    assert _titles(board_data.tab_items(engine, WEBSHOP_TAB, "User Story", q="#101")) == {
        "New": [106], "Active": [103, 109], "Resolved": [107]}


def test_a_cards_open_children_and_the_next_level(engine):
    story = _card(board_data.tab_items(engine, WEBSHOP_TAB, "User Story"), 103)
    assert story.children == (
        board_data.Child(104, "Task", "Build the summary component", "Active"),
        board_data.Child(105, "Task", "Write tests for the summary", "New"))
    assert story.child_level == board_data.ChildLevel("Tasks", "Task")

    # Help's 102 has its own Sub-tasks: In Review open, Done not.
    help_story = _card(board_data.tab_items(engine, HELP, "Story"), 102, HELP)
    assert _ids(help_story.children) == [103]
    assert help_story.child_level == board_data.ChildLevel("Sub-tasks", "Sub-task")

    # The lowest level has none; a Resolved child is not open.
    assert _card(board_data.tab_items(engine, WEBSHOP_TAB, "Task"), 104).child_level is None
    feature = _card(board_data.tab_items(engine, WEBSHOP_TAB, "Feature"), 102)
    assert _ids(feature.children) == [103, 106]  # 107 Resolved left out
    assert feature.child_level == board_data.ChildLevel("Stories", "User Story")


def test_one_card_by_customer_and_id(engine):
    card = board_data.card(engine, HELP, 103, CUSTOMERS)
    assert (card.customer, card.id, card.title, card.customer_id) == (
        HELP, 103, "HELP-103 Send the reset mail", 2)
    assert board_data.card(engine, SHOP, 103).title == (
        "Show the order summary beside the payment form")
    assert board_data.card(engine, HELP, 999) is None
    assert board_data.cached_row(engine, HELP, 105)["title"] == "HELP-105 Show open tickets"
    assert board_data.cached_row(engine, HELP, None) is None


# ── the search and "Incl. done" ─────────────────────────────────────────────


def test_incl_done_counts_only_with_a_search(engine):
    """With a search, the done items show in their column; without one, never.
    A removed item shows neither way."""
    found = board_data.tab_items(engine, WEBSHOP_TAB, "User Story", q="Payment", done=True)
    # 103 by its title; 109 and 110 by their parent 108, "Payment options".
    assert _titles(found) == {"New": [], "Active": [103, 109], "Resolved": [], "Closed": [110]}

    assert _titles(board_data.tab_items(engine, WEBSHOP_TAB, "User Story", q="payment")) == {
        "New": [], "Active": [103, 109], "Resolved": []}
    assert "Closed" not in _titles(board_data.tab_items(engine, WEBSHOP_TAB, "User Story",
                                                        done=True))
    removed = board_data.tab_items(engine, WEBSHOP_TAB, "User Story", q="matched", done=True)
    assert all(not c.cards for c in removed.columns)


# ── the combined board ──────────────────────────────────────────────────────


def test_the_combined_board_on_a_level(engine):
    """Every customer's and project's open items of the level, in To do and In
    progress by their category, as before; Resolved in neither. Its Done
    zone, "Done", holds the level's done items, never searched."""
    items = board_data.combined_items(engine, "Working items", customers=CUSTOMERS)

    assert [(c.name, c.split) for c in items.columns] == [
        ("To do", False), ("In progress", False)]
    cards = {c.name: [(card.customer, card.id) for card in c.cards] for c in items.columns}
    assert cards == {
        "To do": [(SHOP, 106), (SHOP, 205), (SHOP, 208), (HELP, 106)],
        "In progress": [(SHOP, 103), (SHOP, 109), (SHOP, 113), (SHOP, 202), (SHOP, 210),
                        (HELP, 102)]}
    assert (items.done.column, items.done.count) == ("Done", 5)
    assert {(c.customer, c.id) for c in items.done.recent} == {
        (SHOP, 110), (SHOP, 117), (SHOP, 206), (SHOP, 212), (HELP, 105)}
    platform = next(c for c in items.columns[1].cards if c.id == 202)
    assert platform.board == PLATFORM_TAB and platform.project == DATA_PLATFORM

    searched = board_data.combined_items(engine, "Working items", q="ticket", done=True)
    assert _titles(searched) == {"To do": [106], "In progress": [], "Done": [105]}
    assert searched.done.count == 5

    assert board_data.combined_items(None, "Working items") == board_data.EMPTY


def test_no_priority_draws_no_dot(engine):
    """NaN (a frame with a gap), None or nothing usable: None; a number, an int."""
    rows = (engine.df["customer_name"] == SHOP) & engine.df["id"].isin([106, 109])
    engine.df["priority"] = engine.df["priority"].astype(object)
    engine.df.loc[rows, "priority"] = [float("nan"), None]
    engine.df.loc[(engine.df["customer_name"] == SHOP) & (engine.df["id"] == 113),
                  "priority"] = "High"
    engine.df.loc[(engine.df["customer_name"] == SHOP) & (engine.df["id"] == 103),
                  "priority"] = 1.0

    items = board_data.tab_items(engine, WEBSHOP_TAB, "User Story")
    assert [_card(items, i).priority for i in (106, 109, 113, 103)] == [None, None, None, 1]


# ── a card's changed time ───────────────────────────────────────────────────


def test_each_card_says_when_it_changed(engine):
    """The cached changed date as an aware UTC moment: the Done zone's recent
    ones (Recently completed's rows) and the columns' cards alike; one cached
    without an offset is UTC, as the data layer hands it out."""
    engine.df.loc[(engine.df["customer_name"] == SHOP) & (engine.df["id"] == 117),
                  "changed_date"] = "2026-12-24T15:20:00"  # as load_df reads it: UTC, no offset

    items = board_data.tab_items(engine, WEBSHOP_TAB, "User Story")

    assert [(card.id, card.changed) for card in items.done.recent] == [  # newest first
        (117, datetime(2026, 12, 24, 15, 20, tzinfo=timezone.utc)),
        (110, datetime(2026, 11, 6, 16, 50, tzinfo=timezone.utc)),  # the Demo's "…Z"
    ]
    assert _card(items, 103).changed == datetime(2026, 11, 20, 13, 45, tzinfo=timezone.utc)
    # The same item on its own, by customer + id: Jira's 101 has its own date.
    assert board_data.card(engine, HELP, 101).changed == datetime(2026, 12, 1, tzinfo=timezone.utc)


def test_a_card_without_a_changed_time_says_none(engine):
    """None, NaN, an empty or unreadable one: no time (the row shows none)."""
    rows = (engine.df["customer_name"] == SHOP) & engine.df["id"].isin([103, 106, 109, 113])
    engine.df["changed_date"] = engine.df["changed_date"].astype(object)
    engine.df.loc[rows, "changed_date"] = [None, float("nan"), "", "yesterday-ish"]

    items = board_data.tab_items(engine, WEBSHOP_TAB, "User Story")

    assert [_card(items, i).changed for i in (103, 106, 109, 113)] == [None] * 4


# ── the one Done rule, by each customer's own tracker ───────────────────────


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


def _done_recent(items) -> list:
    return [(card.customer, card.id) for card in items.done.recent]


def test_a_helpdesk_item_in_a_done_status_named_otherwise_is_done(engine):
    """The Demo's Helpdesk has no process: its Story 109 in "Won't Do",
    flagged, is done: in the Done zone, off the board, shown with a search
    and "Incl. done" in its own column, no open child of its Epic 108, and
    in the combined board's Done zone."""
    _with_desk(engine)

    items = board_data.tab_items(engine, DESK, "Story")
    assert _titles(items) == {"In Review": [102], "To Do": [105], "In Progress": [106]}
    assert (items.done.column, items.done.count) == ("Done", 3)  # 109, 110 and 112
    assert _ids(items.done.recent) == [110, 109, 112]
    assert items.done.recent[1].done_half is False  # its flag is no Done half

    found = board_data.tab_items(engine, DESK, "Story", q="help articles", done=True)
    assert _titles(found) == {"In Review": [], "To Do": [], "In Progress": [],
                              "Won't Do": [109], "Done": []}
    assert _card(board_data.tab_items(engine, DESK, "Epic"), 108, DESK).children == ()

    combined = board_data.combined_items(engine, "Working items")
    assert (DESK, 109) in _done_recent(combined)
    assert all(card.customer != DESK or card.id != 109
               for column in combined.columns for card in column.cards)


def test_an_azure_item_in_a_done_half_is_not_done(engine):
    """Webshop's 109 sits in Active's Done half (board_column_done 1). On a
    tracker with a process the flag is only that half: its state, Active, is
    in progress, so it stays on the board and out of the Done zone, beside a
    Helpdesk 109 that is done."""
    _with_desk(engine)
    row = board_data.cached_row(engine, SHOP, 109)
    assert (row["state"], row["board_column_done"]) == ("Active", 1)

    items = board_data.tab_items(engine, WEBSHOP_TAB, "User Story")
    shop = _card(items, 109)
    assert (shop.column, shop.done_half) == ("Active", True)
    assert 109 not in _ids(items.done.recent)

    combined = board_data.combined_items(engine, "Working items")
    assert (SHOP, 109) in [(c.customer, c.id) for c in combined.columns[1].cards]
    assert combined.columns[1].name == "In progress"
    assert (SHOP, 109) not in _done_recent(combined) and (DESK, 109) in _done_recent(combined)


def test_a_disconnected_jira_like_customer_follows_the_same_rule(engine):
    """Not connected, the Helpdesk's tracker still has no process, as the
    engine read it from its customers row before connecting (setup_manager):
    its board is the connected one, 109 done. A customer whose tracker is not
    known has only the names, and "Won't Do" is none."""
    _with_desk(engine)
    connected = board_data.tab_items(engine, DESK, "Story")

    del engine.manager.clients[DESK]
    engine._has_process = {DESK: wt_globals._has_process(_DESK_ROW)}  # as setup_manager
    assert not engine.connected(DESK) and engine._has_process == {DESK: False}
    assert board_data.tab_items(engine, DESK, "Story") == connected
    assert (DESK, 109) in _done_recent(board_data.combined_items(engine, "Working items"))

    engine._has_process = {}  # no tracker known: neither a flag nor a category
    unknown = board_data.tab_items(engine, DESK, "Story")
    assert _titles(unknown)["Won't Do"] == [109]
    assert 109 not in _ids(unknown.done.recent)
