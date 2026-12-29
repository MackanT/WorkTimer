"""Each customer uses only its own tracker (spec next-ui-build-7 D3).

A customer whose tracker is down keeps its own types, levels and state
categories, from its cached items: before, it borrowed another customer's
connection (`self._client(customer) or self._client()`), so a Jira customer
offline beside an Azure DevOps one got Azure's Epic / Issue / Task. The
engine also says whether a customer is connected, names its tracker row
(known when the connection failed too), and passes on the board columns its
tracker splits into a Doing and a Done half.

A customer on a tracker without a process (Jira, the Demo's Helpdesk) has no
task level, connected or not (ticket 21): its tracker is known from its row
before connecting, so its cached Sub-tasks stay a plain level, never folded,
and its Board's moves change the column. An Azure DevOps one keeps its cached
task level.

Fakes and the Demo tracker: no network, no database.
"""

import logging
from types import SimpleNamespace

import pandas as pd
import pytest
from azure.devops.v7_1.work.models import BoardColumn

from src import globals as wt_globals
from src import work_tree
from src.globals import TrackerEngine
from src.tracker_manager import AzureDevOpsClient, TrackerManager
from src.trackers.base import DEFAULT_TYPE_HIERARCHY
from src.trackers.demo import HELPDESK, WEBSHOP
from src.trackers.jira import JiraProvider
from src.trackers.process import AGILE, Level, Process

_log = logging.getLogger("test_own_tracker")

# Granvik's main project: a Basic-like process with a state of its own,
# whose name says nothing (a guess gives None, the process Completed).
_STATES = {"To Do": "Proposed", "Doing": "InProgress", "Shipped": "Completed"}
GRANVIK_PROCESS = Process(
    levels=(Level("Epics", ("Epic",)), Level("Issues", ("Issue",)),
            Level("Tasks", ("Task",), tasks=True)),
    states={t: dict(_STATES) for t in ("Epic", "Issue", "Task")},
)

# Columns per (project, board) of Granvik's boards; Azure's isSplit marks a
# column split into a Doing and a Done half.
GRANVIK_BOARDS = {
    ("Webshop", "Issues"): [BoardColumn(name="To Do", is_split=False),
                            BoardColumn(name="Doing", is_split=True),
                            BoardColumn(name="Shipped")],
    ("Webshop", "Epics"): [BoardColumn(name="To Do"), BoardColumn(name="Shipped")],
    ("Data", "Stories"): [BoardColumn(name="New"), BoardColumn(name="Active", is_split=True),
                          BoardColumn(name="Resolved", is_split=True),
                          BoardColumn(name="Closed")],
}

COLUMNS = ["customer_name", "id", "project", "type", "state"]
# The ids repeat across customers, as they do between trackers.
CACHED = [
    ("Granvik", 101, "Webshop", "Epic", "To Do"),
    ("Granvik", 102, "Webshop", "Issue", "Doing"),
    ("Granvik", 103, "Webshop", "Issue", "Shipped"),
    ("Nordhav", 101, "HELP", "Epic", "To Do"),
    ("Nordhav", 102, "HELP", "Story", "In Progress"),
    ("Nordhav", 103, "HELP", "Sub-task", "Done"),
    ("Nordhav", 104, "HELP", "Story", "Shipped"),
]


def _fake_boards(boards: dict):
    """A fake Azure connection: one team per project, with `boards`."""
    core = SimpleNamespace(get_teams=lambda project: [SimpleNamespace(name=f"{project} Team")])
    work = SimpleNamespace(
        get_boards=lambda ctx: [SimpleNamespace(name=b, id=f"{p}/{b}")
                                for p, b in boards if p == ctx.project],
        get_board=lambda ctx, board_id: SimpleNamespace(
            columns=boards[tuple(board_id.split("/"))]))
    return SimpleNamespace(clients=SimpleNamespace(get_core_client=lambda: core,
                                                   get_work_client=lambda: work))


def _granvik() -> AzureDevOpsClient:
    """Granvik's Azure DevOps connection, connected already: Webshop (its
    own process) and Data (Agile)."""
    client = AzureDevOpsClient("pat", "https://dev.azure.com/granvik", _log, "Webshop", ["Data"])
    client.projects, client.project_name = ["Webshop", "Data"], "Webshop"
    client._processes = {"Webshop": GRANVIK_PROCESS, "Data": AGILE}
    client.connection = _fake_boards(GRANVIK_BOARDS)
    return client


