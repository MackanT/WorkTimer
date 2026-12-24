"""Backups of a user's data — one folder, naming and retention for every entry
point (Settings → Backup now, the command palette and /api/data/backups).

A backup is `worktimer_YYYY-MM-DD_HHMMSS.json.gz`. One taken before an import
or a restore replaces the account's data carries its tag before the suffix,
`worktimer_<stamp>_before-import.json.gz` (spec next-ui-build-6 D1); tagged
backups are listed and pruned with the rest, and count in the KEEP. The
stamp is the server's clock: it is a file stamp, not calendar time.
"""

from datetime import datetime
from pathlib import Path
from typing import Literal, get_args

from ..pg_connection import LOCAL_USER
from ..user_paths import user_dir

KEEP = 10
# The data layer exports the user's data (PgDatabase.BACKUP_SUFFIX).
_PATTERN = "worktimer_*.json.gz"

BackupTag = Literal["before-import", "before-restore"]
"""The tags of a backup taken before a replace: before an import, before a
restore (the API's types take it)."""

TAGS: tuple[str, ...] = get_args(BackupTag)


def _backups_in(folder: Path) -> list[Path]:
    return list(folder.glob(_PATTERN))


# "worktimer_YYYY-MM-DD_HHMMSS": the part of a name that says when it was taken.
_STAMP_LENGTH = len("worktimer_2026-01-01_000000")


def _taken(path: Path) -> tuple[str, float]:
    """When a backup was taken, to sort by: its name's stamp, then the file's
    time, for two taken in the same second (a tagged one and Back up now),
    which the name alone would order by the tag."""
    try:
        mtime = path.stat().st_mtime
    except OSError:
        mtime = 0.0
    return path.name[:_STAMP_LENGTH], mtime


def backups_dir(db_file: str, user_key: int = LOCAL_USER) -> Path:
    """The user's backups/ in the data folder (data/backups for user 1,
    data/users/<key>/backups otherwise) — under Docker inside the mounted
    data/ folder, so backups survive a rebuild of the container. db_file is
    the settings' db_path, which names that folder."""
    return user_dir(Path(db_file).resolve().parent, user_key) / "backups"


def prune_backups(folder: Path, keep: int = KEEP) -> None:
    """Keep only the newest `keep` backups; delete the rest."""
    files = sorted(
        _backups_in(folder),
        key=lambda f: f.stat().st_mtime,
        reverse=True,
    )
    for old in files[keep:]:
        try:
            old.unlink()
        except OSError:
            pass


def list_backups(db_file: str, user_key: int = LOCAL_USER) -> list[Path]:
    """The user's backups, newest first."""
    folder = backups_dir(db_file, user_key)
    return sorted(_backups_in(folder), key=_taken, reverse=True) if folder.exists() else []


def backup_tag(name: str) -> BackupTag | None:
    """The tag in a backup's file name ("before-import" or "before-restore");
    None for an untagged one."""
    for tag in TAGS:
        if name.endswith(f"_{tag}.json.gz"):
            return tag
    return None


def create_backup(db, db_file: str, tag: BackupTag | None = None) -> Path:
    """An export of the user's data from the data layer into the user's
    folder, then prune it to the newest KEEP. `tag` (one of TAGS) marks a
    backup taken before a replace in its name; without one the name is the
    stamp alone. Blocking — run it in a thread."""
    if tag is not None and tag not in TAGS:
        raise ValueError(f"Unknown backup tag {tag!r}")
    user_key = getattr(db, "user_key", LOCAL_USER)
    folder = backups_dir(db_file, user_key)
    folder.mkdir(parents=True, exist_ok=True)
    marked = f"_{tag}" if tag else ""
    dest = folder / f"worktimer_{datetime.now():%Y-%m-%d_%H%M%S}{marked}{db.BACKUP_SUFFIX}"
    db.backup_to(str(dest))
    prune_backups(folder)
    return dest
