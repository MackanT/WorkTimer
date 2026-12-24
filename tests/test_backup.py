"""Tests for services.backups: the user's exports of their data (.json.gz) —
one folder, naming and retention for every entry point, and the tag of a
backup taken before a replace (spec next-ui-build-6 D1)."""

import os
import re

import pytest

from src.services.backups import (
    KEEP,
    TAGS,
    backup_tag,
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


# ── the backup taken before a replace (next-ui-build-6 D1) ──────────────────


@pytest.mark.parametrize("tag", ["before-import", "before-restore"])
def test_a_tagged_backup_carries_its_tag_before_the_suffix(tmp_path, tag):
    db_file = str(tmp_path / "data" / "worktimer.db")

    dest = create_backup(_Export(), db_file, tag=tag)

    assert re.fullmatch(rf"worktimer_\d{{4}}-\d{{2}}-\d{{2}}_\d{{6}}_{tag}\.json\.gz", dest.name)
    assert backup_tag(dest.name) == tag
    assert list_backups(db_file) == [dest]


def test_an_untagged_backup_is_named_as_before(tmp_path):
    dest = create_backup(_Export(), str(tmp_path / "worktimer.db"))

    assert re.fullmatch(r"worktimer_\d{4}-\d{2}-\d{2}_\d{6}\.json\.gz", dest.name)
    assert backup_tag(dest.name) is None


def test_the_tags_are_the_two_replaces():
    assert TAGS == ("before-import", "before-restore")
    assert backup_tag("worktimer_2026-01-01_000000_before-import.json.gz") == "before-import"
    assert backup_tag("worktimer_2026-01-01_000000_before-restore.json.gz") == "before-restore"
    assert backup_tag("worktimer_2026-01-01_000000.json.gz") is None
    assert backup_tag("worktimer_2026-01-01_000000_before-export.json.gz") is None


def test_another_tag_is_refused_and_writes_nothing(tmp_path):
    db_file = str(tmp_path / "data" / "worktimer.db")

    with pytest.raises(ValueError, match="Unknown backup tag"):
        create_backup(_Export(), db_file, tag="before-export")

    assert list_backups(db_file) == []


def test_tagged_backups_are_listed_newest_first_with_the_rest(tmp_path):
    folder = tmp_path / "data" / "backups"
    folder.mkdir(parents=True)
    names = ["worktimer_2026-01-01_000000.json.gz",
             "worktimer_2026-01-02_000000_before-import.json.gz",
             "worktimer_2026-01-03_000000.json.gz",
             "worktimer_2026-01-04_000000_before-restore.json.gz"]
    for name in names:
        (folder / name).write_bytes(b"x")

    assert [f.name for f in list_backups(str(tmp_path / "data" / "worktimer.db"))] == names[::-1]


def test_two_backups_of_one_second_are_listed_by_when_they_were_taken(tmp_path):
    """A Back up now in the same second as a before-restore backup comes
    first when it was taken later, whatever the tag does to the name."""
    folder = tmp_path / "data" / "backups"
    folder.mkdir(parents=True)
    tagged = folder / "worktimer_2026-01-02_000000_before-restore.json.gz"
    plain = folder / "worktimer_2026-01-02_000000.json.gz"
    older = folder / "worktimer_2026-01-01_235959.json.gz"
    for i, f in enumerate([older, tagged, plain]):
        f.write_bytes(b"x")
        os.utime(f, (1000 + i, 1000 + i))

    assert list_backups(str(tmp_path / "data" / "worktimer.db")) == [plain, tagged, older]
    os.utime(tagged, (2000, 2000))
    assert list_backups(str(tmp_path / "data" / "worktimer.db")) == [tagged, plain, older]


def test_pruning_keeps_ten_tagged_ones_included(tmp_path):
    """Tagged backups count in the KEEP and go when they are the oldest."""
    data = tmp_path / "data"
    folder = data / "backups"
    folder.mkdir(parents=True)
    names = []
    for i in range(12):
        tag = TAGS[i % 3] if i % 3 < 2 else None
        name = f"worktimer_2026-01-{i + 1:02d}_000000{f'_{tag}' if tag else ''}.json.gz"
        (folder / name).write_bytes(b"x")
        os.utime(folder / name, (1000 + i, 1000 + i))
        names.append(name)

    dest = create_backup(_Export(), str(data / "worktimer.db"), tag="before-restore")

    kept = sorted(f.name for f in folder.glob("worktimer_*.json.gz"))
    assert KEEP == 10 and len(kept) == 10
    assert dest.name in kept
    assert kept == sorted(names[3:] + [dest.name])  # the three oldest went, tagged ones too
    assert backup_tag(names[0]) == "before-import" and backup_tag(names[1]) == "before-restore"
