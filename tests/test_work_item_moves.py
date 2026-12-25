"""A move reaches the tracker first (src/work_items.py, spec next-ui-build-7
D5): the tracker is called, and WorkTimer's copy (the cached row and the
engine's frame) is written only once it accepted. A refused move changes
nothing and answers the tracker's own message; with no connection the move
is refused.

On the Demo trackers (ticket 01), as the seed makes them: Demo Webshop
(Webshop on Agile, Data Platform on a Basic process) and Demo Helpdesk (the
Jira-like Demo, whose ids repeat the Webshop's), both on the tracker row
"Demo tracker", their items cached in a throwaway Postgres as a sync caches
them.
"""

import asyncio
import logging
import threading

import pandas as pd
import pytest

from src import board_data, work_items
from src.globals import TrackerEngine
from src.tracker_manager import TrackerManager
from src.trackers.demo import (DATA_PLATFORM, DONE_HALF, HELPDESK, REFUSED_ID, REFUSED_MESSAGE,
                               WEBSHOP)
from src.trackers.process import COMPLETED, IN_PROGRESS, PROPOSED, RESOLVED
from src.work_items import MoveResult

pytestmark = pytest.mark.postgres

_log = logging.getLogger("test_work_item_moves")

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


def _tracker(engine, customer, wid) -> pd.Series:
    """The item as its tracker holds it."""
    return engine.manager.clients[customer].fetch_work_items().set_index("id").loc[wid]


def _where(record) -> tuple:
    return (record["state"], record["board_column"], int(record["board_column_done"]))


def _refuse_calls(engine, customer, monkeypatch):
    """The customer's tracker fails the test if it is called."""
    def called(*args, **kwargs):
        raise AssertionError("the tracker was called")
    client = engine.manager.clients[customer]
    monkeypatch.setattr(client, "set_board_column", called)
    monkeypatch.setattr(client, "update_work_item_fields", called)


# ── accepted ────────────────────────────────────────────────────────────────


async def test_a_webshop_move_reaches_the_tracker_then_the_cache(engine, db):
    result = await work_items.move(engine, SHOP, 106, column="Active")

    assert result == MoveResult(True, "#106: New → Active",
                                {"board_column": "Active", "board_column_done": 0})
    assert _tracker(engine, SHOP, 106)["board_column"] == "Active"
    # The cache, matched by customer + id, and the engine's frame, which the
    # board reads: the column. Azure's move tells nothing of the state.
    assert _where(_cached(db, SHOP, 106)) == ("New", "Active", 0)
    assert _where(board_data.cached_row(engine, SHOP, 106)) == ("New", "Active", 0)
    # The Helpdesk's own 106 stays.
    assert _where(_cached(db, HELP, 106)) == ("In Progress", "In Progress", 0)


async def test_a_column_move_takes_the_card_out_of_a_done_half(engine, db):
    assert 109 in DONE_HALF and _where(_cached(db, SHOP, 109)) == ("Active", "Active", 1)

    result = await work_items.move(engine, SHOP, 109, column="Resolved")

    assert result.ok and result.fields == {"board_column": "Resolved", "board_column_done": 0}
    assert int(_tracker(engine, SHOP, 109)["board_column_done"]) == 0
    assert _cached(db, SHOP, 109)["board_column_done"] == 0
    assert board_data.cached_row(engine, SHOP, 109)["board_column_done"] == 0


async def test_a_move_on_the_task_level_changes_the_state(engine, db):
    # Task 105 has no board: its columns are its states.
    result = await work_items.move(engine, SHOP, 105, column="Active")

    assert result == MoveResult(True, "#105: New → Active", {"state": "Active"})
    assert _tracker(engine, SHOP, 105)["state"] == "Active"
    assert _cached(db, SHOP, 105)["state"] == "Active"
    row = board_data.cached_row(engine, SHOP, 105)
    assert (row["state"], row["state_category"]) == ("Active", IN_PROGRESS)


async def test_a_helpdesk_move_is_a_transition_that_moves_the_status(engine, db):
    # The status is the column: both are written, and the Done flag its sync
    # reads from the status's category.
    result = await work_items.move(engine, HELP, 102, column="Done")

    assert result == MoveResult(True, "#102: In Review → Done",
                                {"state": "Done", "board_column": "Done",
                                 "board_column_done": 1})
    assert _where(_tracker(engine, HELP, 102)) == ("Done", "Done", 1)
    assert _where(_cached(db, HELP, 102)) == ("Done", "Done", 1)
    assert board_data.cached_row(engine, HELP, 102)["state_category"] == COMPLETED
    assert _where(_cached(db, SHOP, 102)) == ("Active", "Active", 0)  # the Webshop's 102


# ── refused ─────────────────────────────────────────────────────────────────