def _manager(clients: dict) -> TrackerManager:
    manager = TrackerManager.__new__(TrackerManager)  # no connect(): no network
    manager.clients, manager.log = clients, _log
    return manager


def _engine(clients: dict | None = None, items=CACHED) -> TrackerEngine:
    """An engine whose connected customers are `clients` (Granvik by
    default), over the cached `items`; Nordhav (Jira) is not connected."""
    engine = TrackerEngine(query_engine=None, log_engine=_log)
    engine.manager = _manager({"Granvik": _granvik()} if clients is None else clients)
    engine.df = pd.DataFrame(list(items), columns=COLUMNS)
    return engine


def _read_columns(engine, customer, wtype, project=None):
    """Read a board's columns as the Board does (load_board_columns)."""
    from src.ui.work_item_handlers import WorkItemHandlers

    engine.preload_started = True  # no background preload
    return WorkItemHandlers(engine, _log).load_board_columns(customer, wtype, project)


# ── types, levels and state categories ─────────────────────────────────────


def test_a_customer_not_connected_keeps_its_own_types_and_levels():
    engine = _engine()

    assert engine.type_hierarchy("Nordhav") == ("Epic", "Story")
    assert engine.preferred_type("Nordhav") == "Story"
    assert engine.levels("Nordhav") == [("Epic",), ("Story",), ("Sub-task",)]
    assert engine.level_process("Nordhav").task_types == ("Sub-task",)
    # The connected one keeps its own tracker's.
    assert engine.type_hierarchy("Granvik") == ("Epic", "Issue")
    assert engine.preferred_type("Granvik") == "Issue"
    assert engine.levels("Granvik") == [("Epic",), ("Issue",), ("Task",)]
    assert engine.type_hierarchy("Granvik", "Data") == AGILE.types


def test_while_nothing_is_connected_each_customer_has_its_own_cached_levels():
    """The trackers still connecting, or every one of them down."""
    engine = _engine()
    engine.manager = None

    assert engine.type_hierarchy("Nordhav") == ("Epic", "Story")
    assert engine.type_hierarchy("Granvik") == ("Epic", "Issue")
    assert engine.levels("Granvik") == [("Epic",), ("Issue",)]  # no task cached
    assert engine.preferred_type("Granvik") == "Issue"


def test_a_customer_not_connected_folds_its_own_cached_task_types():
    """The Hierarchy folds tasks by task_types (src/work_tree.py): without a
    connection, those of the customer's own cached task level — before, none.
    Here the engine read no customer's row (setup_manager), as for a tracker
    with no token stored, so Nordhav's tracker is not known to be Jira; once
    it is, it has no task level (the tests further down)."""
    engine = _engine()

    assert engine.task_types("Nordhav") == ("Sub-task",)  # its tracker unknown
    assert engine.task_types("Granvik") == ("Task",)  # its own process
    assert engine.task_types("Ekholm") == ()  # nothing cached

    engine.manager = None  # still connecting: Granvik's cache has no task
    assert engine.task_types("Granvik") == ()
    assert engine.task_types("Nordhav") == ("Sub-task",)
    assert engine.task_types() == ()  # no customer, nothing connected: as before

    lindo = _engine(clients={}, items=[("Lindö", 1, None, "User Story", "Active"),
                                       ("Lindö", 2, None, "Task", "New"),
                                       ("Lindö", 3, None, "Bug", "New")])
    assert lindo.task_types("Lindö") == ("Task",)  # a Bug no tracker names: working level


def test_each_customers_state_categories_are_its_own():
    engine = _engine()

    assert engine._state_categories(engine.df).tolist() == [
        "Proposed", "InProgress", "Completed",  # Granvik's process
        # Nordhav's guessed from the state names: Granvik's Shipped is not its
        "Proposed", "InProgress", "Completed", None]


def test_not_connected_with_nothing_cached_is_the_default_hierarchy():
    engine = _engine()

    assert engine.type_hierarchy("Ekholm") == DEFAULT_TYPE_HIERARCHY
    assert engine.preferred_type("Ekholm") == DEFAULT_TYPE_HIERARCHY[-1]
    assert engine.levels("Ekholm") == [(t,) for t in DEFAULT_TYPE_HIERARCHY]


