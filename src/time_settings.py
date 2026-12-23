"""The user's time settings, the one place both front ends read and write
them (spec next-ui-build-5 D3, D4; decision 53 Q10): no UI and no FastAPI.

The settings are config_ui.yml's `time_settings` block with the user's
time_settings.yml merged over it (ConfigLoader._load_ui_config). Every reader
asks the user's loader for its current block, never a tab's `core.ui_config`:
a reload of any file merged into the UI config (description_templates.yml
among them) builds a new block, and a copy taken before it is orphaned.

- `read(loader)` gives the three numbers Reports and the long-timer check
  use. A missing or unreadable value is the shipped default (8, 100, 9), and
  0 stays 0: a target of 0 is no target, a limit of 0 no warning.
- `save(loader, values)` merges `values` into the user's time_settings.yml,
  keeps every other key (the rounding and the currency among them), and
  reloads the loader's UI config, so the API, new tabs and open tabs read the
  new values at once. time_settings.yml keeps its form: a flat mapping.
"""

import math
import os
import threading
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

import yaml

from .config import LONG_TIMER_HOURS_DEFAULT, ConfigLoader, long_timer_hours

FILENAME = "time_settings.yml"

# The shipped defaults (config_ui.yml's), for a value missing or unreadable.
TARGET_HOURS_PER_DAY_DEFAULT = 8.0
TARGET_PERCENT_DEFAULT = 100.0

# A save reads, merges and writes the file, then reloads: one at a time, so
# two saves (two tabs, or a tab and the API) never drop each other's keys.
_save_lock = threading.Lock()


@dataclass(frozen=True)
class TimeSettings:
    """What Reports and the long-timer check read."""

    target_hours_per_day: float
    target_percent: float
    long_timer_hours: float


DEFAULTS = TimeSettings(TARGET_HOURS_PER_DAY_DEFAULT, TARGET_PERCENT_DEFAULT,
                        LONG_TIMER_HOURS_DEFAULT)


def block(loader: ConfigLoader) -> dict:
    """A copy of the loader's current time_settings block: config_ui.yml's
    with the user's time_settings.yml over it ({} when it has none)."""
    settings = loader.get_raw_dict("ui").get("time_settings")
    return dict(settings) if isinstance(settings, Mapping) else {}


def _target(value: Any, default: float) -> float:
    """A target as a number: 0 stays 0; missing, empty, not a number or not
    finite is the default. Below 0 is kept, as NiceGUI's Reports has always
    taken it (only a hand-edited file holds one)."""
    if value is None or isinstance(value, bool):
        return default
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    return number if math.isfinite(number) else default


def value(settings: Mapping | None, name: str) -> float:
    """One of the three settings, `name`, from a time_settings block, by the
    rule `read` uses: the default when it is missing or unreadable, 0 as 0.
    long_timer_hours follows config.long_timer_hours (below 0: the default)."""
    settings = settings or {}
    if name == "long_timer_hours":
        return long_timer_hours(dict(settings))
    if name not in ("target_hours_per_day", "target_percent"):
        raise KeyError(name)
    return _target(settings.get(name), getattr(DEFAULTS, name))


def read(loader: ConfigLoader) -> TimeSettings:
    """The user's targets and long-timer limit, from the loader's current
    block (defaults 8, 100 and 9; 0 stays 0)."""
    settings = block(loader)
    return TimeSettings(
        target_hours_per_day=value(settings, "target_hours_per_day"),
        target_percent=value(settings, "target_percent"),
        long_timer_hours=value(settings, "long_timer_hours"),
    )


def _stored(path) -> dict:
    """The user's time_settings.yml as a mapping ({} without one). A file
    that is not YAML or not a mapping is refused: merging into it would drop
    the keys it holds."""
    if not path.exists():
        return {}
    try:
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
    except yaml.YAMLError as ex:
        raise ValueError(f"{path} is not valid YAML: {ex}") from ex
    if data is None:
        return {}
    if not isinstance(data, dict):
        raise ValueError(f"{path} does not hold settings (a mapping of names to values)")
    return data


def save(loader: ConfigLoader, values: Mapping[str, Any]) -> None:
    """Merge `values` into the user's time_settings.yml, keeping every other
    key, then reload the loader's UI config, which the API and every tab read
    through `read` and `block`."""
    path = loader.user_path(FILENAME)
    with _save_lock:
        merged = {**_stored(path), **dict(values)}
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
        loader.reload_config(FILENAME)