async def test_the_refused_item_changes_nothing_and_answers_the_trackers_message(
        engine, db, caplog):
    before, frame = db.get_visible_devops_items(), engine.df
    refusal = f"{TRACKER} says “{REFUSED_MESSAGE}”"

    with caplog.at_level(logging.WARNING, logger=_log.name):
        tab = await work_items.move(engine, SHOP, REFUSED_ID, column="Active")
    combined = await work_items.move(engine, SHOP, REFUSED_ID, category=PROPOSED)

    assert tab == combined == MoveResult(False, refusal)
    pd.testing.assert_frame_equal(db.get_visible_devops_items(), before)
    assert engine.df is frame
    assert _where(_tracker(engine, SHOP, REFUSED_ID)) == ("Resolved", "Resolved", 0)
    # The user's log names the tracker and its message too.
    assert any(refusal in r.getMessage() and f"#{REFUSED_ID}" in r.getMessage()
               for r in caplog.records)


async def test_the_helpdesk_refusal_lists_the_statuses_its_workflow_allows(engine, db):
    before = db.get_visible_devops_items()

    result = await work_items.move(engine, HELP, 102, column="To Do")

    assert result == MoveResult(
        False, f"{TRACKER} says “The workflow allows no move from 'In Review' to 'To Do' "
               "(allowed: Done, In Progress)”")
    pd.testing.assert_frame_equal(db.get_visible_devops_items(), before)
    assert _tracker(engine, HELP, 102)["state"] == "In Review"


async def test_a_customer_with_no_connection_is_refused(engine, db):
    before = db.get_visible_devops_items()
    client = engine.manager.clients.pop(HELP)  # its connection failed

    result = await work_items.move(engine, HELP, 102, column="Done")

    assert result == MoveResult(False, f"Not connected to {TRACKER}", connected=False)
    assert client.fetch_work_items().set_index("id").loc[102, "state"] == "In Review"
    pd.testing.assert_frame_equal(db.get_visible_devops_items(), before)

    engine.manager = None  # the trackers still connect
    assert await work_items.move(engine, SHOP, 106, category=IN_PROGRESS) == MoveResult(
        False, f"Not connected to {TRACKER}", connected=False)
    assert await work_items.move(None, SHOP, 106, column="Active") == MoveResult(
        False, "Not connected to the tracker", connected=False)
    pd.testing.assert_frame_equal(db.get_visible_devops_items(), before)


def test_the_tracker_is_named_by_its_row_else_its_kind(engine):
    assert work_items.tracker_label(engine, SHOP) == TRACKER
    engine._tracker_names = {}  # a customer whose tracker row is not known
    assert work_items.tracker_label(engine, SHOP) == "Demo"
    del engine.manager.clients[SHOP]
    assert work_items.tracker_label(engine, SHOP) == work_items.UNKNOWN_TRACKER
    assert work_items.tracker_label(None, SHOP) == work_items.UNKNOWN_TRACKER


@pytest.mark.parametrize(("answer", "message"), [
    # The client's "Error: " label goes: the rest is the tracker's own text.
    ((False, "Error: TF401320: Rule Error for field Acceptance Criteria."),
     f"{TRACKER} says “TF401320: Rule Error for field Acceptance Criteria.”"),
    # A text that names the tracker, by its row or its kind, stays as it is.
    ((False, f"#106 isn't on a team board yet: open the board in {TRACKER} once"),
     f"#106 isn't on a team board yet: open the board in {TRACKER} once"),
    ((False, "The Demo tracker has no field X"), "The Demo tracker has no field X"),
    ((False, ""), f"{TRACKER} refused the move"),
    (RuntimeError("timed out"), f"Could not reach {TRACKER}: timed out"),
])
async def test_every_refusal_names_the_tracker(engine, db, monkeypatch, answer, message):
    before = db.get_visible_devops_items()

    def set_board_column(work_item_id, column_name):
        if isinstance(answer, Exception):
            raise answer
        return answer
    monkeypatch.setattr(engine.manager.clients[SHOP], "set_board_column", set_board_column)

    assert await work_items.move(engine, SHOP, 106, column="Active") == MoveResult(False, message)
    pd.testing.assert_frame_equal(db.get_visible_devops_items(), before)


# ── the combined board ──────────────────────────────────────────────────────


@pytest.mark.parametrize(("customer", "wid", "category", "state"), [
    (SHOP, 106, IN_PROGRESS, "Active"),      # Webshop's User Story, on Agile
    (SHOP, 205, IN_PROGRESS, "Doing"),       # Data Platform's Issue, on Basic
    (SHOP, 105, COMPLETED, "Closed"),        # an Agile Task
    (SHOP, 209, COMPLETED, "Done"),          # a Basic Task
    (HELP, 105, IN_PROGRESS, "In Progress"),  # the Helpdesk: by its statuses' names
])
async def test_a_combined_drop_gives_the_first_state_of_its_own_project(
        engine, db, customer, wid, category, state):
    source = _cached(db, customer, wid)["state"]

    result = await work_items.move(engine, customer, wid, category=category)

    assert (result.ok, result.message) == (True, f"#{wid}: {source} → {state}")
    assert result.fields["state"] == state
    assert _tracker(engine, customer, wid)["state"] == state
    assert _cached(db, customer, wid)["state"] == state
    row = board_data.cached_row(engine, customer, wid)
    assert (row["state"], row["state_category"]) == (state, category)