def test_a_cached_working_level_opens_on_the_type_a_tracker_works_at():
    """The cache's order is by id: a Bug cached before the first User Story
    does not become the Board's default type."""
    engine = _engine(items=[("Lindö", 1, None, "Bug", "New"),
                            ("Lindö", 2, None, "User Story", "Active"),
                            ("Lindö", 3, None, "Epic", "New"),
                            ("Lindö", 4, None, "Task", "Closed")])

    assert engine.preferred_type("Lindö") == "User Story"
    assert engine.type_hierarchy("Lindö") == ("Epic", "User Story", "Bug")
    assert engine.levels("Lindö") == [("Epic",), ("User Story", "Bug"), ("Task",)]


def test_without_a_customer_any_connection_answers_as_before():
    """The command palette's presets ask without a customer."""
    engine = _engine()

    assert engine.type_hierarchy() == ("Epic", "Issue")
    assert engine.preferred_type() == "Issue"
    assert engine.levels() == [("Epic",), ("Issue",), ("Task",)]

    engine.manager = None
    assert engine.type_hierarchy() == DEFAULT_TYPE_HIERARCHY
    assert engine.preferred_type() == DEFAULT_TYPE_HIERARCHY[-1]
    assert engine.levels() == [(t,) for t in DEFAULT_TYPE_HIERARCHY]


# ── connected and tracker_name ─────────────────────────────────────────────


def test_connected_is_the_customers_own_connection():
    engine = _engine()

    assert engine.connected("Granvik")
    assert not engine.connected("Nordhav")
    assert not engine.connected("Nobody")
    assert not engine.connected(None) and not engine.connected("")

    engine.manager = None  # still connecting
    assert not engine.connected("Granvik")


class _QueryEngine:
    """The data layer's rows setup_manager reads: three customers with a
    tracker, of which Ekholm's has no token (so no connection row)."""

    file_name = "unused"  # the tokens are plain: nothing to decrypt

    def __init__(self, names_fail=False):
        self.names_fail = names_fail

    async def function_db(self, name, **kwargs):
        if name == "get_customer_tracker_names":
            if self.names_fail:
                raise RuntimeError("the database went away")
            return {"Granvik": "Granvik DevOps", "Nordhav": "Nordhav Jira",
                    "Ekholm": "Ekholm DevOps"}
        if name == "get_tracker_connections":
            return pd.DataFrame([
                {"customer_name": "Granvik", "pat_token": "pat", "org_url": "granvik",
                 "tracker_project": "Webshop", "extra_tracker_projects": None,
                 "integration_type": "devops"},
                {"customer_name": "Nordhav", "pat_token": "anna@nordhav.invalid:token",
                 "org_url": "nordhav.atlassian.net", "tracker_project": "HELP",
                 "extra_tracker_projects": None, "integration_type": "jira"}])
        raise AssertionError(f"unexpected data-layer call: {name}")


def _connects_only(*customers):
    """TrackerManager whose connections to all but `customers` fail."""
    def manager(df, log):
        return _manager({c: _granvik() for c in df["customer_name"] if c in customers})
    return manager


async def test_the_tracker_name_is_known_also_when_the_connection_failed(monkeypatch):
    monkeypatch.setattr(wt_globals, "TrackerManager", _connects_only("Granvik"))
    engine = TrackerEngine(query_engine=_QueryEngine(), log_engine=_log)
    assert engine.tracker_name("Granvik") is None  # nothing read yet

    await engine.setup_manager()

    assert engine.connected("Granvik") and not engine.connected("Nordhav")
    assert engine.tracker_name("Granvik") == "Granvik DevOps"
    assert engine.tracker_name("Nordhav") == "Nordhav Jira"  # its connection failed
    assert engine.tracker_name("Ekholm") == "Ekholm DevOps"  # no token, so no connection
    assert engine.tracker_name("Nobody") is None


async def test_a_failed_read_of_the_tracker_names_never_stops_the_connecting(monkeypatch):
    monkeypatch.setattr(wt_globals, "TrackerManager", _connects_only("Granvik"))
    engine = TrackerEngine(query_engine=_QueryEngine(names_fail=True), log_engine=_log)

    await engine.setup_manager()

    assert engine.connected("Granvik")
    assert engine.tracker_name("Granvik") is None


# ── no task level without a process, connected or not ──────────────────────


