"""The importer (v6 Phase 4): a WorkTimer 5.x database — built here with the
5.x engine itself — or a v6 export, into the Postgres account. The report's
numbers must match; anything v6 would refuse stops the import.
"""

import logging

import pandas as pd
import pytest

psycopg = pytest.importorskip("psycopg")
from psycopg.conninfo import make_conninfo  # noqa: E402

from src import importer  # noqa: E402
from src.database import Database  # noqa: E402
from src.pg_database import PgDatabase  # noqa: E402

pytestmark = pytest.mark.postgres


def _quiet():
    log = logging.getLogger("tests.importer.v5")
    log.handlers = [logging.NullHandler()]
    log.propagate = False
    return log


def _ids(v5, customer, project):
    df = v5.get_data_input_list()
    row = df[(df.customer_name == customer) & (df.project_name == project) & (df.c_current == 1)]
    return int(row.iloc[0].customer_id), int(row.iloc[0].project_id)


@pytest.fixture
def v5_file(tmp_path):
    """A 5.x database in its own folder (its own .pat_key)."""
    folder = tmp_path / "v5"
    folder.mkdir()
    path = folder / "worktimer.db"
    v5 = Database(str(path), _quiet())
    v5.initialize_db()
    v5.insert_bonus("2026-01-01", 10)
    v5.insert_tracker("Ops DevOps", "devops", org_url="ops", pat_token="the-pat")
    v5.insert_customer("Acme", "2026-01-01", 1000, tracker_name="Ops DevOps",
                       tracker_project="PLAT", expected_work_pct=50, color="#ff0000")
    v5.insert_customer("Beta", "2026-01-01", 800)
    v5.insert_customer("Gamma", "2026-01-01", 500)
    for customer, project, git in [("Acme", "Build", 101), ("Acme", "Support", None),
                                   ("Beta", "Ops", None), ("Gamma", "Misc", None)]:
        v5.insert_project(customer, project, git_id=git)
    manual = [
        ("Acme", "Build", "2026-08-03 09:00", "2026-08-03 10:20", 101),  # 1333.33
        ("Acme", "Support", "2026-08-04 09:00", "2026-08-04 11:00", None),
        ("Beta", "Ops", "2026-08-05 09:00", "2026-08-05 12:00", 0),
        ("Gamma", "Misc", "2026-08-06 09:00", "2026-08-06 10:00", None),
        ("Beta", "Ops", "2026-10-25 02:30", "2026-10-25 03:30", None),  # the repeated hour
        ("Beta", "Ops", "2026-03-29 02:30", "2026-03-29 03:30", None),  # the skipped hour
    ]
    for customer, project, start, end, git in manual:
        v5.insert_manual_time_row(*_ids(v5, customer, project), start, end, git_id=git)
    v5.insert_customer("Acme", "2026-09-01", 1200)  # a raise: a new version
    v5.insert_manual_time_row(*_ids(v5, "Acme", "Build"), "2026-09-02 09:00", "2026-09-02 11:00")
    v5.insert_timer_start_row(*_ids(v5, "Beta", "Ops"), "2026-09-03 08:00")
    v5.disable_customer("Gamma")
    ok, _, parent = v5.insert_task("Release", customer_name="Acme", project_name="Build")
    v5.insert_task("Notes", customer_name="Acme")
    task_id = int(parent["task_id"])
    v5.execute_query("insert into tasks (title, parent_task_id, customer_name) values (?, ?, ?)",
                     ("Changelog", task_id, "Acme"))
    v5.insert_task("Old client work", customer_name="Nobody Ltd")
    v5.insert_saved_query("mine", "select * from time")
    v5.update_devops_data(pd.DataFrame([
        {"customer_name": "Acme", "type": "Epic", "id": 7, "title": "Platform", "state": "Active",
         "changed_date": "2026-09-01T10:00:00Z"}]), mode="append")
    v5.close()
    return path


def _report(db, path, **kw):
    prepared = importer.prepare(str(path), db, **kw)
    assert prepared.problems == [], prepared.problems
    return prepared, importer.load(prepared, db)


