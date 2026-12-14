"""The SQLite engine, src/database.py — since 6.4.0 only the 5.x importer's.

The app runs on Postgres (src/pg_database.py; its tests use `db`). This
engine stays for one job: src/importer_v5.py opens a copy of a 5.x file with
it, and its initialize_db() first brings an older file to the 5.x shape:
the schema auto-migration and the start-up migrations, tested here, and the
three 5.1.x repairs, which have their own files
(test_running_timer_wage_change.py, test_raise_keeps_customer_settings.py,
test_relink_lost_project.py). These tests use the `sqlite_db` fixture.

They are also the regression tests of the AUDIT.md fixes made in 5.x.
"""

import sqlite3
from datetime import datetime, timedelta

import pandas as pd
import pytest

from src.database import Database
from src.pat_crypto import decrypt_pat


# ── Schema init & migration (§7.5) ──────────────────────────────────────────


def test_fresh_db_has_no_schema_drift(sqlite_db):
    """A freshly initialized DB must validate clean (triggers come from one source)."""
    res = sqlite_db.validate_and_migrate_schema(auto_migrate=False)
    assert not res["missing_columns"]
    assert not res["missing_triggers"]
    assert not res["outdated_triggers"]
    assert not res["errors"]


def test_all_expected_triggers_present(sqlite_db):
    names = {
        r[0]
        for r in sqlite_db.conn.execute(
            "select name from sqlite_master where type='trigger'"
        ).fetchall()
    }
    assert {
        "trigger_time_after_update",
        "trigger_time_insert_row",
        "trigger_time_update_row",
    } <= names


def test_outdated_trigger_is_recreated_then_stable(sqlite_db):
    """Plant a stale trigger; auto-migrate must recreate it and then report clean."""
    sqlite_db.execute_query("drop trigger if exists trigger_time_insert_row")
    sqlite_db.execute_query(
        """
        create trigger trigger_time_insert_row
        after insert on time
        for each row
        begin
            update time
            set bonus = ifnull((
                    select bonus_percent from bonus
                    where current_date between start_date and ifnull(end_date, '2099-12-31')
                ), 0)
            where time_id = new.time_id;
        end;
        """
    )
    res = sqlite_db.validate_and_migrate_schema(auto_migrate=True)
    assert res["outdated_triggers"] == ["trigger_time_insert_row"]
    assert any(m.get("action") == "recreated" for m in res["applied_migrations"])

    # Running again must find no drift (normalization has to be stable).
    res2 = sqlite_db.validate_and_migrate_schema(auto_migrate=False)
    assert not res2["outdated_triggers"]
    assert not res2["missing_triggers"]


def test_legacy_devops_table_gets_missing_columns(tmp_path, null_logger):
    """An old bare devops table must gain the columns added in later versions."""
    path = str(tmp_path / "legacy.db")
    raw = sqlite3.connect(path)
    raw.execute(
        "create table devops (customer_name text, type text, id integer, "
        "title text, state text, parent_id integer)"
    )
    raw.commit()
    raw.close()

    db = Database(path, null_logger)
    db.initialize_db()
    cols = {r[1] for r in db.conn.execute("PRAGMA table_info(devops)").fetchall()}
    assert {
        "board_column",
        "board_column_done",
        "assigned_to",
        "changed_date",
        "priority",
    } <= cols
    db.close()


def test_tasks_table_has_no_foreign_keys(sqlite_db):
    """Old FKs referenced non-unique columns; they were dropped."""
    ddl = sqlite_db.fetch_query(
        "select sql from sqlite_master where type='table' and name='tasks'"
    ).iloc[0]["sql"]
    assert "foreign key" not in ddl.lower()


def test_busy_timeout_is_set(sqlite_db):
    assert sqlite_db.conn.execute("PRAGMA busy_timeout").fetchone()[0] == 5000


def test_dates_horizon_extends_when_close(tmp_path, null_logger):
    """The dates table auto-extends so reports don't go blank past its end."""
    path = str(tmp_path / "dates.db")
    db = Database(path, null_logger)
    db.initialize_db()
    # Fresh horizon is 2030-12-31 (today + 1y is still < 2030).
    assert db.fetch_query("select max(date) as m from dates").iloc[0]["m"] == "2030-12-31"

    # Simulate an aged DB whose horizon is within a year of today, then re-init.
    horizon_cut = (datetime.now() + timedelta(days=60)).strftime("%Y-%m-%d")
    db.execute_query("delete from dates where date > ?", (horizon_cut,))
    db.initialize_db()
    new_max = db.fetch_query("select max(date) as m from dates").iloc[0]["m"]
    assert new_max > "2030-01-01"
    # No duplicate date_keys introduced by the extension.
    counts = db.fetch_query(
        "select count(*) c, count(distinct date_key) d from dates"
    ).iloc[0]
    assert int(counts["c"]) == int(counts["d"])
    db.close()


