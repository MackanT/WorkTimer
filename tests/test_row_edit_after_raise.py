"""The query editor's row edit of a time entry logged before its customer's
raise.

Regression (5.1.2): in 5.x a raise gave the customer a new id and moved its
projects there, but an entry kept the id it was logged under, so the dialog's
project list came up empty and an Update wrote project_id 0. On Postgres a
raise is a new wage period of the same customer; these pin that the dialog
and its save still work for such an entry, at the entry's own wage. (Moving
an entry to another project, and refusing an unknown one, are in
tests/test_pg_database.py.)
"""

import pytest

pytestmark = pytest.mark.postgres


def _ids(db, customer: str, project: str) -> tuple[int, int]:
    df = db.get_data_input_list()
    row = df[(df.customer_name == customer) & (df.project_name == project)]
    assert len(row) == 1
    return int(row.iloc[0].customer_id), int(row.iloc[0].project_id)


def _entry(db) -> dict:
    return db.fetch_query(
        """
        select te.key_time_entry as time_id, te.fk_project as project_id, p.project_name,
               te.duration_hours as total_time, te.wage_snapshot as wage, te.cost
        from time_entries te join projects p on p.key_project = te.fk_project
        """).to_dict("records")[0]


@pytest.fixture
def pre_raise_entry(db):
    """A 2 h Acme/Build entry logged at 1000/h, then a raise to 1200/h."""
    db.insert_customer("Acme", "2026-01-01", 1000)
    db.insert_project("Acme", "Build")
    db.insert_project("Acme", "Support")
    cid, build = _ids(db, "Acme", "Build")
    db.insert_manual_time_row(cid, build, "2026-08-03 09:00", "2026-08-03 11:00")
    db.insert_customer("Acme", "2026-09-01", 1200)
    return db, _entry(db)["time_id"]


def test_dialog_lists_the_customers_projects_for_a_pre_raise_entry(pre_raise_entry):
    db, time_id = pre_raise_entry
    row = db.get_query_edit_data("time", time_id).iloc[0]

    df = db.get_sibling_project_names(int(row["project_id"]))

    assert set(df["project_name"]) == {"Build", "Support"}


def test_saving_a_pre_raise_entry_keeps_its_project(pre_raise_entry):
    db, time_id = pre_raise_entry
    _, build = _ids(db, "Acme", "Build")

    # What the dialog's Update button sends: the project, a new end time.
    db.update_data_from_query(
        table_name="time", pk_data=("time_id", time_id), project_name="Build",
        start_time="2026-08-03 09:00:00", end_time="2026-08-03 12:00:00",
        comment="fixed end", git_id=0,
    )

    e = _entry(db)
    assert (e["project_id"], e["project_name"]) == (build, "Build")
    assert e["total_time"] == pytest.approx(3.0, abs=1e-6)
    assert (e["wage"], e["cost"]) == (1000, pytest.approx(3000, abs=0.005))  # its own wage