def test_a_5x_database_arrives_with_the_same_numbers(db, v5_file):
    prepared, result = _report(db, v5_file)

    assert prepared.kind == "5.x database"
    assert result["match"].all(), result.to_string()
    assert result["customer"].tolist() == ["Acme", "Beta", "Gamma"]
    acme = result[result.customer == "Acme"].iloc[0]
    assert (acme.entries_after, acme.cost_after) == (3, 1333.33 + 2000 + 2400)


def test_a_customers_versions_become_one_customer_with_wage_periods(db, v5_file):
    _report(db, v5_file)

    customers = db.fetch_query("select customer_name, color, tracker_project, is_enabled "
                               "from customers order by customer_name").to_dict("records")
    assert [(c["customer_name"], c["is_enabled"]) for c in customers] == [
        ("Acme", True), ("Beta", True), ("Gamma", False)]
    assert (customers[0]["color"], customers[0]["tracker_project"]) == ("#ff0000", "PLAT")
    wages = db.fetch_query(
        "select w.wage, w.valid_from::text, w.valid_to::text from customer_wages w "
        "join customers c on c.key_customer = w.fk_customer where c.customer_name = 'Acme' "
        "order by w.valid_from").values.tolist()
    assert wages == [[1000, "2026-01-01", "2026-08-31"], [1200, "2026-09-01", None]]
    # Every entry reaches Acme through its project — no second Acme.
    assert db.fetch_query("select count(*) as n from customers where customer_name = 'Acme'").n[0] == 1


def test_snapshots_are_copied_and_times_become_utc(db, v5_file):
    _report(db, v5_file)
    entries = db.fetch_query(
        """
        select te.started_at, te.ended_at, te.fk_date, te.duration_hours, te.wage_snapshot,
               te.bonus_pct_snapshot, te.cost, te.user_bonus, te.bk_work_item, p.project_name
        from time_entries te join projects p on p.key_project = te.fk_project
        order by te.key_time_entry
        """).to_dict("records")

    first = entries[0]  # 1 h 20 min at 1000/h, logged before the raise
    assert (first["duration_hours"], first["wage_snapshot"], first["cost"], first["user_bonus"]) == (
        1.3333, 1000, 1333.33, 133.33)
    assert first["started_at"].isoformat() == "2026-08-03T07:00:00+00:00"
    assert (first["bk_work_item"], first["fk_date"]) == (101, 20260803)
    assert pd.isna(entries[2]["bk_work_item"])  # git_id 0: no work item
    after_raise = next(e for e in entries if e["fk_date"] == 20260902)
    assert (after_raise["wage_snapshot"], after_raise["cost"]) == (1200, 2400)
    running = next(e for e in entries if pd.isna(e["ended_at"]))
    assert pd.isna(running["duration_hours"]) and pd.isna(running["cost"])


@pytest.mark.parametrize("day, started_utc, hours", [
    ("20261025", "2026-10-25T00:30:00+00:00", 1.0),  # 02:30 twice: the first one (CEST)
    ("20260329", "2026-03-29T01:30:00+00:00", 1.0),  # 02:30 never happened: read as CET
])
def test_dst_entries_keep_their_billed_duration(db, v5_file, day, started_utc, hours):
    """5.x billed naive clock time; the duration is copied as billed."""
    _report(db, v5_file)
    [e] = db.fetch_query("select started_at, duration_hours from time_entries "
                         "where fk_date = %s", (int(day),)).to_dict("records")

    assert (e["started_at"].isoformat(), e["duration_hours"]) == (started_utc, hours)


def test_queries_and_work_items_come_along(db, v5_file):
    prepared, _ = _report(db, v5_file)

    assert "mine" in db.get_query_list()["query_name"].tolist()
    assert db.get_visible_devops_items()["title"].tolist() == ["Platform"]
    assert any("rewrite them" in n for n in prepared.notes)


