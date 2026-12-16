"""Characterisation tests: the query editor's data-layer calls, pinned as they
behaved in 5.1.x — saved-query management, running the user's SQL, and the
syntax check.

Part of the Postgres-port oracle (docs/v6_implementation.md). Phase 3's
lockdown changed one pinned behaviour deliberately: user SQL can no longer
write (marked REVIEWED DIFF). The lockdown itself is tested in
test_pg_query_editor.py.
"""

import pytest

pytestmark = pytest.mark.postgres


def _saved(db) -> dict:
    df = db.get_query_list()
    return dict(zip(df["query_name"], df["query_sql"]))


def test_saved_query_lifecycle(db):
    db.insert_saved_query("mine", "select 1 as x")
    assert _saved(db)["mine"] == "select 1 as x"

    db.update_saved_query("mine", "select 2 as y")
    assert _saved(db)["mine"] == "select 2 as y"

    db.delete_saved_query("mine")
    assert "mine" not in _saved(db)


def test_saved_query_names_are_unique(db):
    db.insert_saved_query("mine", "select 1")

    with pytest.raises(Exception):
        db.insert_saved_query("mine", "select 2")
    assert _saved(db)["mine"] == "select 1"


def test_user_sql_returns_rows(db):
    df = db.run_user_query("select 1 as one, 'a' as letter")

    assert df.to_dict("records") == [{"one": 1, "letter": "a"}]


def test_user_sql_writes(db):
    """REVIEWED DIFF (Phase 3): user SQL runs on a read-only role and
    anything but a single SELECT is refused. 5.x (SQLite) let a write
    through: it committed and returned None."""
    db.insert_saved_query("mine", "select 1")

    with pytest.raises(ValueError, match="Only SELECT"):
        db.run_user_query("update saved_queries set query_sql = 'x' where query_name = 'mine'")
    assert _saved(db)["mine"] == "select 1"


def test_syntax_check_compiles_without_running(db):
    """REVIEWED DIFF (Phase 3): a write fails the check itself (5.x passed it
    as valid, without running it)."""
    db.insert_saved_query("mine", "select 1")

    with pytest.raises(ValueError, match="Only SELECT"):
        db.check_user_query("delete from saved_queries")

    assert "mine" in _saved(db)
    with pytest.raises(Exception):
        db.check_user_query("selec broken")
