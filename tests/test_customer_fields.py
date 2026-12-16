"""The per-customer fields (expected %, colour): saved on insert, and an update
changes only the fields it is given."""

import pytest

pytestmark = pytest.mark.postgres


def _fields(db, name="Acme") -> tuple:
    row = db.get_current_customer_details().set_index("customer_name").loc[name]
    return row["expected_work_pct"], row["color"]


def test_insert_customer_persists_new_fields(db):
    db.insert_customer(
        "Acme", "2026-01-01", 100,
        expected_work_pct=50, color="#38bdf8",
    )
    assert _fields(db) == (50, "#38bdf8")


def test_update_customer_updates_new_fields_and_leaves_others(db):
    db.insert_customer("Acme", "2026-01-01", 100, expected_work_pct=50, color="#111111")
    db.update_customer("Acme", "Acme", color="#222222")
    exp, col = _fields(db)
    assert exp == 50            # untouched (None arg)
    assert col == "#222222"