def test_a_5x_files_tasks_are_skipped_and_counted(db, v5_file):
    """WorkTimer no longer has to-do tasks (6.4.0): the import goes on without them."""
    prepared, result = _report(db, v5_file)

    assert "4 tasks skipped (WorkTimer no longer has tasks)" in prepared.notes
    assert "tasks" not in prepared.counts
    assert result["match"].all(), result.to_string()


def test_an_older_exports_tasks_are_skipped_and_counted(db, v5_file, tmp_path):
    """An export from before 6.4.0 has a tasks table (still format_version 1)."""
    import gzip
    import json

    _report(db, v5_file)
    path = db.backup_to(str(tmp_path / "export.json.gz"))
    with gzip.open(path, "rt", encoding="utf-8") as f:
        export = json.load(f)
    acme = next(c["key_customer"] for c in export["tables"]["customers"]
                if c["customer_name"] == "Acme")
    export["tables"]["tasks"] = [
        {"key_task": 1, "fk_user": 1, "fk_customer": acme, "fk_parent_task": None,
         "title": "Release", "status": "To Do", "created_at": "2026-09-01T07:00:00+00:00"},
        {"key_task": 2, "fk_user": 1, "fk_customer": acme, "fk_parent_task": 1,
         "title": "Changelog", "status": "Done", "created_at": "2026-09-01T07:05:00+00:00"},
    ]
    with gzip.open(path, "wt", encoding="utf-8") as f:
        json.dump(export, f)

    prepared = importer.prepare(path, db)
    result = importer.load(prepared, db, replace=True)

    assert prepared.kind == "v6 export"
    assert "2 tasks skipped (WorkTimer no longer has tasks)" in prepared.notes
    assert "tasks" not in prepared.counts
    assert result["match"].all(), result.to_string()


def test_tracker_tokens_come_along_with_the_5x_key(db, v5_file):
    _report(db, v5_file, pat_key_file=str(v5_file.parent / ".pat_key"))

    assert db.get_tracker_credentials("Ops DevOps") == ("devops", "ops", "the-pat")
    assert db.get_trackers().iloc[0]["pat_token"].startswith("enc:")  # this server's key


def test_without_the_5x_key_tokens_are_left_out(db, v5_file):
    prepared, _ = _report(db, v5_file)

    assert any("re-enter" in n and "Ops DevOps" in n for n in prepared.notes)
    assert db.get_tracker_credentials("Ops DevOps") == ("devops", "ops", "")


def _break_bonus(path, sql):
    v5 = Database(str(path), _quiet())
    v5.execute_query(sql)
    v5.close()


@pytest.mark.parametrize("sql, message", [
    ("update bonus set end_date = '2025-05-31' where bonus_id = 1", "ends (2025-05-31) before it starts"),
    ("insert into bonus (bonus_percent, start_date, end_date) values (0.2, '2026-03-01', null)",
     "overlap"),
])
def test_bonus_periods_v6_would_refuse_stop_the_import(db, v5_file, sql, message):
    _break_bonus(v5_file, sql)

    prepared = importer.prepare(str(v5_file), db)

    assert any(message in p for p in prepared.problems), prepared.problems
    with pytest.raises(ValueError, match="Fix these first"):
        importer.load(prepared, db)
    assert db.account_is_empty()


def test_only_an_empty_account_unless_replacing(db, v5_file):
    _report(db, v5_file)
    prepared = importer.prepare(str(v5_file), db)

    with pytest.raises(ValueError, match="already has data"):
        importer.load(prepared, db)
    result = importer.load(prepared, db, replace=True)
    assert result["match"].all()
    assert db.fetch_query("select count(*) as n from customers").n[0] == 3  # not six


def test_a_v6_export_round_trips(db, v5_file, pg_schema_db, tmp_path):
    _report(db, v5_file)
    export = db.backup_to(str(tmp_path / "export.json.gz"))
    with psycopg.connect(pg_schema_db) as admin:
        user2 = admin.execute("insert into users (bk_user) values ('two') returning key_user").fetchone()[0]
    other = PgDatabase(db.pools, db.log_engine, user_key=user2, secrets_dir=str(tmp_path))

    prepared, result = _report(other, export)

    assert prepared.kind == "v6 export"
    assert result["match"].all(), result.to_string()
    mine = db.import_totals()
    theirs = other.import_totals()
    assert mine.equals(theirs)


