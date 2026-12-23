"""Import into the Postgres WorkTimer (v6 Phase 4, docs/v6_plan.md §8).

Three kinds of file: a WorkTimer 5.x database (SQLite, through the legacy
mapping in src/importer_v5.py), a zip of a 5.x install's data folder — the
database with its notes, tracker key and settings (src/import_bundle.py) —
and a v6 export (the app's own backup, .json.gz). Two steps, then a report:

1. ``prepare`` — read, transform and check; nothing is written. Problems
   (data v6 would refuse) stop here, with what to fix. To-do tasks (5.x, or
   an export from before 6.4.0) are skipped, with a note saying how many.
2. ``load`` — one transaction, into an empty account unless ``replace``.
   Both apps' Import go through ``load_with_backup`` (spec next-ui-build-6
   D3), which saves what an account with data holds as a before-import
   backup first.
3. The report: entries, hours and cost per customer, before and after, side
   by side — the numbers must match, to the öre.

Command line (Phase 5's weekly import into staging), connecting as the app:
    DATABASE_URL=… python -m src.importer FILE [--replace] [--dry-run]
        [--check-reports] [--pat-key FILE]
Exit codes: 0 everything matches, 1 problems in the file, 2 stopped,
3 imported but numbers differ. The last line is "RESULT: …".
"""

import argparse
import gzip
import json
import logging
import sys
from dataclasses import dataclass, field
from datetime import date, timedelta
from decimal import Decimal
from pathlib import Path

import pandas as pd

from . import clock, import_bundle, importer_v5
from .pat_crypto import decrypt_pat
from .pg_database import PgDatabase

GZIP_HEADER = b"\x1f\x8b"
MAX_EXPORT_BYTES = 200 * 1024 * 1024  # a v6 export, unpacked
# The file both apps' Import take: under Cloudflare's 100 MB request limit.
UPLOAD_MAX_BYTES = 95 * 1024 * 1024
TOO_LARGE = "The file is over 95 MB — leave out data\\backups"
# PgDatabase.import_export refuses an account with data in these words too:
# load_with_backup tells that refusal by them.
HAS_DATA = ("This account already has data — import into an empty account, or choose to "
            "replace everything")


class NeedsReplace(ValueError):
    """An import into an account with data that was not asked to replace it
    (load_with_backup): nothing was written."""


class BackupFailed(RuntimeError):
    """The before-import backup could not be written (load_with_backup):
    nothing was imported."""


@dataclass
class Prepared:
    kind: str                  # "5.x database", "5.x data folder (zip)" or "v6 export"
    export: dict
    before: pd.DataFrame       # per customer: entries, hours, cost
    problems: list = field(default_factory=list)
    notes: list = field(default_factory=list)
    note_files: dict = field(default_factory=dict)     # a zip's notes: path -> bytes
    setting_files: dict = field(default_factory=dict)  # a zip's settings: name -> bytes

    @property
    def counts(self) -> dict:
        counts = {t: len(rows) for t, rows in self.export.get("tables", {}).items()}
        if self.note_files:
            counts["notes"] = sum(1 for p in self.note_files if p.endswith(".md"))
            counts["note_images"] = sum(1 for p in self.note_files if "/" in p)
        if self.setting_files:
            counts["settings_files"] = len(self.setting_files)
        return counts

    @property
    def account_counts(self) -> dict[str, int]:
        """The file's rows as the account will count them once it is loaded
        (export_counts): what a restore or an import shows beside
        PgDatabase.account_counts."""
        return export_counts(self.export)

    @property
    def running(self) -> int:
        """The file's timers with no end (deleted entries left out): once it
        is loaded, each runs again from its start."""
        return sum(1 for e in self.export.get("tables", {}).get("time_entries") or []
                   if e.get("ended_at") is None and not e.get("deleted_at"))


def export_counts(export: dict) -> dict[str, int]:
    """Export-shaped data's rows by PgDatabase.ACCOUNT_COUNTED, counted as
    PgDatabase.account_counts counts an account (spec next-ui-build-6 D2):
    every customer, project and tracker, the time entries not deleted, and
    the saved queries that are neither defaults (an import keeps the
    server's own) nor deleted."""
    tables = export.get("tables", {})

    def rows(table: str) -> list:
        return tables.get(table) or []

    counts = {
        "customers": len(rows("customers")),
        "projects": len(rows("projects")),
        "time_entries": sum(1 for e in rows("time_entries") if not e.get("deleted_at")),
        "trackers": len(rows("trackers")),
        "saved_queries": sum(1 for q in rows("saved_queries")
                             if not q.get("is_default") and not q.get("deleted_at")),
    }
    return {table: counts[table] for table in PgDatabase.ACCOUNT_COUNTED}


