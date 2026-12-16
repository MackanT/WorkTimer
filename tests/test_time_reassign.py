"""Stopping a timer can re-assign the entry to another of the customer's projects."""

import pytest

pytestmark = pytest.mark.postgres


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
