"""The user's accent colour in the new front end (spec next-ui-build-5 D2, D6;
decision 54): no UI and no FastAPI.

The accent lives in the user's own appearance.yml (`accent: amber`), one of
ConfigLoader.USER_FILES, so it is per user and travels with the zip import as
the other settings files do. It is read and written straight from disk, as
src/tracker_defaults.py does its file: a read always sees the last save, from
any tab or request, with no reload. A missing file, one that is not YAML or
not a mapping, and a value that is not one of the seven keys read as amber.

NiceGUI never reads it: its colours stay its own (decision 53 Q4).
"""

import os
import threading
from typing import Literal, get_args

import yaml

from .config import ConfigLoader

FILENAME = "appearance.yml"

Accent = Literal["amber", "orange", "rose", "violet", "sky", "teal", "lime"]
"""D6's seven accents, by key: the one list of them (the API's types take it)."""

ACCENTS: tuple[str, ...] = get_args(Accent)

DEFAULT: Accent = "amber"

# A save reads, merges and writes the file: one at a time, so two saves (two
# tabs, or a tab and the API) never drop each other's keys.
_save_lock = threading.Lock()


def _stored(loader: ConfigLoader) -> dict:
    """The user's appearance.yml as a mapping; {} without one, and for one
    that is not YAML or not a mapping."""
    path = loader.user_path(FILENAME)
    try:
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, yaml.YAMLError):
        return {}
    return data if isinstance(data, dict) else {}


def read_accent(loader: ConfigLoader) -> Accent:
    """The user's accent, one of ACCENTS: amber when the file is missing or
    unreadable, or holds a value that is not one of them."""
    accent = _stored(loader).get("accent")
    return accent if isinstance(accent, str) and accent in ACCENTS else DEFAULT


def save_accent(loader: ConfigLoader, accent: str) -> Accent:
    """Make `accent` the user's, keeping any other key of their file (one
    that cannot be read holds none worth keeping); returns it. ValueError for
    a key outside ACCENTS, before the file is touched."""
    if accent not in ACCENTS:
        raise ValueError(f"'{accent}' is not an accent (pick one of {', '.join(ACCENTS)})")
    path = loader.user_path(FILENAME)
    with _save_lock:
        merged = {**_stored(loader), "accent": accent}
        path.parent.mkdir(parents=True, exist_ok=True)
        # Written beside it and moved over it, so a reader never meets half a file.
        partial = path.with_name(f"{path.name}.saving")
        try:
            with partial.open("w", encoding="utf-8") as f:
                yaml.safe_dump(merged, f, allow_unicode=True, default_flow_style=False,
                               sort_keys=False)
            os.replace(partial, path)
        finally:
            partial.unlink(missing_ok=True)  # left only when the write failed
    return accent
