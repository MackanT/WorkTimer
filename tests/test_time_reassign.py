"""Stopping a timer can re-assign the entry to another of the customer's projects.

The data layer's stop_timer (the API's stop) also logs the entry for a work
item, stored in the stop's own transaction (spec next-ui-build-1, B15).
"""

from datetime import datetime
from zoneinfo import ZoneInfo

import pandas as pd
import pytest

from src.pg_database import InvalidStop

pytestmark = pytest.mark.postgres

STOCKHOLM = ZoneInfo("Europe/Stockholm")  # the user's zone by default


def _setup(db):
    db.insert_customer("Acme", "2026-01-01", 100)
    db.insert_project("Acme", "generic")
    db.insert_project("Acme", "specific")
    projects = db.get_data_input_list().set_index("project_name")
    cid = int(projects.loc["generic", "customer_id"])
    return cid, int(projects.loc["generic", "project_id"]), int(projects.loc["specific", "project_id"])


def _entries(db) -> list[dict]:
    """Every time entry (deleted ones too) with its project's name, oldest first."""
    return db.fetch_query(
        """
        select te.key_time_entry as time_id, te.fk_project as project_id, p.project_name,
               te.comment, te.ended_at, te.duration_hours as total_time, te.deleted_at
        from time_entries te join projects p on p.key_project = te.fk_project
        order by te.key_time_entry
        """).to_dict("records")


def _work_item(db, key: int):
    """The entry's work item (None without one) and whether it ended."""
    row = db.fetch_query("select bk_work_item, ended_at is not null as ended "
                         "from time_entries where key_time_entry = %s", (key,)).iloc[0]
    return (None if pd.isna(row.bk_work_item) else int(row.bk_work_item)), bool(row.ended)


def test_stop_timer_reassigns_project(db):
    cid, gen, spe = _setup(db)
    db.insert_time_row(cid, gen)  # start on generic
    db.insert_time_row(cid, gen, comment="done", new_project_id=spe)  # stop + move

    [e] = _entries(db)
    assert e["project_id"] == spe          # entry moved to the specific project
    assert e["project_name"] == "specific"  # and reports (by project) follow it
    assert e["comment"] == "done"
    assert e["ended_at"] is not None  # timer is stopped


def test_stop_timer_without_move_keeps_project(db):
    cid, gen, spe = _setup(db)
    db.insert_time_row(cid, gen)  # start
    db.insert_time_row(cid, gen, comment="x")  # stop, no re-assignment

    [e] = _entries(db)
    assert (e["project_id"], e["project_name"]) == (gen, "generic")


def test_stop_timer_with_custom_end_time(db):
    cid, gen, spe = _setup(db)
    db.insert_timer_start_row(cid, gen, "2026-01-05T08:00")   # started 08:00
    db.insert_time_row(cid, gen, end_time="2026-01-05T09:30")  # stopped 09:30

    [e] = _entries(db)
    assert e["ended_at"] is not None
    assert abs(float(e["total_time"]) - 1.5) < 1e-6  # 1h30m billed, not "now - start"


def test_stop_timer_with_a_work_item_stores_the_stop_and_the_work_item(db):
    cid, gen, spe = _setup(db)
    db.insert_timer_start_row(cid, gen, "2026-01-05T08:00")

    row = db.stop_timer(gen, datetime(2026, 1, 5, 9, 30, tzinfo=STOCKHOLM), "done",
                        new_project_id=spe, git_id=1234)

    [e] = _entries(db)
    assert (row.time_id, row.project_id, row.hours) == (e["time_id"], spe, 1.5)
    assert (e["project_id"], e["comment"]) == (spe, "done")
    assert _work_item(db, e["time_id"]) == (1234, True)


def test_stop_timer_without_a_work_item_keeps_the_entrys(db):
    cid, gen, spe = _setup(db)
    db.insert_timer_start_row(cid, gen, "2026-01-05T08:00")
    db.insert_timer_start_row(cid, spe, "2026-01-05T08:00")
    [first, second] = _entries(db)
    db.update_time_entry(second["time_id"], git_id=77)  # set while it runs

    db.stop_timer(gen, datetime(2026, 1, 5, 9, 0, tzinfo=STOCKHOLM))
    db.stop_timer(spe, datetime(2026, 1, 5, 9, 0, tzinfo=STOCKHOLM), "x")

    assert _work_item(db, first["time_id"]) == (None, True)
    assert _work_item(db, second["time_id"]) == (77, True)


@pytest.mark.parametrize("refused", ["before the start", "moved to another customer"])
def test_a_failed_stop_with_a_work_item_leaves_the_entry_running_without_it(db, refused):
    cid, gen, spe = _setup(db)
    db.insert_customer("Globex", "2026-01-01", 120)
    db.insert_project("Globex", "ops")
    ops = int(db.get_data_input_list().set_index("project_name").loc["ops", "project_id"])
    db.insert_timer_start_row(cid, gen, "2026-01-05T08:00")
    stop = ({"ended_at": datetime(2026, 1, 5, 7, 59, tzinfo=STOCKHOLM)}
            if refused == "before the start" else
            {"ended_at": datetime(2026, 1, 5, 9, 0, tzinfo=STOCKHOLM), "new_project_id": ops})

    with pytest.raises(InvalidStop):
        db.stop_timer(gen, comment="never", git_id=1234, **stop)

    [e] = _entries(db)
    assert _work_item(db, e["time_id"]) == (None, False)
    assert (e["project_id"], e["comment"]) == (gen, None)


def test_update_time_entry_edits_times_and_comment(db):
    cid, gen, spe = _setup(db)
    db.insert_timer_start_row(cid, gen, "2026-01-05T08:00")
    db.insert_time_row(cid, gen, comment="orig")  # stop
    [e] = _entries(db)

    db.update_time_entry(
        e["time_id"], start_time="2026-01-05T08:00", end_time="2026-01-05T10:00",
        comment="fixed",
    )
    [e] = _entries(db)
    assert abs(float(e["total_time"]) - 2.0) < 1e-6  # re-priced from the new times
    assert e["comment"] == "fixed"


def test_delete_time_entry_removes_it(db):
    cid, gen, spe = _setup(db)
    db.insert_timer_start_row(cid, gen, "2026-01-05T08:00")
    db.insert_time_row(cid, gen, end_time="2026-01-05T09:00")  # stop
    [e] = _entries(db)

    db.delete_time_entry(e["time_id"])
    assert db.get_completed_entries(cid, gen, 20260105, 20260105).empty
    assert _entries(db)[0]["deleted_at"] is not None  # kept as history (soft delete)