# ── insert_task tuple contract (§1.1) ────────────────────────────────────────


def test_insert_task_returns_three_tuple(sqlite_db):
    ok, msg, task = sqlite_db.insert_task(title="Test task")
    assert ok is True
    assert isinstance(task, dict) and task["title"] == "Test task"


def test_delete_task_removes_it(sqlite_db):
    _, _, task = sqlite_db.insert_task(title="ToDelete")
    tid = task["task_id"]
    ok, _msg = sqlite_db.delete_task(tid)
    assert ok is True
    remaining = sqlite_db.fetch_query(
        "select count(*) c from tasks where task_id = ?", (tid,)
    )
    assert int(remaining.iloc[0]["c"]) == 0


def test_delete_missing_task_reports_failure(sqlite_db):
    ok, _msg = sqlite_db.delete_task(999999)
    assert ok is False


# ── Backdated bonus uses the entry date, not today (§7.6) ────────────────────


def _seed_customer_project(db, wage=100):
    db.execute_query(
        "insert into customers (customer_name, start_date, wage, is_current) "
        "values ('C', '2025-01-01', ?, 1)",
        (wage,),
    )
    cid = int(db.fetch_query("select customer_id from customers").iloc[0]["customer_id"])
    db.execute_query(
        "insert into projects (customer_id, project_name, is_current) values (?, 'P', 1)",
        (cid,),
    )
    pid = int(db.fetch_query("select project_id from projects").iloc[0]["project_id"])
    return cid, pid


def test_backdated_entry_gets_historic_bonus_rate(sqlite_db):
    cid, pid = _seed_customer_project(sqlite_db)
    sqlite_db.insert_bonus("2025-01-01", 10)  # 10% through 2025
    sqlite_db.insert_bonus("2026-01-01", 20)  # 20% from 2026

    sqlite_db.insert_manual_time_row(cid, pid, "2025-06-01 10:00", "2025-06-01 12:00")
    sqlite_db.insert_manual_time_row(cid, pid, "2026-06-01 10:00", "2026-06-01 12:00")

    rows = sqlite_db.fetch_query("select date_key, bonus from time order by date_key")
    assert abs(rows.iloc[0]["bonus"] - 0.10) < 1e-9  # 2025 entry -> 10%
    assert abs(rows.iloc[1]["bonus"] - 0.20) < 1e-9  # 2026 entry -> 20%


def test_manual_time_row_fires_both_triggers(sqlite_db):
    cid, pid = _seed_customer_project(sqlite_db)
    sqlite_db.insert_manual_time_row(cid, pid, "2026-08-01 10:00", "2026-08-01 12:00")
    row = sqlite_db.fetch_query(
        "select total_time, customer_name, project_name from time"
    ).iloc[0]
    assert abs(row["total_time"] - 2.0) < 1e-3
    assert row["customer_name"] == "C" and row["project_name"] == "P"


# ── DevOps write-through cache is customer-scoped (§1.8) ──────────────────────


def test_devops_field_update_is_customer_scoped(sqlite_db):
    df = pd.DataFrame(
        [
            {"customer_name": "A", "type": "User Story", "id": 1, "title": "a",
             "state": "New", "parent_id": None, "board_column": "New",
             "board_column_done": 0, "assigned_to": "", "changed_date": "", "priority": 2},
            {"customer_name": "B", "type": "User Story", "id": 1, "title": "b",
             "state": "New", "parent_id": None, "board_column": "New",
             "board_column_done": 0, "assigned_to": "", "changed_date": "", "priority": 2},
        ]
    )
    sqlite_db.update_devops_data(df, mode="replace")
    sqlite_db.update_devops_item_fields(1, {"board_column": "Done"}, customer_name="A")

    res = sqlite_db.fetch_query(
        "select customer_name, board_column from devops order by customer_name"
    )
    assert res.iloc[0]["board_column"] == "Done"  # A moved
    assert res.iloc[1]["board_column"] == "New"  # B (same id) untouched