async def test_a_combined_drop_on_the_helpdesk_is_a_transition(engine, db):
    # In Review allows only In Progress or Done: To do is refused as a move
    # is, never saved as a field.
    result = await work_items.move(engine, HELP, 102, category=PROPOSED)

    assert result == MoveResult(
        False, f"{TRACKER} says “The workflow allows no move from 'In Review' to 'To Do' "
               "(allowed: Done, In Progress)”")
    assert _where(_cached(db, HELP, 102)) == ("In Review", "In Review", 0)

    done = await work_items.move(engine, HELP, 102, category=COMPLETED)
    assert done.fields == {"state": "Done", "board_column": "Done", "board_column_done": 1}
    assert _where(_cached(db, HELP, 102)) == ("Done", "Done", 1)


async def test_a_combined_drop_without_such_a_state_is_refused(engine, db, monkeypatch):
    _refuse_calls(engine, HELP, monkeypatch)

    result = await work_items.move(engine, HELP, 105, category=RESOLVED)

    assert result == MoveResult(False, f"{TRACKER} has no {RESOLVED} state for a Story")


# ── customer + id ───────────────────────────────────────────────────────────


async def test_the_same_id_in_two_customers_moves_only_the_right_one(engine, db):
    shop_before = _where(_cached(db, SHOP, 106))

    helpdesk = await work_items.move(engine, HELP, 106, column="In Review")

    assert helpdesk.ok
    assert _where(_cached(db, HELP, 106)) == ("In Review", "In Review", 0)
    assert _where(_cached(db, SHOP, 106)) == shop_before == ("New", "New", 0)
    assert _where(board_data.cached_row(engine, SHOP, 106)) == shop_before
    assert _tracker(engine, SHOP, 106)["state"] == "New"

    shop = await work_items.move(engine, SHOP, 106, column="Active")

    assert shop.ok
    assert _where(_cached(db, HELP, 106)) == ("In Review", "In Review", 0)
    assert _where(board_data.cached_row(engine, HELP, 106)) == ("In Review", "In Review", 0)
    assert _tracker(engine, HELP, 106)["state"] == "In Review"


# ── the rest ────────────────────────────────────────────────────────────────


async def test_blocking_calls_run_in_a_worker_thread(engine, monkeypatch):
    threads = []
    client = engine.manager.clients[SHOP]
    for name in ("set_board_column", "update_work_item_fields"):
        def record(*args, _call=getattr(client, name), **kwargs):
            threads.append(threading.current_thread())
            return _call(*args, **kwargs)
        monkeypatch.setattr(client, name, record)
    first_state = engine.first_state

    def state(*args):
        threads.append(threading.current_thread())
        return first_state(*args)
    monkeypatch.setattr(engine, "first_state", state)

    assert (await work_items.move(engine, SHOP, 106, column="Active")).ok
    assert (await work_items.move(engine, SHOP, 205, category=IN_PROGRESS)).ok

    assert len(threads) == 3
    assert threading.main_thread() not in threads


async def test_a_move_to_where_the_item_is_changes_nothing(engine, db, monkeypatch):
    _refuse_calls(engine, SHOP, monkeypatch)
    frame = engine.df

    assert await work_items.move(engine, SHOP, 106, column="New") == MoveResult(
        True, "#106 is in New already")
    assert await work_items.move(engine, SHOP, 106, category=PROPOSED) == MoveResult(
        True, "#106 is in New already")
    assert engine.df is frame


async def test_an_item_not_in_the_cache_is_not_sent(engine, monkeypatch):
    _refuse_calls(engine, SHOP, monkeypatch)

    result = await work_items.move(engine, SHOP, 999, column="Active")

    assert not result.ok and result.connected and "#999" in result.message
    with pytest.raises(ValueError):
        await work_items.move(engine, SHOP, 106)
    with pytest.raises(ValueError):
        await work_items.move(engine, SHOP, 106, column="Active", category=IN_PROGRESS)


async def test_a_cache_that_cannot_be_written_follows_at_the_next_sync(engine, monkeypatch):
    async def down(*args, **kwargs):
        raise RuntimeError("the database went away")
    monkeypatch.setattr(engine.query_engine, "function_db", down)
    frame = engine.df

    result = await work_items.move(engine, SHOP, 106, column="Active")

    assert result.ok and result.fields == {} and "next sync" in result.message
    assert _tracker(engine, SHOP, 106)["board_column"] == "Active"  # the tracker has it
    assert engine.df is frame


def test_the_demo_cases_this_file_relies_on():
    """Ticket 01's Demo: if these change, the cases above no longer test
    what they say."""
    assert REFUSED_ID == 107 and DONE_HALF == {109, 113}
    assert (WEBSHOP, DATA_PLATFORM, HELPDESK) == ("Webshop", "Data Platform", "Helpdesk")
