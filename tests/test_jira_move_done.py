"""After a move, a Jira-like copy records done as the tracker does (spec
next-ui-build-7 D17's Q28; src/work_items.py).

On a tracker without a process (Jira, the Demo's Helpdesk) `board_column_done`
is the Done rule (work_tree.is_done): its sync sets it from the status
category. A move or a status change writes it the same way: 1 exactly when
the target status is among the tracker's Done category's statuses
(TrackerProvider.done_statuses, through TrackerEngine.done_statuses, case
aside), else 0, so a "Won't Do" counts and a "Done" outside the category does
not; where the tracker names none, the status's name decides (guess_category).
The engine also says, publicly, whether a customer's tracker has a process
(TrackerEngine.has_process), which work_tree.no_process reads.

On the Demo trackers (ticket 01), as the seed makes them: Demo Webshop and
Demo Helpdesk (the Jira-like Demo, whose ids repeat the Webshop's), both on
the tracker row "Demo tracker", their items cached in a throwaway Postgres as
a sync caches them. Fakes stand in for what the Demo can't do: other done
statuses than its Done.
"""

import asyncio
import logging
import threading

import pandas as pd
import pytest

from src import board_data, work_items, work_tree
from src import globals as wt_globals
from src.globals import TrackerEngine
from src.tracker_manager import TrackerManager
from src.trackers.demo import DONE_STATUSES, HELPDESK, STATUSES, WEBSHOP
from src.trackers.jira import JiraProvider

pytestmark = pytest.mark.postgres

_log = logging.getLogger("test_jira_move_done")

SHOP, HELP = "Demo Webshop", "Demo Helpdesk"
TRACKER = "Demo tracker"


class _QueryEngine:
    """The data layer as the engine calls it (QueryEngine.function_db): each
    call in a worker thread."""

    def __init__(self, db):
        self.db = db

    async def function_db(self, name, *args, **kwargs):
        return await asyncio.to_thread(getattr(self.db, name), *args, **kwargs)


def _row(customer, project):
    return {"customer_name": customer, "integration_type": "demo", "pat_token": None,
            "org_url": None, "tracker_project": project}


@pytest.fixture
def engine(db, monkeypatch):
    """The user's engine: both customers connected to the Demo tracker, their
    items synced into the cache and loaded as load_df loads them."""
    monkeypatch.setenv("WORKTIMER_DEMO", "1")
    for name in (SHOP, HELP):
        db.insert_customer(name, "2026-01-01", 1000)
    engine = TrackerEngine(query_engine=_QueryEngine(db), log_engine=_log)
    engine.manager = TrackerManager(pd.DataFrame([_row(SHOP, WEBSHOP), _row(HELP, HELPDESK)]),
                                    _log)
    engine._tracker_names = {SHOP: TRACKER, HELP: TRACKER}
    db.update_devops_data(pd.concat([c.fetch_work_items() for c in engine.manager.clients.values()],
                                    ignore_index=True), mode="replace")
    loop = asyncio.new_event_loop()  # its own loop: the tests' stays untouched
    try:
        loop.run_until_complete(engine.load_df())
    finally:
        loop.close()
    return engine


def _cached(db, customer, wid) -> dict:
    """The item's row in the cache (the database)."""
    df = db.get_visible_devops_items()
    return df[(df["customer_name"] == customer) & (df["id"] == wid)].iloc[0].to_dict()


def _where(record) -> tuple:
    return (record["state"], record["board_column"], int(record["board_column_done"]))


def _on_board(items, wid):
    return next((card for column in items.columns for card in column.cards if card.id == wid),
                None)


def _done_in_tree(engine, wid) -> bool:
    tree = work_tree.tree(engine, HELP, closed=True)
    return next(row for row in tree.rows if row.id == wid).done