def test_devops_rows_hidden_for_disabled_customers(sqlite_db):
    sqlite_db.execute_query(
        "insert into customers (customer_name, start_date, wage, is_current) "
        "values ('A', '2025-01-01', 100, 1), ('B', '2025-01-01', 100, 0)"
    )
    df = pd.DataFrame(
        [
            {"customer_name": "A", "type": "User Story", "id": 1, "title": "a",
             "state": "New", "parent_id": None, "board_column": "New",
             "board_column_done": 0, "assigned_to": "", "changed_date": "", "priority": 2},
            {"customer_name": "B", "type": "User Story", "id": 2, "title": "b",
             "state": "New", "parent_id": None, "board_column": "New",
             "board_column_done": 0, "assigned_to": "", "changed_date": "", "priority": 2},
        ]
    )
    sqlite_db.update_devops_data(df, mode="replace")

    # Disabled B's cached rows stay in the table but are not visible.
    visible = sqlite_db.get_visible_devops_items()
    assert set(visible["customer_name"]) == {"A"}
    assert len(sqlite_db.fetch_query("select * from devops")) == 2

    # Re-enabling brings them straight back — no resync needed.
    sqlite_db.execute_query("update customers set is_current = 1 where customer_name = 'B'")
    visible = sqlite_db.get_visible_devops_items()
    assert set(visible["customer_name"]) == {"A", "B"}


# ── Partial updates don't wipe omitted fields (§9) ───────────────────────────


def test_backdated_entry_gets_bonus_of_its_own_date(sqlite_db):
    # The insert trigger must resolve bonus by the ENTRY's date, not today's
    # (audit 7.6) — a backdated manual entry is priced with the rate that
    # was valid when the work happened.
    sqlite_db.execute_query(
        "insert into customers (customer_name, start_date, wage, is_current) "
        "values ('C', '2025-01-01', 100, 1)"
    )
    cid = int(sqlite_db.fetch_query("select customer_id from customers").iloc[0, 0])
    sqlite_db.execute_query(
        "insert into projects (customer_id, project_name, is_current) "
        "values (?, 'P', 1)",
        (cid,),
    )
    sqlite_db.execute_query(
        "insert into bonus (bonus_percent, start_date, end_date) "
        "values (0.1, '2026-01-01', '2026-01-31')"
    )
    sqlite_db.execute_query(
        "insert into bonus (bonus_percent, start_date, end_date) "
        "values (0.2, '2026-02-01', null)"  # the CURRENT rate
    )
    pid = int(sqlite_db.fetch_query("select project_id from projects").iloc[0, 0])
    sqlite_db.execute_query(
        "insert into time (customer_id, project_id, date_key, start_time, "
        "end_time) values (?, ?, 20260115, "
        "'2026-01-15 08:00:00', '2026-01-15 10:00:00')",
        (cid, pid),
    )
    row = sqlite_db.fetch_query("select bonus, user_bonus, total_time from time").iloc[0]
    assert abs(float(row["bonus"]) - 0.1) < 1e-9      # January's rate
    assert abs(float(row["total_time"]) - 2.0) < 1e-6
    assert abs(float(row["user_bonus"]) - 20.0) < 1e-6  # 0.1 * 100 * 2h


def test_update_customer_ignores_legacy_credential_args(sqlite_db):
    # Credentials moved to the trackers table; the legacy org_url/pat_token
    # args must be accepted (old callers) but change nothing and not error.
    sqlite_db.execute_query(
        "insert into customers (customer_name, start_date, wage, is_current) "
        "values ('C', '2025-01-01', 100, 1)"
    )
    sqlite_db.update_customer("C", "C2", org_url="org", pat_token="tok")
    row = sqlite_db.fetch_query("select customer_name from customers").iloc[0]
    assert row["customer_name"] == "C2"
    assert "pat_token" not in sqlite_db._get_table_columns("customers")


def test_update_project_leaves_omitted_git_id(sqlite_db):
    cid, pid = _seed_customer_project(sqlite_db)
    sqlite_db.execute_query("update projects set git_id = 42 where project_id = ?", (pid,))
    sqlite_db.update_project("C", "P", "P2")  # git_id omitted -> unchanged
    row = sqlite_db.fetch_query("select project_name, git_id from projects").iloc[0]
    assert row["project_name"] == "P2" and int(row["git_id"]) == 42

    sqlite_db.update_project("C", "P2", "P2", new_git_id=7)
    assert int(sqlite_db.fetch_query("select git_id from projects").iloc[0]["git_id"]) == 7


# ── SQL identifier / table validation (security surface) ─────────────────────


