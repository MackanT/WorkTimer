"""
Configuration Management Module

Handles loading and validation of all YAML configuration files.
Uses Pydantic models for type safety and validation.
"""

import math
import os
import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

import yaml
from pydantic import BaseModel, ConfigDict, Field, field_validator


## Configuration Models ##


class ConfigSettings(BaseModel):
    """Settings configuration (resolved from .env, not a YAML file)"""

    debug_mode: bool = False
    db_path: str = "worktimer.db"


# A work-item tag's colour when it has none: Settings → Tags' preset.
DEFAULT_TAG_COLOR = "#b71c1c"


def tag_color(value: Any) -> str:
    """`value` as a tag's colour: the text, stripped, or DEFAULT_TAG_COLOR
    when it is empty, missing or not text."""
    if isinstance(value, str) and value.strip():
        return value.strip()
    return DEFAULT_TAG_COLOR


class DevOpsTagConfig(BaseModel):
    """DevOps tag configuration"""

    name: str
    color: str = DEFAULT_TAG_COLOR
    icon: Optional[str] = None

    @field_validator("color", mode="before")
    @classmethod
    def _default_color(cls, v):
        """A tag Settings saved with an emptied colour (before 6.9.0) has
        none, or an empty one, in devops_tags.yml: it loads with the default,
        so the user's next config load works (spec next-ui-build-5 D15 fix 1)."""
        return tag_color(v)


class ConfigDevOpsTags(BaseModel):
    """DevOps tags configuration from devops_tags.yml"""

    devops_tags: List[DevOpsTagConfig] = Field(default_factory=list)


class ConfigUI(BaseModel):
    """UI configuration from config_ui.yml

    info_page:
        info: {meta: {...}}
        changelog: {meta: {...}}
    add_data_page:
        customer: {add: {...}, update: {...}}
    """

    model_config = ConfigDict(extra="allow")

    def model_dump(self, **kwargs) -> dict:
        """Return raw dict of all pages"""
        return getattr(self, "__pydantic_extra__", {}) or {}


class QueryConfig(BaseModel):
    """Query editor form configuration (the 'query' section of config_ui.yml)"""

    query: Dict[str, Any] = Field(default_factory=dict)

    model_config = ConfigDict(extra="allow")


class ThemeConfig(BaseModel):
    """Theme configuration for webpage"""

    primary: str
    secondary: str
    dark: str
    dark_page: str

    positive: str
    negative: str
    info: str
    warning: str

    accent: str
    muted: str
    divider: str
    toolbar_bg: str
    nav_bg: str
    border: str


class ConfigNotepad(BaseModel):
    """Notepad configuration from config_notepad.yml"""

    note_colors: Dict[str, str] = Field(default_factory=dict)
    note_icons: Dict[str, str] = Field(default_factory=dict)
    external_notes: List[Dict[str, Any]] = Field(default_factory=list)


class DevOpsContactConfig(BaseModel):
    """DevOps contact configuration"""

    contacts: List[str] = Field(default_factory=list)
    assignees: List[str] = Field(default_factory=list)
    default_assignee: Optional[str] = None


class ConfigDevOpsContacts(BaseModel):
    """DevOps contacts configuration from devops_contacts.yml"""

    customers: Dict[str, DevOpsContactConfig] = Field(default_factory=dict)
    default: DevOpsContactConfig = Field(default_factory=DevOpsContactConfig)

    @field_validator("customers", mode="before")
    @classmethod
    def convert_customer_dicts(cls, v):
        """Convert customer contact dicts to DevOpsContactConfig objects"""
        if not isinstance(v, dict):
            return v
        return {
            customer: DevOpsContactConfig(**contact_data)
            if isinstance(contact_data, dict)
            else contact_data
            for customer, contact_data in v.items()
        }


## Configuration Loader ##

# time_settings.long_timer_hours when it is missing or unreadable (6.4.0, D24).
LONG_TIMER_HOURS_DEFAULT = 9.0


def long_timer_hours(time_settings: Optional[dict]) -> float:
    """The user's long-timer limit in hours (time_settings.long_timer_hours,
    from config_ui.yml with the user's time_settings.yml merged over it):
    0 = off. Missing, not a number or negative: the default, 9."""
    value = (time_settings or {}).get("long_timer_hours", LONG_TIMER_HOURS_DEFAULT)
    if isinstance(value, bool):
        return LONG_TIMER_HOURS_DEFAULT
    try:
        hours = float(value)
    except (TypeError, ValueError):
        return LONG_TIMER_HOURS_DEFAULT
    return hours if math.isfinite(hours) and hours >= 0 else LONG_TIMER_HOURS_DEFAULT


