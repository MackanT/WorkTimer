"""Backups of a user's data — one folder, naming and retention for every entry
point (Settings → Backup now and the command palette)."""

from datetime import datetime
from pathlib import Path

from ..pg_connection import LOCAL_USER
from ..user_paths import user_dir

KEEP = 10
# The data layer exports the user's data (PgDatabase.BACKUP_SUFFIX).
_PATTERN = "worktimer_*.json.gz"


def _backups_in(folder: Path) -> list[Path]:
    return list(folder.glob(_PATTERN))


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
    return sorted(_backups_in(folder), key=lambda f: f.name, reverse=True) if folder.exists() else []


def create_backup(db, db_file: str) -> Path:
    """An export of the user's data from the data layer into the user's
    folder, then prune it to the newest KEEP. Blocking — run it in a thread."""
    user_key = getattr(db, "user_key", LOCAL_USER)
    folder = backups_dir(db_file, user_key)
    folder.mkdir(parents=True, exist_ok=True)
    dest = folder / f"worktimer_{datetime.now():%Y-%m-%d_%H%M%S}{db.BACKUP_SUFFIX}"
    db.backup_to(str(dest))
    prune_backups(folder)
    return dest