def _done_statuses(engine, monkeypatch, statuses):
    """The Helpdesk's tracker names `statuses` as its Done category's (a
    fake: the Demo's is DONE_STATUSES)."""
    monkeypatch.setattr(engine.manager.clients[HELP], "done_statuses",
                        lambda project=None: statuses)


# ── a move ──────────────────────────────────────────────────────────────────


async def test_a_helpdesk_item_moved_to_done_is_done_in_the_copy(engine, db):
    assert _where(_cached(db, HELP, 102)) == ("In Review", "In Review", 0)

    done = await work_items.move(engine, HELP, 102, column="Done")

    assert done.fields == {"state": "Done", "board_column": "Done", "board_column_done": 1}
    assert _where(_cached(db, HELP, 102)) == ("Done", "Done", 1)
    board = board_data.tab_items(engine, HELP, "Story")
    assert _on_board(board, 102) is None and board.done.column == "Done"
    assert 102 in [card.id for card in board.done.recent]
    assert _done_in_tree(engine, 102)
    assert _where(_cached(db, SHOP, 102)) == ("Active", "Active", 0)  # the Webshop's 102

    back = await work_items.move(engine, HELP, 102, column="In Progress")

    assert back.fields == {"state": "In Progress", "board_column": "In Progress",
                           "board_column_done": 0}
    assert _where(_cached(db, HELP, 102)) == ("In Progress", "In Progress", 0)
    board = board_data.tab_items(engine, HELP, "Story")
    assert _on_board(board, 102).column == "In Progress"
    assert 102 not in [card.id for card in board.done.recent]
    assert not _done_in_tree(engine, 102)


async def test_the_done_flag_is_the_trackers_done_category_not_the_name(
        engine, db, monkeypatch):
    """A status in the tracker's Done category is done whatever it is called
    (as a "Won't Do"), matched case aside; one outside it is not, even named
    Done (D17's Q29: a misconfigured workflow)."""
    _done_statuses(engine, monkeypatch, frozenset({"in review"}))

    review = await work_items.move(engine, HELP, 106, column="In Review")
    named_done = await work_items.move(engine, HELP, 105, column="Done")

    assert review.fields["board_column_done"] == 1
    assert named_done.fields["board_column_done"] == 0
    assert _where(_cached(db, HELP, 106)) == ("In Review", "In Review", 1)
    assert _where(_cached(db, HELP, 105)) == ("Done", "Done", 0)
    assert _done_in_tree(engine, 106) and not _done_in_tree(engine, 105)


async def test_without_done_statuses_the_status_name_decides(engine, db, monkeypatch):
    _done_statuses(engine, monkeypatch, None)  # a tracker that names none

    assert (await work_items.move(engine, HELP, 102, column="Done")).fields[
        "board_column_done"] == 1
    assert (await work_items.move(engine, HELP, 106, column="In Review")).fields[
        "board_column_done"] == 0


async def test_an_azure_move_still_writes_0(engine, db):
    # The Webshop has a process: its flag is a split column's Done half, and
    # a move leaves it, whatever the column (its done column included).
    result = await work_items.move(engine, SHOP, 113, column="Closed")

    assert result.fields == {"state": "Closed", "board_column": "Closed", "board_column_done": 0}
    assert _where(_cached(db, SHOP, 113)) == ("Closed", "Closed", 0)


async def test_the_done_statuses_are_asked_in_a_worker_thread(engine, monkeypatch):
    threads = []

    def done_statuses(project=None):
        threads.append(threading.current_thread())
        return DONE_STATUSES
    monkeypatch.setattr(engine.manager.clients[HELP], "done_statuses", done_statuses)

    assert (await work_items.move(engine, HELP, 102, column="Done")).ok

    assert threads and threading.main_thread() not in threads


# ── a status change, and a load ─────────────────────────────────────────────