def test_validate_identifier_accepts_and_rejects(sqlite_db):
    assert sqlite_db._validate_identifier("customer_id") == "customer_id"
    for bad in ("1bad", "a-b", "drop table x", "", "a;b"):
        with pytest.raises(ValueError):
            sqlite_db._validate_identifier(bad)


def test_validate_query_edit_table_whitelist(sqlite_db):
    for good in ("time", "customers", "projects"):
        assert sqlite_db._validate_query_edit_table(good) == good
    for bad in ("devops", "bonus", "sqlite_master"):
        with pytest.raises(ValueError):
            sqlite_db._validate_query_edit_table(bad)


def test_update_data_from_query_rejects_bad_column(sqlite_db):
    with pytest.raises(ValueError):
        sqlite_db.update_data_from_query(
            table_name="time",
            pk_data=("time_id", 1),
            **{"evil-col": "x"},
        )


# ── Start-up migrations: an older 5.x file brought to the 5.x shape ─────────
# What the importer relies on: src/importer_v5.py calls initialize_db() on a copy
# of the user's file before reading its tables.


def test_billing_round_minutes_column_dropped_on_startup(tmp_path, null_logger):
    """A pre-5.1.0 database carries customers.billing_round_minutes; the
    startup migration must drop it (and not re-add it via the schema
    auto-migration)."""
    path = str(tmp_path / "c.db")
    db = Database(path, null_logger)
    db.initialize_db()

    # Simulate the legacy schema: re-add the column with a value in it.
    con = sqlite3.connect(path)
    con.execute("alter table customers add column billing_round_minutes integer")
    con.commit()
    con.close()

    db2 = Database(path, null_logger)
    db2.initialize_db()

    con = sqlite3.connect(path)
    cols = [r[1] for r in con.execute("pragma table_info(customers)").fetchall()]
    con.close()
    assert "billing_round_minutes" not in cols


def test_token_expires_column_added_on_startup(tmp_path, null_logger):
    """A pre-5.1.0 trackers table lacks token_expires; the schema
    auto-migration must add it."""
    path = str(tmp_path / "t.db")
    db = Database(path, null_logger)
    db.initialize_db()

    con = sqlite3.connect(path)
    con.execute("alter table trackers drop column token_expires")
    con.commit()
    con.close()

    db2 = Database(path, null_logger)
    db2.initialize_db()

    con = sqlite3.connect(path)
    cols = [r[1] for r in con.execute("pragma table_info(trackers)").fetchall()]
    con.close()
    assert "token_expires" in cols


def test_old_db_gains_integration_type_column(tmp_path, null_logger):
    """A pre-5.0.4 customers table must gain integration_type (default devops)."""
    path = str(tmp_path / "old.db")
    con = sqlite3.connect(path)
    con.execute(
        "create table customers (customer_id integer primary key autoincrement, "
        "customer_name text, start_date datetime, wage real, pat_token text, "
        "org_url text, is_current integer)"
    )
    con.execute(
        "insert into customers (customer_name, is_current) values ('Old', 1)"
    )
    con.commit()
    con.close()

    Database(path, null_logger).initialize_db()

    con = sqlite3.connect(path)
    val = con.execute(
        "select integration_type from customers where customer_name = 'Old'"
    ).fetchone()[0]
    con.close()
    assert val == "devops"  # backfilled by the column default


def test_tracker_project_column_rename_migration(sqlite_db):
    db = sqlite_db
    # Simulate a pre-rename database, then run the startup migration.
    db.execute_query(
        "insert into customers (customer_name, start_date, wage, "
        "tracker_project, is_current) values ('C', '2026-01-01', 100, "
        "'ProjX', 1)"
    )
    db.execute_query(
        "alter table customers rename column tracker_project to devops_project"
    )
    db._rename_legacy_columns()
    cols = db._get_table_columns("customers")
    assert "tracker_project" in cols and "devops_project" not in cols
    assert (
        db.fetch_query("select tracker_project from customers").iloc[0, 0]
        == "ProjX"
    )
    db._rename_legacy_columns()  # idempotent


def _make_legacy(db, specs):
    """Simulate a pre-split database: re-add the retired credential columns
    and stamp legacy credentials onto customers (unlinked)."""
    cols = db._get_table_columns("customers")
    if "pat_token" not in cols:
        db.execute_query("alter table customers add column pat_token text")
    if "org_url" not in cols:
        db.execute_query("alter table customers add column org_url text")
    for cname, org, pat, itype in specs:
        db.execute_query(
            "update customers set org_url = ?, pat_token = ?, "
            "integration_type = ?, tracker_id = null where customer_name = ?",
            (org, pat, itype, cname),
        )