def test_entries_that_lost_their_project_are_kept(db, v5_file):
    v5 = Database(str(v5_file), _quiet())
    v5.execute_query("update time set project_id = 0, project_name = null "
                     "where customer_name = 'Gamma'")
    v5.close()

    prepared, result = _report(db, v5_file)

    assert result["match"].all()
    assert any("(no project)" in n for n in prepared.notes)


def test_work_item_ids_stored_as_blobs_are_read(db, v5_file):
    """Found in a real 5.x file: some git_ids are 8-byte little-endian BLOBs."""
    v5 = Database(str(v5_file), _quiet())
    v5.execute_query("update time set git_id = ? where git_id = 101",
                     ((2433).to_bytes(8, "little"),))
    v5.close()

    _report(db, v5_file)

    assert db.fetch_query("select bk_work_item from time_entries "
                          "where bk_work_item is not null").bk_work_item.tolist() == [2433]


def test_an_entry_is_dated_by_its_start_even_if_5x_cached_another_day(db, v5_file):
    """Found in a real 5.x file: a start edited later left date_key a day off."""
    v5 = Database(str(v5_file), _quiet())
    v5.execute_query("update time set date_key = 20260804 where start_time like '2026-08-03%'")
    v5.close()

    prepared, _ = _report(db, v5_file)

    assert db.fetch_query("select count(*) as n from time_entries where fk_date = 20260803").n[0] == 1
    assert any("dated by their start time" in n for n in prepared.notes)


def test_the_file_is_never_changed(db, v5_file):
    before = v5_file.read_bytes()
    _report(db, v5_file)
    assert v5_file.read_bytes() == before


def test_other_files_are_refused(db, tmp_path):
    other = tmp_path / "notes.txt"
    other.write_text("hello")
    with pytest.raises(ValueError, match="Not a WorkTimer"):
        importer.prepare(str(other), db)


def test_the_command_line(db, v5_file, pg_schema_db, pg_logins, monkeypatch, capsys, tmp_path):
    monkeypatch.setenv("DATABASE_URL", make_conninfo(
        pg_schema_db, user="worktimer_app", password=pg_logins["worktimer_app"]))
    monkeypatch.chdir(tmp_path)  # the CLI's PAT key lives in ./data

    assert importer.main([str(v5_file), "--dry-run"]) == 0
    assert "5.x database: trackers: 1, customers: 3" in capsys.readouterr().out
    assert db.account_is_empty()

    assert importer.main([str(v5_file)]) == 0
    out = capsys.readouterr().out
    assert "Acme" in out and "False" not in out
    assert importer.main([str(v5_file)]) == 2  # not empty now
    assert importer.main([str(v5_file), "--replace"]) == 0


def test_the_reports_check_compares_every_month(db, v5_file):
    from datetime import date

    _report(db, v5_file)
    months = importer.compare_reports(str(v5_file), db, today=date(2026, 10, 31))

    assert months["month"].tolist()[0] == "2026-03" and months["month"].tolist()[-1] == "2026-10"
    assert months["match"].all(), months.to_string()
    august = months[months.month == "2026-08"].iloc[0]
    assert (august.entries_5x, august.cost_5x, august.cost_v6) == (4, 6233.33, 6233.33)


def test_the_reports_check_notices_a_difference(db, v5_file):
    from datetime import date

    _report(db, v5_file)
    db.execute_query("update time_entries set cost = cost + 1 where fk_date = 20260803")

    months = importer.compare_reports(str(v5_file), db, today=date(2026, 10, 31))

    assert months.set_index("month").loc["2026-08", "match"] == False  # noqa: E712
    assert months["match"].sum() == len(months) - 1


