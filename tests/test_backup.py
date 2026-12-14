"""Tests for services.backups: the user's exports of their data (.json.gz) —
one folder, naming and retention for every entry point."""

import os

from src.services.backups import (
    backups_dir,
    create_backup,
    list_backups,
    prune_backups,
)


class _Export:
    """A data layer's backup: an export of one user's data."""

    BACKUP_SUFFIX = ".json.gz"

    def __init__(self, user_key=1):
        self.user_key = user_key

    def backup_to(self, dest):
        open(dest, "wb").close()


def test_prune_backups_keeps_only_newest(tmp_path):
    for i in range(5):
        f = tmp_path / f"worktimer_2026-01-0{i + 1}_000000.json.gz"
        f.write_bytes(b"x")
        os.utime(f, (1000 + i, 1000 + i))  # later i == newer
    # An unrelated file must be left untouched.
    (tmp_path / "keep_me.txt").write_text("hi")

    prune_backups(tmp_path, keep=2)

    remaining = sorted(p.name for p in tmp_path.glob("worktimer_*.json.gz"))
    assert remaining == [
        "worktimer_2026-01-04_000000.json.gz",
        "worktimer_2026-01-05_000000.json.gz",
    ]
    assert (tmp_path / "keep_me.txt").exists()


# ── one folder for every entry point (regression, 5.1.2) ────────────────────
# Settings saved one level above the database — under Docker that is the
# container's own filesystem, so every rebuild deleted those backups — while
# the command palette saved next to it.


def test_backups_live_next_to_the_database(tmp_path):
    db_file = tmp_path / "data" / "worktimer.db"
    assert backups_dir(str(db_file)) == (tmp_path / "data" / "backups").resolve()


def test_create_backup_writes_into_the_data_folder_and_keeps_ten(tmp_path):
    data = tmp_path / "data"
    folder = data / "backups"
    folder.mkdir(parents=True)
    db_file = str(data / "worktimer.db")
    for i in range(12):
        f = folder / f"worktimer_2026-01-{i + 1:02d}_000000.json.gz"
        f.write_bytes(b"x")
        os.utime(f, (1000 + i, 1000 + i))

    dest = create_backup(_Export(), db_file)

    assert dest.parent == folder.resolve()
    assert len(list(folder.glob("worktimer_*.json.gz"))) == 10
    assert list_backups(db_file)[0].name == dest.name
    assert not (tmp_path / "backups").exists()


# ── exports only (6.4.0: the app runs on Postgres) ──────────────────────────


def test_old_sqlite_copies_are_neither_listed_nor_pruned(tmp_path):
    """A 5.x install's worktimer_*.db copies left in the folder are not this
    app's backups: not listed, and never deleted by the retention."""
    data = tmp_path / "data"
    folder = data / "backups"
    folder.mkdir(parents=True)
    names = ["worktimer_2026-01-01_000000.db", "worktimer_2026-01-02_000000.json.gz",
             "worktimer_2026-01-03_000000.db", "worktimer_2026-01-04_000000.json.gz"]
    for i, name in enumerate(names):
        (folder / name).write_bytes(b"x")
        os.utime(folder / name, (1000 + i, 1000 + i))

    assert [f.name for f in list_backups(str(data / "worktimer.db"))] == [names[3], names[1]]
    prune_backups(folder, keep=1)
    assert sorted(f.name for f in folder.iterdir()) == [names[0], names[2], names[3]]


def test_create_backup_names_the_file_by_the_backend(tmp_path):
    dest = create_backup(_Export(), str(tmp_path / "worktimer.db"))

    assert dest.name.startswith("worktimer_") and dest.name.endswith(".json.gz")
    assert list_backups(str(tmp_path / "worktimer.db")) == [dest]


# ── one folder per user (v6 Phase 6) ────────────────────────────────────────


def test_each_user_backs_up_into_their_own_folder(tmp_path):
    db_file = str(tmp_path / "data" / "worktimer.db")

    ada = create_backup(_Export(2), db_file)
    local = create_backup(_Export(1), db_file)

    assert ada.parent == (tmp_path / "data" / "users" / "2" / "backups").resolve()
    assert local.parent == (tmp_path / "data" / "backups").resolve()
    assert list_backups(db_file, 2) == [ada]
    assert list_backups(db_file, 3) == []
    assert list_backups(db_file) == [local]
