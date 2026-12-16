"""Settings from the environment work without a .env file (fixed in 5.1.2).

`docker compose` passes a variable that's missing from .env as an empty
string, and the app turned an empty DB_NAME into the path data/ — a server
error on every page. (DB_NAME still names the data folder's anchor, the
settings' db_path; the database itself is Postgres, from 6.4.0.)

6.4.0 (spec release-6-4-0, D9): `docker compose up -d` runs the Postgres stack
with the app on port 8080, and .env.template's commented values are compose's
defaults — so its DATABASE_URL lines reach the stack's database as they are."""

import os
import re
from pathlib import Path

import pytest

from src.config import ConfigLoader

COMPOSE = Path(__file__).resolve().parents[1] / "docker-compose.yml"
TEMPLATE = Path(__file__).resolve().parents[1] / ".env.template"

# ${VAR}, ${VAR:-default}, ${VAR:?error} and bare $VAR ($$ is an escaped $).
_REFERENCE = re.compile(r"\$\{([^}]*)\}|(?<!\$)\$([A-Za-z_]\w*)")


def _variables_without_a_default(compose_text):
    missing = []
    for match in _REFERENCE.finditer(compose_text):
        body = match.group(1)
        if body is None or not re.fullmatch(r"\w+:[-?].*", body):
            missing.append(match.group(0))
    return missing


def test_every_compose_variable_has_a_default():
    """`:-default`, or `:?message` to insist on a value — never a silent
    blank."""
    assert _variables_without_a_default(COMPOSE.read_text(encoding="utf-8")) == []


def test_the_compose_check_spots_a_variable_without_a_default():
    assert _variables_without_a_default(
        "- DB_NAME=${DB_NAME}\n- A=$A\n- B=${B:-x}\n- C=${C:?set C}\n- D=$$D\n"
    ) == ["${DB_NAME}", "$A"]


def _settings(monkeypatch, tmp_path, **env):
    monkeypatch.chdir(tmp_path)  # _load_settings creates data/ under the cwd
    for name in ("DB_NAME", "DEBUG_MODE"):
        if name in env:
            monkeypatch.setenv(name, env[name])
        else:
            monkeypatch.delenv(name, raising=False)
    loader = ConfigLoader()
    loader._load_settings()
    return loader.configs["settings"]


@pytest.mark.parametrize("env", [{}, {"DB_NAME": ""}], ids=["unset", "empty"])
def test_a_missing_db_name_opens_the_default_database(monkeypatch, tmp_path, env):
    settings = _settings(monkeypatch, tmp_path, **env)

    assert settings.db_path == os.path.join("data", "worktimer.db")


def test_a_db_name_is_used_when_set(monkeypatch, tmp_path):
    assert _settings(monkeypatch, tmp_path, DB_NAME="other.db").db_path == os.path.join(
        "data", "other.db")


@pytest.mark.parametrize("value, expected", [("", False), ("false", False), ("true", True),
                                             ("TRUE", True)])
def test_debug_mode(monkeypatch, tmp_path, value, expected):
    assert _settings(monkeypatch, tmp_path, DEBUG_MODE=value).debug_mode is expected


# ── 6.4.0: the Postgres stack's defaults ────────────────────────────────────


def _compose_defaults() -> dict:
    """{VAR: default} of every ${VAR:-default} in docker-compose.yml."""
    text = COMPOSE.read_text(encoding="utf-8")
    return dict(re.findall(r"\$\{(\w+):-([^}]*)\}", text))


def _template_values() -> dict:
    """{VAR: value} of the template's lines, commented out or not."""
    values = {}
    for line in TEMPLATE.read_text(encoding="utf-8").splitlines():
        match = re.fullmatch(r"#? ?([A-Z_]+)=(.*)", line.strip())
        if match:
            values[match.group(1)] = match.group(2)
    return values


def test_the_app_listens_on_8080_by_default():
    import yaml

    app = yaml.safe_load(COMPOSE.read_text(encoding="utf-8"))["services"]["worktimer-pg"]
    defaults = _compose_defaults()
    ports = [re.sub(r"\$\{(\w+):-[^}]*\}", lambda m: defaults[m.group(1)], p)
             for p in app["ports"]]

    assert ports == ["127.0.0.1:8080:8080"]


@pytest.mark.parametrize("name", [
    "POSTGRES_PASSWORD", "PG_PORT", "PG_APP_PORT", "WORKTIMER_APP_PASSWORD",
    "WORKTIMER_READONLY_PASSWORD", "BACKUP_INTERVAL_SECONDS", "BACKUP_KEEP",
    "BACKUP_KEEP_MONTHLY",
])
def test_the_template_shows_the_compose_defaults(name):
    assert _template_values()[name] == _compose_defaults()[name]


def test_the_template_database_urls_reach_the_stack_database():
    defaults, template = _compose_defaults(), _template_values()
    where = f"127.0.0.1:{defaults['PG_PORT']}/worktimer"

    assert template["DATABASE_URL"] == (
        f"postgresql://worktimer_app:{defaults['WORKTIMER_APP_PASSWORD']}@{where}")
    assert template["DATABASE_URL_READONLY"] == (
        f"postgresql://worktimer_readonly:{defaults['WORKTIMER_READONLY_PASSWORD']}@{where}")
    assert "DB_NAME" not in template  # the SQLite file's name is gone from the template