def merge_description_templates(ui_yaml: dict, overrides: dict) -> None:
    """Overlay per-level description templates (Settings → Trackers →
    "Description templates") onto the add form's description_editor field,
    in place. Only string values are taken; unknown levels are added."""
    clean = {k: v for k, v in (overrides or {}).items() if isinstance(v, str)}
    if not clean:
        return
    fields = (
        ((ui_yaml.get("board_devops_forms") or {}).get("add") or {}).get("fields")
        or []
    )
    for field in fields:
        if isinstance(field, dict) and field.get("name") == "description_editor":
            field["templates"] = {**(field.get("templates") or {}), **clean}
            return


@dataclass
class _ConfigSpec:
    """Declarative spec for a single YAML config file."""

    filename: str
    key: str
    model: type
    required: bool = True
    has_template: bool = False
    transform: Optional[Callable] = None       # raw_dict -> dict passed to model(**...)
    default_factory: Optional[Callable] = None  # () -> model instance when file is missing


def _db_path() -> str:
    # The database is Postgres (DATABASE_URL); this path only names the data
    # folder, its parent. `or`, not a getenv default: an empty DB_NAME
    # (`DB_NAME=` in .env) would make data/ itself the path.
    return os.path.join("data", os.getenv("DB_NAME") or "worktimer.db")


def _data_dir() -> Path:
    """The data folder (the PAT key, backups, users' files)."""
    return Path(_db_path()).parent