async def test_a_jira_customer_not_connected_has_no_task_level(monkeypatch):
    """Its row names Jira, which has no process: its Sub-tasks are a plain
    level, as when it is connected, not the task level its cached levels put
    them on. An Azure DevOps customer keeps its cached task level."""
    monkeypatch.setattr(wt_globals, "TrackerManager", _connects_only())  # every one fails
    engine = TrackerEngine(query_engine=_QueryEngine(), log_engine=_log)
    await engine.setup_manager()
    engine.df = pd.DataFrame(CACHED + [("Granvik", 104, "Webshop", "Task", "To Do")],
                             columns=COLUMNS)

    assert not engine.connected("Nordhav") and not engine.connected("Granvik")
    assert engine.task_types("Nordhav") == ()
    assert engine.task_types("Nordhav", "HELP") == ()
    assert engine.task_types("Granvik") == ("Task",)  # Azure DevOps: its cached Task
    assert engine.task_types("Ekholm") == ()  # no token, nothing cached
    # Nothing else changes: its levels, and the combined board's Tasks (from_types).
    assert engine.levels("Nordhav") == [("Epic",), ("Story",), ("Sub-task",)]
    assert engine.preferred_type("Nordhav") == "Story"
    assert engine.level_process("Nordhav").task_types == ("Sub-task",)


async def test_its_tracker_is_known_before_it_connects(monkeypatch):
    """setup_manager reads the rows' trackers before TrackerManager connects
    them, which may take its 30 s."""
    engine = TrackerEngine(query_engine=_QueryEngine(), log_engine=_log)
    engine.df = pd.DataFrame(CACHED, columns=COLUMNS)
    seen = {}

    def connecting(df, log):
        seen["Nordhav"] = engine.task_types("Nordhav")
        return _manager({})

    monkeypatch.setattr(wt_globals, "TrackerManager", connecting)
    await engine.setup_manager()

    assert seen == {"Nordhav": ()}


async def test_a_row_that_builds_no_provider_keeps_the_cached_task_level(monkeypatch, caplog):
    """A Jira token that is no email:api-token, or a tracker type nobody
    registered: no provider to tell, so its cached levels' (as ticket 02's).
    What such a row logs is logged once, by TrackerManager."""
    class _Odd(_QueryEngine):
        async def function_db(self, name, **kwargs):
            if name == "get_tracker_connections":
                return pd.DataFrame([
                    {"customer_name": "Nordhav", "pat_token": "token",
                     "org_url": "nordhav.atlassian.net", "tracker_project": "HELP",
                     "extra_tracker_projects": None, "integration_type": "jira"},
                    {"customer_name": "Lindö", "pat_token": "pat", "org_url": "lindo",
                     "tracker_project": None, "extra_tracker_projects": None,
                     "integration_type": "trello"}])
            return await super().function_db(name, **kwargs)

    engine = TrackerEngine(query_engine=_Odd(), log_engine=_log)
    with caplog.at_level(logging.WARNING):
        await engine.setup_manager()  # the real TrackerManager: neither row connects
    engine.df = pd.DataFrame(CACHED, columns=COLUMNS)

    assert not engine.manager.clients
    assert engine.task_types("Nordhav") == ("Sub-task",)
    logged = [r.getMessage() for r in caplog.records if r.name == _log.name]  # the user's log
    assert sum("must be 'email:api-token'" in m for m in logged) == 1
    assert sum("Unknown integration_type 'trello'" in m for m in logged) == 1


@pytest.fixture
def demo_on(monkeypatch):
    monkeypatch.setenv("WORKTIMER_DEMO", "1")


class _DemoRows:
    """The data layer setup_manager reads for the seed's two Demo tracker
    customers, Demo Webshop and Demo Helpdesk."""

    file_name = "unused"
    ROWS = [{"customer_name": customer, "pat_token": "made-up placeholder",
             "org_url": "https://demo.invalid", "tracker_project": project,
             "extra_tracker_projects": None, "integration_type": "demo"}
            for customer, project in (("Demo Webshop", WEBSHOP), ("Demo Helpdesk", HELPDESK))]

    async def function_db(self, name, **kwargs):
        if name == "get_customer_tracker_names":
            return {row["customer_name"]: "Demo tracker" for row in self.ROWS}
        if name == "get_tracker_connections":
            return pd.DataFrame(self.ROWS)
        raise AssertionError(f"unexpected data-layer call: {name}")


