"""Per-tracker, per-work-item-type defaults for the add-work-item form
(config/tracker_defaults.yml).

Configured on Settings → Trackers; applied when the add dialog picks or
switches customer or level. Schema:

    trackers:
      "Test (jira)":
        "*":              # applies to every level of this tracker
          priority: 3
        Story:            # level-specific — wins over "*" per field
          state: To Do

A field the selected tracker (or level) doesn't show is simply ignored —
the file stores intent, the form decides relevance.

This module reads the file; every change goes through
src/work_item_settings.py's `save_form_defaults`, which reads the file fresh
and changes one tracker + level entry (spec next-ui-build-8 D2), so two tabs
never write back each other's stale copy.
"""

from pathlib import Path

import yaml

# Fields a tracker default can prefill on the add form. branch_template is
# consumed by the create-branch dialog / auto-create, not the form itself.
DEFAULT_FIELDS = (
    "state", "priority", "board_column", "source", "contact_person",
    "branch_template",
)

# The catch-all level key.
ALL_TYPES = "*"

_FILE = "tracker_defaults.yml"


def load_tracker_defaults(config_folder) -> dict:
    """{tracker_name: {level_or_*: {field: value}}} — {} when unconfigured
    or unreadable. A legacy flat entry ({field: value} directly under the
    tracker) is normalised to the "*" level."""
    path = Path(config_folder) / _FILE
    if not path.exists():
        return {}
    try:
        data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        trackers = data.get("trackers") or {}
        if not isinstance(trackers, dict):
            return {}
        out: dict = {}
        for tname, entry in trackers.items():
            levels = normalise_entry(entry)
            if levels is not None:
                out[tname] = levels
        return out
    except Exception:
        return {}


def normalise_entry(entry) -> dict | None:
    """One tracker's entry as {level_or_*: {field: value}}: a legacy flat
    entry ({field: value} directly under the tracker) as the "*" level, and
    anything under it that is not a level's mapping left out. None for an
    entry that is not a mapping."""
    if not isinstance(entry, dict):
        return None
    if entry and all(not isinstance(v, dict) for v in entry.values()):
        return {ALL_TYPES: dict(entry)}  # legacy flat form
    return {k: dict(v) for k, v in entry.items() if isinstance(v, dict)}


def defaults_for(trackers: dict, tracker_name: str, work_item_type) -> dict:
    """The effective {field: value} for one tracker + level: the "*" entry
    overlaid by the level's own entry."""
    entry = trackers.get(tracker_name or "") or {}
    merged = dict(entry.get(ALL_TYPES) or {})
    if work_item_type:
        merged.update(entry.get(str(work_item_type)) or {})
    return merged