def test_a_zipped_data_folder_brings_its_notes_tokens_and_settings(db, v5_file, tmp_path):
    """Onboarding (v6 Phase 6): one zip of the 5.x data folder, its config
    folder beside it."""
    import zipfile

    bundle_zip = tmp_path / "worktimer-data.zip"
    with zipfile.ZipFile(bundle_zip, "w") as zf:
        zf.write(v5_file, "data/worktimer.db")
        zf.write(v5_file.parent / ".pat_key", "data/.pat_key")
        zf.writestr("data/notes/plan.md", "# Plan")
        zf.writestr("data/notes/plan_assets/img_1.png", b"png")
        zf.writestr("config/time_settings.yml", "rounding_minutes: 15\n")

    prepared, result = _report(db, bundle_zip)

    assert prepared.kind == "5.x data folder (zip)"
    assert result["match"].all(), result.to_string()
    assert not any("re-enter" in n for n in prepared.notes)  # the zip's key read the token
    assert db.get_tracker_credentials("Ops DevOps") == ("devops", "ops", "the-pat")
    assert (prepared.counts["notes"], prepared.counts["note_images"],
            prepared.counts["settings_files"]) == (1, 1, 1)
    assert prepared.note_files["plan.md"] == b"# Plan"


def _paste(db, *rows, rates=None) -> str:
    """An Excel paste import of (day, customer, project, hours) rows; its batch."""
    from datetime import date as day_of
    from decimal import Decimal

    from src.paste_import import Entry

    entries = [Entry(n, day_of.fromisoformat(d), c, p, Decimal(str(h)), None, None, "")
               for n, (d, c, p, h) in enumerate(rows, start=2)]
    return db.import_pasted_entries(entries, rates=rates)["import_batch"]


def test_excels_earlier_imports_come_along_in_a_v6_export(db, v5_file, pg_schema_db, tmp_path):
    """Spec next-ui-build-6 D2: a restore, or a v6 export's import, lists
    Excel's earlier imports and can undo them."""
    _report(db, v5_file)
    first = _paste(db, ("2026-10-05", "Acme", "Build", 2), ("2026-10-06", "Delta", "Ops", 1),
                   rates={"Delta": 900})
    second = _paste(db, ("2026-10-07", "Beta", "Ops", 3))
    db.undo_import(second)
    export = db.backup_to(str(tmp_path / "export.json.gz"))
    with psycopg.connect(pg_schema_db) as admin:
        user2 = admin.execute("insert into users (bk_user) values ('two') returning key_user").fetchone()[0]
    other = PgDatabase(db.pools, db.log_engine, user_key=user2, secrets_dir=str(tmp_path))

    prepared, result = _report(other, export)

    assert result["match"].all(), result.to_string()
    imports = other.get_imports()
    assert imports.equals(db.get_imports())
    assert imports.import_batch.tolist() == [second, first]
    assert imports.entries.tolist() == [0, 2]  # the undone one stays undone
    assert other.undo_import(first) == 2
    assert other.undo_import(second) == 0
    assert db.get_imports().entries.tolist() == [0, 2]  # the export's account keeps its own


def test_a_file_without_import_batches_imports_as_before(db, v5_file):
    prepared, result = _report(db, v5_file)

    assert not any("import_batch" in e for e in prepared.export["tables"]["time_entries"])
    assert result["match"].all(), result.to_string()
    assert db.get_imports().empty


def test_a_files_counts_are_the_accounts_once_it_is_loaded(db, v5_file, pg_schema_db, tmp_path):
    """The Restore and Import dialogs' five rows (spec next-ui-build-6 D2):
    importer.export_counts counts a file as PgDatabase.account_counts counts
    the account it is loaded into: deleted entries and saved queries, and the
    default saved queries, left out."""
    prepared, _ = _report(db, v5_file)

    assert prepared.account_counts == db.account_counts() == {
        "customers": 3, "projects": 4, "time_entries": 8, "trackers": 1, "saved_queries": 1}
    assert prepared.running == 1  # Beta's timer started in 5.x

    _paste(db, ("2026-10-05", "Acme", "Build", 2))
    db.undo_import(_paste(db, ("2026-10-06", "Acme", "Build", 1)))
    db.insert_saved_query("gone", "select 2")
    db.delete_saved_query("gone")
    export = db.backup_to(str(tmp_path / "export.json.gz"))
    with psycopg.connect(pg_schema_db) as admin:
        user2 = admin.execute("insert into users (bk_user) values ('two') returning key_user").fetchone()[0]
    other = PgDatabase(db.pools, db.log_engine, user_key=user2, secrets_dir=str(tmp_path))
    exported = importer.prepare(str(export), other)

    assert len(exported.export["tables"]["time_entries"]) == 10  # the undone one too
    assert exported.account_counts == db.account_counts() == {
        "customers": 3, "projects": 4, "time_entries": 9, "trackers": 1, "saved_queries": 1}
    assert exported.running == 1
    importer.load(exported, other)
    assert other.account_counts() == exported.account_counts