def _export_totals(export: dict) -> pd.DataFrame:
    """Per customer from export-shaped data (deleted entries excluded)."""
    tables = export.get("tables", {})
    names = {c["key_customer"]: c["customer_name"] for c in tables.get("customers", [])}
    owner = {p["key_project"]: names.get(p["fk_customer"]) for p in tables.get("projects", [])}
    rows = {}
    for e in tables.get("time_entries", []):
        if e.get("deleted_at"):
            continue
        t = rows.setdefault(owner.get(e["fk_project"]), [0, Decimal(0), Decimal(0)])
        t[0] += 1
        t[1] += Decimal(str(e.get("duration_hours") or 0))
        t[2] += Decimal(str(e.get("cost") or 0))
    return pd.DataFrame([(c, n, float(h), float(k)) for c, (n, h, k) in
                         sorted(rows.items(), key=lambda x: str(x[0]))],
                        columns=["customer", "entries", "hours", "cost"])


def _tasks_skipped(rows) -> list[str]:
    """The note for a file's to-do tasks — WorkTimer no longer has them, so
    they are skipped, never a reason to stop. `rows`: a 5.x table or an
    export's list (None: the file has none)."""
    count = 0 if rows is None else len(rows)
    if not count:
        return []
    return [f"{count} task{'' if count == 1 else 's'} skipped (WorkTimer no longer has tasks)"]


def prepare(path, db: PgDatabase, pat_key_file=None) -> Prepared:
    """Read and check a file for import into `db`'s account — nothing is written."""
    if import_bundle.is_bundle(path):
        with import_bundle.opened(path) as bundle:
            prepared = prepare(bundle.db_path, db, pat_key_file or bundle.pat_key_path)
        if prepared.kind != "5.x database":
            raise ValueError("The zip's worktimer.db is not a WorkTimer 5.x database")
        prepared.kind = "5.x data folder (zip)"
        prepared.note_files, prepared.setting_files = bundle.notes, bundle.settings
        return prepared
    with open(path, "rb") as f:
        head = f.read(16)
    if head.startswith(importer_v5.SQLITE_HEADER):
        tables = importer_v5.read_v5(path, pat_key_file)
        with db._tx() as conn:
            zone = db._timezone(conn).key
        result = importer_v5.transform(tables, zone)
        return Prepared("5.x database", result.export, importer_v5.totals(tables),
                        result.problems, result.notes + _tasks_skipped(tables.get("tasks")))
    if head.startswith(GZIP_HEADER):
        with gzip.open(path, "rb") as f:
            raw = f.read(MAX_EXPORT_BYTES + 1)
        if len(raw) > MAX_EXPORT_BYTES:
            raise ValueError("The export unpacks to more than 200 MB")
        export = json.loads(raw.decode("utf-8"))
        if export.get("format") != PgDatabase.EXPORT_FORMAT:
            raise ValueError("Not a WorkTimer export")
        if export.get("format_version") != 1:
            raise ValueError(f"Export format {export.get('format_version')} is newer than "
                             "this WorkTimer — update it first")
        notes = _tasks_skipped(export["tables"].pop("tasks", None))
        unreadable = []
        for tracker in export["tables"].get("trackers", []):  # tokens: this server's key
            stored = tracker.get("pat_token")
            tracker["pat_token"] = decrypt_pat(stored, db.db_file, db.log_engine) or None if stored else None
            if stored and not tracker["pat_token"]:
                unreadable.append(tracker["tracker_name"])
        if unreadable:
            notes.append(f"Tracker tokens that couldn't be read here — re-enter them in "
                         f"Settings: {', '.join(unreadable)}")
        return Prepared("v6 export", export, _export_totals(export), [], notes)
    raise ValueError("Not a WorkTimer 5.x database, a zip of its data folder, or a v6 export")


def report(before: pd.DataFrame, after: pd.DataFrame) -> pd.DataFrame:
    """Before and after, side by side; `match` when entries, hours (to 0.0001 h
    per entry) and cost (to the öre) agree."""
    both = before.merge(after, on="customer", how="outer", suffixes=("_before", "_after")).fillna(0)
    both["match"] = ((both["entries_before"] == both["entries_after"])
                     & ((both["hours_before"] - both["hours_after"]).abs()
                        <= 0.0001 * both["entries_before"].clip(lower=1))
                     & ((both["cost_before"] - both["cost_after"]).abs() < 0.005))
    return both[["customer", "entries_before", "entries_after", "hours_before", "hours_after",
                 "cost_before", "cost_after", "match"]]


