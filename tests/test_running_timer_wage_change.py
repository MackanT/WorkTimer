"""The 5.x importer's engine: the repair of timers orphaned by a wage change
(``Database._repoint_orphaned_timers``).

In 5.x (SQLite) a wage change gave the customer a new customer_id, and before
5.1.1 a timer running at the time stayed on the old id, where the Time Tracker
could neither see nor stop it. ``Database.initialize_db()`` repairs that, and
the importer (src/importer_v5.py) runs it on every 5.x file before reading
it — so these tests run on that SQLite engine (`sqlite_db`). The app itself
runs on Postgres, where a wage change keeps the customer's key; a running
timer there is in tests/test_char_time_tracking.py.
"""

import pytest


def _ids(db, customer: str, project: str) -> tuple[int, int]:
    """(customer_id, project_id) for the customer's current version."""
    df = db.get_data_input_list()
    row = df[
        (df.customer_name == customer)
        & (df.c_current == 1)
        & (df.project_name == project)
    ]
    assert len(row) == 1
    return int(row.iloc[0].customer_id), int(row.iloc[0].project_id)


def _running(db) -> list[int]:
    """customer_id of every running entry, oldest first."""
    return db.fetch_query(
        "select customer_id from time where end_time is null order by time_id"
    )["customer_id"].astype(int).tolist()


@pytest.fixture
def acme(sqlite_db):
    sqlite_db.insert_customer("Acme", "2026-01-01", 1000)
    sqlite_db.insert_project("Acme", "Build")
    return sqlite_db


def _orphan_the_running_timer(db, old_id):
    """Recreate the pre-5.1.1 state: the running entry left on the old id."""
    db.execute_query(
        "update time set customer_id = ? where end_time is null", (old_id,)
    )


def test_startup_reattaches_timers_orphaned_before_the_fix(acme):
    db = acme
    old_id, pid = _ids(db, "Acme", "Build")
    db.insert_timer_start_row(old_id, pid, "2026-09-01 09:00")
    db.insert_customer("Acme", "2026-09-01", 1200)
    new_id, _ = _ids(db, "Acme", "Build")
    _orphan_the_running_timer(db, old_id)

    db.initialize_db()  # runs at every startup

    assert _running(db) == [new_id]
    db.initialize_db()  # idempotent
    assert _running(db) == [new_id]


def test_startup_repair_lets_the_tracker_stop_a_duplicate_timer_too(acme):
    """Anyone already hit may have ticked the box and started a second timer.
    After the repair both sit on the current id; each tracker click stops the
    newest running one, so two clicks clear both."""
    db = acme
    old_id, pid = _ids(db, "Acme", "Build")
    db.insert_timer_start_row(old_id, pid, "2026-09-01 09:00")
    db.insert_customer("Acme", "2026-09-01", 1200)
    new_id, _ = _ids(db, "Acme", "Build")
    _orphan_the_running_timer(db, old_id)
    db.insert_timer_start_row(new_id, pid, "2026-09-01 10:00")  # the duplicate

    db.initialize_db()
    assert _running(db) == [new_id, new_id]

    db.insert_time_row(new_id, pid, end_time="2026-09-01 11:00")
    db.insert_time_row(new_id, pid, end_time="2026-09-01 11:00")
    assert _running(db) == []


def test_startup_repair_leaves_other_running_timers_alone(sqlite_db):
    """A customer with no raise, and a disabled customer's timer on its latest
    version, are not orphans."""
    db = sqlite_db
    db.insert_customer("Acme", "2026-01-01", 1000)
    db.insert_project("Acme", "Build")
    db.insert_customer("Beta", "2026-01-01", 800)
    db.insert_project("Beta", "Ops")
    acme_id, build = _ids(db, "Acme", "Build")
    beta_id, ops = _ids(db, "Beta", "Ops")
    db.insert_timer_start_row(acme_id, build, "2026-09-01 09:00")
    db.insert_timer_start_row(beta_id, ops, "2026-09-01 09:00")
    db.disable_customer("Beta")

    db.initialize_db()

    assert _running(db) == [acme_id, beta_id]