async def test_a_helpdesk_status_update_records_done_by_its_category(engine, db, monkeypatch):
    done = await work_items.update(engine, HELP, 105, {"state": "Done"})

    assert done.fields == {"state": "Done", "board_column": "Done", "board_column_done": 1}
    assert _where(_cached(db, HELP, 105)) == ("Done", "Done", 1)

    _done_statuses(engine, monkeypatch, frozenset({"In Review"}))
    review = await work_items.update(engine, HELP, 106, {"state": "In Review"})

    assert review.fields == {"state": "In Review", "board_column": "In Review",
                             "board_column_done": 1}
    assert _done_in_tree(engine, 106)


async def test_a_load_writes_the_done_flag_by_its_category(engine, db, monkeypatch):
    # Someone moved 105 in the tracker since the last sync.
    assert engine.manager.clients[HELP].set_board_column(105, "Done")[0]
    _done_statuses(engine, monkeypatch, frozenset({"done"}))

    detail = await work_items.load(engine, HELP, 105)

    assert (detail.state, detail.column, detail.done_half) == ("Done", "Done", False)
    assert _where(_cached(db, HELP, 105)) == ("Done", "Done", 1)


# ── the engine ──────────────────────────────────────────────────────────────


def test_the_engine_passes_the_done_statuses_on(engine, caplog):
    assert engine.done_statuses(HELP) == DONE_STATUSES == {"Done"}
    assert set(DONE_STATUSES) <= set(STATUSES)
    assert engine.done_statuses(SHOP) is None  # the Azure-like Demo names none
    assert engine.done_statuses("Nobody") is None
    assert engine.done_statuses("") is None

    client = engine.manager.clients[HELP]

    def broken(project=None):
        raise RuntimeError("the statuses went away")
    client.done_statuses = broken
    with caplog.at_level(logging.ERROR, logger=_log.name):
        assert engine.done_statuses(HELP) is None
    assert any("the statuses went away" in r.getMessage() for r in caplog.records)

    del engine.manager.clients[HELP]  # not connected
    assert engine.done_statuses(HELP) is None


def test_has_process_is_public_and_no_process_reads_it(engine):
    def before(customer):  # no_process as it read the private record
        if engine.connected(customer):
            return engine.process(customer) is None
        return getattr(engine, "_has_process", {}).get(customer) is False

    assert (engine.has_process(SHOP), engine.has_process(HELP)) == (True, False)
    assert (engine.has_process("Nobody"), engine.has_process("")) == (None, None)

    # A disconnected Jira-like customer: the record setup_manager read from
    # its customers row before connecting.
    del engine.manager.clients[HELP]
    engine._has_process = {HELP: wt_globals._has_process(_row(HELP, HELPDESK))}
    assert not engine.connected(HELP) and engine.has_process(HELP) is False

    # A Jira customer that never connected (its token is refused, say).
    jira = {"customer_name": "Jira Co", "integration_type": "jira",
            "pat_token": "me@example.invalid:token", "org_url": "x.atlassian.net",
            "tracker_project": "ABC"}
    engine._has_process["Jira Co"] = wt_globals._has_process(jira)
    assert engine.has_process("Jira Co") is False

    for customer in (SHOP, HELP, "Jira Co", "Nobody", ""):
        assert work_tree.no_process(engine, customer) == before(customer), customer
    assert work_tree.no_process(engine, HELP) and work_tree.no_process(engine, "Jira Co")
    assert not work_tree.no_process(engine, SHOP) and not work_tree.no_process(None, HELP)

    engine._has_process = {}  # nothing known
    assert engine.has_process(HELP) is None and not work_tree.no_process(engine, HELP)


def test_a_jira_connections_process_is_none(engine):
    # A connected Jira customer (its connection made without a network): no
    # process, as JiraProvider says.
    engine.manager.clients["Jira Co"] = JiraProvider("me@example.invalid", "token",
                                                     "https://x.atlassian.net", _log, "ABC")
    assert engine.has_process("Jira Co") is False
    assert work_tree.no_process(engine, "Jira Co")