def compare_reports(v5_path, db: PgDatabase, today: date | None = None) -> pd.DataFrame:
    """Month by month from the first 5.x entry to this month: the Reports
    page's totals (hours, cost, entries, days) from 5.x and from Postgres —
    the report queries themselves, not just the stored rows. Hours are the
    completed ones: a running timer's live hours differ across a clock change
    (5.x counts wall-clock time). Cost may drift by < half an öre per entry."""
    today = today or clock.today_local()
    rows = []
    with importer_v5.opened(v5_path) as v5:
        first = v5.get_first_entry_date().iloc[0]["min_date"]
        if not first:
            return pd.DataFrame(columns=["month", "match"])
        month = date.fromisoformat(first).replace(day=1)
        while month <= today:
            last = (month.replace(day=28) + timedelta(days=4)).replace(day=1) - timedelta(days=1)
            old = v5.report_totals(month.isoformat(), last.isoformat()).iloc[0]
            new = db.report_totals(month.isoformat(), last.isoformat()).iloc[0]
            n = int(old["n"])
            rows.append({
                "month": month.strftime("%Y-%m"),
                "hours_5x": round(float(old["cth"]), 4), "hours_v6": round(float(new["cth"]), 4),
                "cost_5x": round(float(old["c"]), 2), "cost_v6": round(float(new["c"]), 2),
                "entries_5x": n, "entries_v6": int(new["n"]),
                "days_5x": int(old["d"]), "days_v6": int(new["d"]),
                "match": (n == int(new["n"]) and int(old["d"]) == int(new["d"])
                          and abs(float(old["cth"]) - float(new["cth"])) <= 0.0001 * max(n, 1) + 0.02
                          and abs(float(old["c"]) - float(new["c"])) <= 0.005 * max(n, 1)),
            })
            month = last + timedelta(days=1)
    return pd.DataFrame(rows)


def _refuse_problems(prepared: Prepared) -> None:
    if prepared.problems:
        raise ValueError("Fix these first:\n" + "\n".join(f"- {p}" for p in prepared.problems))


def load(prepared: Prepared, db: PgDatabase, replace: bool = False) -> pd.DataFrame:
    """Import a prepared file (refused while it has problems); the report."""
    _refuse_problems(prepared)
    db.import_export(prepared.export, replace=replace)
    return report(prepared.before, db.import_totals())


@dataclass
class Loaded:
    """An import that is done (load_with_backup)."""

    result: pd.DataFrame  # report(): per customer, before and after
    backup: Path | None   # the before-import backup; None into an empty account


def load_with_backup(prepared: Prepared, db: PgDatabase, db_file: str,
                     replace: bool = False) -> Loaded:
    """Import a prepared file as both apps' Import do (spec next-ui-build-6
    D3): refused while it has problems (ValueError); into an empty account as
    it is; into one with data only with `replace` (NeedsReplace otherwise),
    after a before-import backup of what it holds in the user's backups
    folder (services/backups.py; it counts in the KEEP). An empty account
    takes none: there is nothing to save, so it is loaded without replace,
    whatever `replace` says. The data layer then checks again inside the
    import's own transaction, and data written since the check here is
    NeedsReplace too, never deleted unsaved. A backup that cannot be written
    is BackupFailed, and nothing is imported. `db_file` is the settings'
    db_path, which names the data folder. Blocking."""
    from .services import backups  # the package imports the app: not for the command line

    _refuse_problems(prepared)
    if db.account_is_empty():
        try:
            return Loaded(load(prepared, db, replace=False), None)
        except ValueError as e:  # import_export's own check: data arrived meanwhile
            if str(e) == HAS_DATA:
                raise NeedsReplace(HAS_DATA) from e
            raise
    if not replace:
        raise NeedsReplace(HAS_DATA)
    try:
        backup = backups.create_backup(db, db_file, "before-import")
    except Exception as e:
        raise BackupFailed(f"Backup failed: {str(e) or type(e).__name__}") from e
    return Loaded(load(prepared, db, replace=True), backup)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="python -m src.importer",
                                     description="Import a 5.x database or v6 export.")
    parser.add_argument("file")
    parser.add_argument("--replace", action="store_true",
                        help="delete everything in the account first")
    parser.add_argument("--dry-run", action="store_true", help="check only")
    parser.add_argument("--check-reports", action="store_true",
                        help="also compare the Reports totals month by month")
    parser.add_argument("--pat-key", help="the 5.x install's .pat_key, to keep tracker tokens")
    args = parser.parse_args(argv)

    from .pg_connection import PgConfig, Pools

    log = logging.getLogger("worktimer.import")
    db = PgDatabase(Pools(PgConfig.from_env(), max_size=1), log)
    try:
        prepared = prepare(args.file, db, args.pat_key)
        print(f"{prepared.kind}: " + ", ".join(f"{t}: {n}" for t, n in prepared.counts.items() if n))
        for n in prepared.notes:
            print(f"note: {n}")
        for p in prepared.problems:
            print(f"PROBLEM: {p}")
        if prepared.problems:
            print("Nothing imported — fix the problems above in 5.x and try again.")
            print("RESULT: problems in the file")
            return 1
        if args.dry_run:
            print(prepared.before.to_string(index=False))
            print("RESULT: checked (dry run)")
            return 0
        result = load(prepared, db, replace=args.replace)
        print(result.to_string(index=False))
        matched = bool(result["match"].all())
        if args.check_reports and prepared.kind == "5.x database":
            months = compare_reports(args.file, db)
            print(months.to_string(index=False))
            matched = matched and bool(months["match"].all())
        print(f"RESULT: {'match' if matched else 'MISMATCH'}")
        return 0 if matched else 3
    except ValueError as e:
        print(f"Import stopped: {e}", file=sys.stderr)
        print("RESULT: stopped")
        return 2
    finally:
        db.close()


if __name__ == "__main__":
    sys.exit(main())