# ── Both apps' Import: the before-import backup (spec next-ui-build-6 D3) ───
#
# NiceGUI's import card (Settings → Data → Import) and POST
# /api/data/import/confirm both import through load_with_backup, and write a
# zip's notes and settings through import_bundle.place_files.


def _backups(tmp_path):
    """User 1's backups folder, beside the db_file the helpers are given."""
    return tmp_path / "data" / "backups"


def _db_file(tmp_path) -> str:
    return str(tmp_path / "data" / "worktimer.db")


def test_replace_everything_saves_the_account_as_a_before_import_backup_first(db, v5_file,
                                                                              tmp_path):
    import gzip
    import json

    from src.services.backups import backup_tag, list_backups

    _report(db, v5_file)
    db.insert_customer("Delta", "2026-01-01", 900)
    changed = db.account_counts()
    prepared = importer.prepare(str(v5_file), db)

    loaded = importer.load_with_backup(prepared, db, _db_file(tmp_path), replace=True)

    assert loaded.result["match"].all(), loaded.result.to_string()
    assert loaded.backup.parent == _backups(tmp_path)
    assert loaded.backup.name.endswith("_before-import.json.gz")
    assert backup_tag(loaded.backup.name) == "before-import"
    assert list_backups(_db_file(tmp_path)) == [loaded.backup]
    with gzip.open(loaded.backup, "rt", encoding="utf-8") as f:
        assert importer.export_counts(json.load(f)) == changed  # what the account held
    assert db.account_counts() == prepared.account_counts


def test_an_import_into_an_empty_account_takes_no_backup(db, v5_file, tmp_path):
    prepared = importer.prepare(str(v5_file), db)

    loaded = importer.load_with_backup(prepared, db, _db_file(tmp_path))

    assert loaded.backup is None
    assert loaded.result["match"].all(), loaded.result.to_string()
    assert not _backups(tmp_path).exists()


def test_an_account_with_data_is_not_replaced_unless_asked_and_gets_no_backup(db, v5_file,
                                                                              tmp_path):
    _report(db, v5_file)
    held = db.account_counts()
    prepared = importer.prepare(str(v5_file), db)

    with pytest.raises(importer.NeedsReplace, match="already has data"):
        importer.load_with_backup(prepared, db, _db_file(tmp_path))

    assert db.account_counts() == held
    assert not _backups(tmp_path).exists()


def test_an_empty_account_is_loaded_without_replace_even_when_asked(db, v5_file, tmp_path,
                                                                    monkeypatch):
    asked = []
    import_export = db.import_export

    def spy(data, replace=False):
        asked.append(replace)
        return import_export(data, replace=replace)

    monkeypatch.setattr(db, "import_export", spy)
    prepared = importer.prepare(str(v5_file), db)

    loaded = importer.load_with_backup(prepared, db, _db_file(tmp_path), replace=True)

    assert asked == [False]
    assert loaded.backup is None
    assert loaded.result["match"].all(), loaded.result.to_string()
    assert not _backups(tmp_path).exists()