async def test_the_demo_helpdesk_not_connected_has_no_task_level(demo_on, monkeypatch):
    """The Demo's Helpdesk is a DemoJiraProvider, known from its row's
    tracker_project; the Demo's Webshop, Azure-like, keeps its cached Task."""
    connected = TrackerManager(pd.DataFrame(_DemoRows.ROWS), _log)
    cached = pd.concat([c.fetch_work_items() for c in connected.clients.values()],
                       ignore_index=True)  # what their last sync left
    monkeypatch.setattr(wt_globals, "TrackerManager", _connects_only())  # both down
    engine = TrackerEngine(query_engine=_DemoRows(), log_engine=_log)
    await engine.setup_manager()
    engine.df = cached

    assert not engine.connected("Demo Helpdesk") and not engine.connected("Demo Webshop")
    assert engine.task_types("Demo Helpdesk") == ()
    assert engine.task_types("Demo Webshop", WEBSHOP) == ("Task",)
    assert engine.level_process("Demo Helpdesk").task_types == ("Sub-task",)  # combined: Tasks

    # Connected, the same.
    engine.manager = connected
    assert engine.task_types("Demo Helpdesk") == ()
    assert engine.task_types("Demo Webshop", WEBSHOP) == ("Task",)


async def test_the_hierarchy_folds_no_sub_tasks_of_the_demo_helpdesk_not_connected(
        demo_on, monkeypatch):
    """Its Sub-tasks are plain rows, one level below their Story, as when it
    is connected; the Webshop's tasks still fold under their story."""
    connected = TrackerManager(pd.DataFrame(_DemoRows.ROWS), _log)
    cached = pd.concat([c.fetch_work_items() for c in connected.clients.values()],
                       ignore_index=True)
    monkeypatch.setattr(wt_globals, "TrackerManager", _connects_only())
    engine = TrackerEngine(query_engine=_DemoRows(), log_engine=_log)
    await engine.setup_manager()
    engine.df = cached

    tree = work_tree.tree(engine, "Demo Helpdesk", closed=True)
    sub_tasks = [row for row in tree.rows if row.type == "Sub-task"]
    assert [(row.id, row.parent_id, row.depth) for row in sub_tasks] == [
        (103, 102, 2), (104, 102, 2), (107, 106, 2)]
    assert all(row.tasks is None for row in tree.rows)  # nothing folded
    webshop = work_tree.tree(engine, "Demo Webshop", WEBSHOP, closed=True)
    assert any(row.tasks is not None and row.tasks.count for row in webshop.rows)

    engine.manager = connected
    assert engine.connected("Demo Helpdesk")
    assert work_tree.tree(engine, "Demo Helpdesk", closed=True) == tree


# ── split columns ──────────────────────────────────────────────────────────


def test_azure_records_its_split_columns_where_it_reads_the_columns():
    client = _granvik()
    assert client.split_columns("Issues") == set()  # not read yet: no network call

    assert client.get_board_columns_via_team_autodetect("Issues") == (
        True, ["To Do", "Doing", "Shipped"])
    assert client.get_board_columns_via_team_autodetect("Stories", project="Data") == (
        True, ["New", "Active", "Resolved", "Closed"])
    client.get_board_columns_via_team_autodetect("Epics")

    assert client.split_columns("Issues") == {"Doing"}  # the main project
    assert client.split_columns("Issues", "Webshop") == {"Doing"}
    assert client.split_columns("Stories", "Data") == {"Active", "Resolved"}
    assert client.split_columns("Stories") == set()  # the main project has no Stories board
    assert client.split_columns("Epics") == set()


def test_the_engine_passes_on_the_split_columns_of_the_types_board():
    engine = _engine()
    _read_columns(engine, "Granvik", "Issue")
    _read_columns(engine, "Granvik", "User Story", "Data")

    assert engine.split_columns("Granvik", None, "Issue") == {"Doing"}
    assert engine.split_columns("Granvik", "Webshop", "Issue") == {"Doing"}
    assert engine.split_columns("Granvik", "Data", "User Story") == {"Active", "Resolved"}
    assert engine.split_columns("Granvik", None, "Task") == set()  # the task level: no board
    assert engine.split_columns("Granvik", None, "Epic") == set()  # not read yet
    assert engine.split_columns("Nordhav", None, "Story") == set()  # not connected
    assert engine.split_columns(None, None, "Issue") == set()  # never another customer's


def test_jira_has_no_split_columns():
    jira = JiraProvider.__new__(JiraProvider)  # the default needs no connection
    engine = _engine({"Nordhav": jira})

    assert jira.split_columns("Stories") == set()
    assert engine.split_columns("Nordhav", None, "Story") == set()