def test_migration_encrypts_legacy_customer_pats(sqlite_db, null_logger):
    # The startup sweep over a pre-split customers table (the credential
    # columns were dropped, so re-create the legacy shape).
    db = sqlite_db
    db.insert_customer("C1", "2026-01-01", 100)
    _make_legacy(db, [("C1", "org", "legacy-pat", "devops")])

    db._encrypt_plaintext_pats()
    val = db.fetch_query(
        "select pat_token from customers where is_current = 1"
    ).iloc[0, 0]
    assert val.startswith("enc:")
    assert decrypt_pat(val, db.db_file, null_logger) == "legacy-pat"


def test_migration_creates_and_dedupes_trackers(sqlite_db):
    db = sqlite_db
    # Legacy world: credentials embedded on the customer rows, no links.
    db.insert_customer("A", "2026-01-01", 100)
    db.insert_customer("B", "2026-01-01", 100)
    db.insert_customer("J", "2026-01-01", 100)
    _make_legacy(db, [
        ("A", "sharedorg", "sharedpat", "devops"),
        ("B", "sharedorg", "sharedpat", "devops"),
        ("J", "site.atlassian.net", "me@x.com:tok", "jira"),
    ])

    # The startup sequence: encrypt → link → drop.
    db._encrypt_plaintext_pats()
    db._migrate_customer_trackers()

    trackers = db.fetch_query(
        "select tracker_id, tracker_name, integration_type from trackers"
    )
    # A and B share credentials → one tracker; J gets its own. Dedupe works
    # on the DECRYPTED PATs (identical plaintext, distinct ciphertexts).
    assert len(trackers) == 2
    assert set(trackers["integration_type"]) == {"devops", "jira"}

    links = db.fetch_query(
        "select customer_name, tracker_id from customers where is_current = 1"
    ).set_index("customer_name")["tracker_id"]
    assert links["A"] == links["B"]
    assert links["J"] != links["A"]

    # Everyone linked → the legacy columns get dropped …
    db._drop_legacy_customer_credentials()
    assert "pat_token" not in db._get_table_columns("customers")
    assert "org_url" not in db._get_table_columns("customers")
    # … and the repaired default 'customers' query is stored normalized
    # (dedented — raw source indentation once leaked into the query page).
    q = db.fetch_query(
        "select query_sql from queries where query_name = 'customers'"
    ).iloc[0, 0]
    assert q == q.strip() and "\n     customer_id" in q

    # … and the second run of the whole sequence is a no-op.
    db._encrypt_plaintext_pats()
    db._migrate_customer_trackers()
    db._drop_legacy_customer_credentials()
    assert len(db.fetch_query("select * from trackers")) == 2


def test_connection_join_prefers_tracker_credentials(sqlite_db, null_logger):
    db = sqlite_db
    db.insert_tracker("T1", "jira", "site.atlassian.net", "e@x.com:tok")
    db.insert_customer("C1", "2026-01-01", 100, tracker_name="T1")
    db.insert_customer("C2", "2026-01-01", 100)  # unlinked, legacy creds
    db.insert_customer("C3", "2026-01-01", 100)  # no connection at all
    # Pre-split leftovers: stale credentials on the linked C1, real legacy
    # credentials on the unlinked C2.
    _make_legacy(db, [("C2", "legacyorg", "legacypat", "devops")])
    db.execute_query(
        "update customers set org_url = 'old-org', pat_token = 'old-pat' "
        "where customer_name = 'C1'"
    )

    df = db.get_tracker_connections().set_index("customer_name")
    assert df.loc["C1", "org_url"] == "site.atlassian.net"  # tracker wins
    assert df.loc["C1", "integration_type"] == "jira"
    assert decrypt_pat(df.loc["C1", "pat_token"], db.db_file, null_logger) == "e@x.com:tok"
    assert df.loc["C2", "org_url"] == "legacyorg"           # fallback path
    assert df.loc["C2", "integration_type"] == "devops"
    assert "C3" not in df.index

    # The drop is BLOCKED while an unlinked customer still needs the fallback…
    db._drop_legacy_customer_credentials()
    assert "pat_token" in db._get_table_columns("customers")

    # …and proceeds once nothing does; the query flips to tracker-only.
    db.execute_query(
        "update customers set org_url = null, pat_token = null "
        "where customer_name = 'C2'"
    )
    db._drop_legacy_customer_credentials()
    assert "pat_token" not in db._get_table_columns("customers")
    df = db.get_tracker_connections()
    assert set(df["customer_name"]) == {"C1"}