@pytest.mark.parametrize("replace", [True, False])
def test_data_that_arrives_after_the_emptiness_check_is_kept(db, v5_file, tmp_path,
                                                             monkeypatch, replace):
    """Found empty, then written to before the import's transaction (another
    tab, the API): the data layer's own check refuses, as for an account with
    data, and nothing is deleted or backed up."""
    _report(db, v5_file)
    db.insert_customer("Delta", "2026-01-01", 900)
    held = db.account_counts()
    prepared = importer.prepare(str(v5_file), db)
    monkeypatch.setattr(db, "account_is_empty", lambda: True)  # what it found a moment ago

    with pytest.raises(importer.NeedsReplace) as refused:
        importer.load_with_backup(prepared, db, _db_file(tmp_path), replace=replace)

    assert str(refused.value) == importer.HAS_DATA
    assert db.account_counts() == held
    assert not _backups(tmp_path).exists()


def test_problems_stop_the_import_before_any_backup(db, v5_file, tmp_path):
    _report(db, v5_file)
    held = db.account_counts()
    _break_bonus(v5_file, "update bonus set end_date = '2025-05-31' where bonus_id = 1")
    prepared = importer.prepare(str(v5_file), db)
    assert prepared.problems

    with pytest.raises(ValueError, match="Fix these first"):
        importer.load_with_backup(prepared, db, _db_file(tmp_path), replace=True)

    assert db.account_counts() == held
    assert not _backups(tmp_path).exists()


def test_a_before_import_backup_that_fails_imports_nothing(db, v5_file, tmp_path, monkeypatch):
    _report(db, v5_file)
    db.insert_customer("Delta", "2026-01-01", 900)
    changed = db.account_counts()
    prepared = importer.prepare(str(v5_file), db)

    def full(path):
        raise OSError("No space left on device")

    monkeypatch.setattr(db, "backup_to", full)
    with pytest.raises(importer.BackupFailed, match="^Backup failed: No space left on device$"):
        importer.load_with_backup(prepared, db, _db_file(tmp_path), replace=True)

    assert db.account_counts() == changed


def test_a_zips_notes_and_settings_land_and_the_settings_are_reloaded(tmp_path):
    from types import SimpleNamespace

    from src import import_bundle

    notes = tmp_path / "notes"
    notes.mkdir()
    (notes / "mine.md").write_text("# Mine")
    reloaded = []
    loader = SimpleNamespace(user_folder=tmp_path / "settings", reload_config=reloaded.append)

    placed = import_bundle.place_files(
        {"plan.md": b"# Plan", "plan_assets/i.png": b"png"},
        {"time_settings.yml": b"rounding_minutes: 15\n", "tracker_defaults.yml": b"{}\n"},
        lambda: notes, loader)

    assert (placed.notes, placed.settings, placed.error) == (
        1, ["time_settings.yml", "tracker_defaults.yml"], None)
    assert (placed.notes_moved / "mine.md").read_text() == "# Mine"
    assert (notes / "plan.md").read_bytes() == b"# Plan"
    assert (tmp_path / "settings" / "time_settings.yml").read_bytes() == b"rounding_minutes: 15\n"
    assert reloaded == ["time_settings.yml"]  # tracker_defaults.yml is read when used
    # Nothing to place: nothing written, nothing to say, the notes folder never asked for.
    def unasked():
        raise AssertionError("the notes folder was asked for")

    assert import_bundle.place_files({}, {}, unasked, loader) == import_bundle.Placed()


def test_what_fails_to_land_is_kept_and_stops_the_rest(tmp_path):
    from types import SimpleNamespace

    from src import import_bundle

    blocked = tmp_path / "file"
    blocked.write_text("not a folder")
    loader = SimpleNamespace(user_folder=tmp_path / "settings", reload_config=print)

    def unmakeable():  # as get_notes_dir, when its folder cannot be made
        (blocked / "notes").mkdir(parents=True, exist_ok=True)

    for notes_dir in (lambda: blocked / "notes", unmakeable):
        placed = import_bundle.place_files({"plan.md": b"# Plan"},
                                           {"time_settings.yml": b"x: 1\n"}, notes_dir, loader)

        assert (placed.notes, placed.settings) == (None, None)
        assert isinstance(placed.error, OSError)
        assert not (tmp_path / "settings").exists()
