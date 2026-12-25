"""Each customer uses only its own tracker (spec next-ui-build-7 D3).

A customer whose tracker is down keeps its own types, levels and state
categories, from its cached items: before, it borrowed another customer's
connection (`self._client(customer) or self._client()`), so a Jira customer
offline beside an Azure DevOps one got Azure's Epic / Issue / Task. The
engine also says whether a customer is connected, names its tracker row
(known when the connection failed too), and passes on the board columns its
tracker splits into a Doing and a Done half.

Fakes only: no network, no database.
"""

import logging
from types import SimpleNamespace

import pandas as pd
from azure.devops.v7_1.work.models import BoardColumn

from src import globals as wt_globals
from src.globals import TrackerEngine
from src.tracker_manager import AzureDevOpsClient, TrackerManager
from src.trackers.base import DEFAULT_TYPE_HIERARCHY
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
    connection, those of the customer's own cached task level — before, none."""
    engine = _engine()

    assert engine.task_types("Nordhav") == ("Sub-task",)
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
                {"customer_name": "Nordhav", "pat_token": "token",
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