class ConfigLoader:
    """Load and validate all configuration files.

    `config_folder` holds what ships — config_ui.yml, the styles, the
    templates — and is shared. The files Settings writes (USER_FILES — the
    colour palette among them) are the user's own (v6 Phase 6): in the
    settings folder for user 1 and in data/users/<key>/config/ for everyone
    else, created from the shared templates where one exists. The install's
    own written file (INSTALL_FILES) lives in the settings folder too.

    The settings folder is `config_folder` itself unless WORKTIMER_SETTINGS_DIR
    names another — under Docker a folder in the mounted data/, because the
    image's config/ is replaced on every build.
    """

    USER_FILES = frozenset({
        "time_settings.yml", "description_templates.yml", "devops_contacts.yml",
        "devops_tags.yml", "tracker_defaults.yml", "config_theme.yml",
        "appearance.yml",  # the new front end's accent (src/appearance.py)
    })
    INSTALL_FILES = frozenset({"config_notepad.yml"})
    # USER_FILES read straight from disk each time they are used, so a reload
    # has nothing to refresh (src/tracker_defaults.py, src/appearance.py).
    READ_WHEN_USED = frozenset({"tracker_defaults.yml", "appearance.yml"})

    _REGISTRY: List[_ConfigSpec] = [
        _ConfigSpec(
            filename="devops_contacts.yml",
            key="devops_contacts",
            model=ConfigDevOpsContacts,
            required=False,
            has_template=True,
            default_factory=lambda: ConfigDevOpsContacts(
                customers={}, default=DevOpsContactConfig(contacts=[], assignees=[])
            ),
        ),
        _ConfigSpec(
            filename="devops_tags.yml",
            key="devops_tags",
            model=ConfigDevOpsTags,
            required=False,
            has_template=True,
            default_factory=lambda: ConfigDevOpsTags(),
        ),
        _ConfigSpec(
            filename="config_theme.yml",
            key="theme",
            model=ThemeConfig,
            required=True,
            has_template=True,
            transform=lambda d: d.get("colors", {}),
        ),
        _ConfigSpec(
            filename="config_notepad.yml",
            key="notepad",
            model=ConfigNotepad,
            required=True,
            has_template=True,
        ),
    ]

    def __init__(self, config_folder: str = "config", user_key: int = 1):
        from .user_paths import user_dir

        self.config_folder = Path(config_folder)
        self.settings_folder = Path(os.getenv("WORKTIMER_SETTINGS_DIR") or self.config_folder)
        self.user_key = user_key
        self.user_folder = (self.settings_folder if user_key == 1
                            else user_dir(_data_dir(), user_key) / "config")
        self.configs: Dict[str, Any] = {}

    def user_path(self, filename: str) -> Path:
        """Where `filename` lives for this loader's user: their own folder for
        a file Settings writes, the settings folder for the install's written
        files, the shared config folder for what ships."""
        if filename in self.USER_FILES:
            return self.user_folder / filename
        if filename in self.INSTALL_FILES:
            return self.settings_folder / filename
        return self.config_folder / filename

    def _load_yaml(self, filename: str, required: bool = True) -> Optional[dict]:
        """Load a YAML file with error handling"""
        filepath = self.user_path(filename)

        if not filepath.exists():
            if required:
                raise FileNotFoundError(f"Required config file not found: {filepath}")
            print(f"WARNING: {filepath} not found. Using defaults.")
            return None

        try:
            with filepath.open(encoding="utf-8") as f:
                data = yaml.safe_load(f)
                print(f"[OK] Loaded {filename}")
                return data
        except yaml.YAMLError as e:
            raise ValueError(f"Error parsing YAML in {filepath}: {e}")
        except Exception as e:
            raise RuntimeError(f"Error loading {filepath}: {e}")

    def _ensure_from_template(self, filename: str) -> None:
        """Copy <filename>.template to <filename> if the live file does not exist."""
        live = self.user_path(filename)
        template = self.config_folder / f"{filename}.template"
        if not live.exists():
            if template.exists():
                live.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(template, live)
                print(f"  Created {filename} from template")
            else:
                print(f"WARNING: Neither {filename} nor its template found.")

    def _load_spec(self, spec: _ConfigSpec) -> None:
        """Load a single config spec and store the result in self.configs."""
        if spec.has_template:
            self._ensure_from_template(spec.filename)
        raw = self._load_yaml(spec.filename, required=spec.required)
        if raw is None:
            if spec.default_factory:
                self.configs[spec.key] = spec.default_factory()
            return
        data = spec.transform(raw) if spec.transform else raw
        self.configs[spec.key] = spec.model(**data)

    def _load_settings(self) -> None:
        """Load settings from environment variables (no YAML file)."""
        db_path = _db_path()
        os.makedirs(os.path.dirname(db_path), exist_ok=True)
        self.configs["settings"] = ConfigSettings(
            db_path=db_path,
            debug_mode=os.getenv("DEBUG_MODE", "false").lower() == "true",
        )
        from .pg_connection import describe_database

        print(
            f"  DB: {describe_database()}, "
            f"Debug: {self.configs['settings'].debug_mode}"
        )

    def _load_ui_config(self) -> None:
        """Load config_ui.yml and extract the ui and query sub-configs."""
        ui_yaml = self._load_yaml("config_ui.yml", required=True)

        # Optional per-install override written by Settings → "Time & billing".
        # Kept as its own small file so the app never rewrites the heavily
        # commented config_ui.yml; keys here win over its time_settings block.
        ts_override = self.user_path("time_settings.yml")
        if ts_override.exists():
            overrides = self._load_yaml("time_settings.yml", required=False) or {}
            ui_yaml["time_settings"] = {
                **(ui_yaml.get("time_settings") or {}),
                **overrides,
            }

        # Optional per-install description-template override written by
        # Settings → Trackers → "Description templates" (same pattern).
        dt_override = self.user_path("description_templates.yml")
        if dt_override.exists():
            dt = self._load_yaml("description_templates.yml", required=False) or {}
            merge_description_templates(ui_yaml, dt.get("templates") or {})

        self.configs["ui"] = ConfigUI(**ui_yaml)
        self.configs["query"] = QueryConfig(**{"query": ui_yaml.get("query", {})})

    def load_all(self) -> Dict[str, Any]:
        """Load and validate all configuration files"""
        if self.configs:
            return self.configs

        print("\n=== Loading Configuration Files ===")
        self._load_settings()
        self._load_ui_config()
        for spec in self._REGISTRY:
            self._load_spec(spec)
        print("=== Configuration Loading Complete ===\n")
        return self.configs

    def get(self, key: str) -> Any:
        """Get a specific configuration"""
        return self.configs.get(key)

    def get_raw_dict(self, key: str) -> dict:
        """Get configuration as raw dictionary (for backward compatibility)"""
        config = self.configs.get(key)
        if config is None:
            return {}
        if isinstance(config, BaseModel):
            return config.model_dump()
        return config

    def reload_config(self, filename: str) -> None:
        """Re-read a config file from disk and update the in-memory cache.

        Args:
            filename: The config filename (e.g. 'devops_contacts.yml').
        """
        # The UI config (and the small override files merged into it) is
        # loaded outside the spec registry.
        if filename in (
            "config_ui.yml",
            "time_settings.yml",
            "description_templates.yml",
        ):
            self._load_ui_config()
            return
        if filename in self.READ_WHEN_USED:  # nothing kept in memory to refresh
            return
        for spec in self._REGISTRY:
            if spec.filename == filename:
                self._load_spec(spec)
                return
        print(f"WARNING: No reload handler for '{filename}'")
