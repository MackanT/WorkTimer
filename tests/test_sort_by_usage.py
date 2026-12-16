"""The Time Tracker's "sort by usage": each customer's hours per project over
the last 60 days (get_recent_project_hours).

Regression (5.1.2): in 5.x it summed by the customer version an entry was
logged under, so right after a raise the current version saw next to nothing.
That case — entries before a raise — is in tests/test_char_time_tracking.py
(``test_recent_hours_include_entries_before_a_wage_change``).
"""

from datetime import datetime, timedelta

import pytest

pytestmark = pytest.mark.postgres


def _ids(db, customer: str) -> tuple[int, dict]:
    df = db.get_data_input_list()
    rows = df[df.customer_name == customer]
    return int(rows.iloc[0].customer_id), dict(zip(rows.project_name, rows.project_id.astype(int)))


def _usage(db, customer: str) -> dict:
    """{project name: hours}; a project of another customer shows by its id."""
    cid, projects = _ids(db, customer)
    names = {pid: name for name, pid in projects.items()}
    rows = db.get_recent_project_hours(cid)
    return {names.get(int(r.project_id), int(r.project_id)): round(float(r.h), 2)
            for r in rows.itertuples()}


def _log(db, customer, project, day, start, end):
    cid, projects = _ids(db, customer)
    db.insert_manual_time_row(cid, projects[project], f"{day} {start}", f"{day} {end}")


def test_usage_is_per_customer_and_last_60_days(db):
    recent = (datetime.now() - timedelta(days=5)).strftime("%Y-%m-%d")
    old = (datetime.now() - timedelta(days=90)).strftime("%Y-%m-%d")
    for c in ("Acme", "Beta"):
        db.insert_customer(c, "2025-01-01", 1000)
        db.insert_project(c, "Work")
    _log(db, "Acme", "Work", recent, "09:00", "11:00")
    _log(db, "Acme", "Work", old, "09:00", "17:00")
    _log(db, "Beta", "Work", recent, "09:00", "10:00")

    assert _usage(db, "Acme") == {"Work": 2.0}
