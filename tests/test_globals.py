"""Tests for src/globals.py — shared DB (§3.1), Postgres only (6.4.0), and
scheduler math (§1.6)."""

import datetime

import pytest

from src import auth
from src import globals as wt_globals
from src.globals import QueryEngine, _seconds_until_next
from src.pg_connection import DATABASE_REQUIRED, ConfigError


@pytest.fixture
def app_url(pg_schema_db, pg_logins, monkeypatch):
    """DATABASE_URL as the app role, single-user; the app's shared data layer
    and pools for it are dropped afterwards."""
    from psycopg.conninfo import make_conninfo

    url = make_conninfo(pg_schema_db, user="worktimer_app", password=pg_logins["worktimer_app"])
    monkeypatch.setenv("DATABASE_URL", url)
    monkeypatch.delenv("DATABASE_URL_READONLY", raising=False)
    monkeypatch.delenv("WORKTIMER_AUTH", raising=False)
    monkeypatch.setattr(auth, "_config", None)  # single-user, read again
    yield url
    for key in [k for k in wt_globals._shared_databases if k[0] == url]:
        wt_globals._shared_databases.pop(key)
    if url in wt_globals._shared_pools:
        wt_globals._shared_pools.pop(url).close()


@pytest.mark.postgres
def test_query_engines_share_one_database(app_url, tmp_path, null_logger):
    path = str(tmp_path / "worktimer.db")
    qe1 = QueryEngine(path, null_logger)
    qe2 = QueryEngine(path, null_logger)

    assert qe1.db is qe2.db  # one data layer per user, not per tab
    assert wt_globals._shared_databases[(app_url, 1)] is qe1.db
    assert qe1.db.backend == "postgres"


def test_without_a_database_url_nothing_opens(monkeypatch, tmp_path, null_logger):
    monkeypatch.delenv("DATABASE_URL", raising=False)

    with pytest.raises(ConfigError) as refused:
        QueryEngine(str(tmp_path / "worktimer.db"), null_logger)
    assert str(refused.value) == DATABASE_REQUIRED
    with pytest.raises(ConfigError, match="WorkTimer runs on Postgres: set DATABASE_URL"):
        wt_globals._open_database(str(tmp_path / "worktimer.db"), null_logger, 1)
    assert not (tmp_path / "worktimer.db").exists()  # no SQLite file made either


def test_main_refuses_to_start_without_a_database_url(monkeypatch):
    import main

    monkeypatch.delenv("DATABASE_URL", raising=False)

    with pytest.raises(SystemExit) as refused:
        main._require_database()
    assert str(refused.value) == DATABASE_REQUIRED
    assert "`docker compose up -d postgres` starts one" in DATABASE_REQUIRED


def test_seconds_until_next_uses_today_when_not_passed():
    now = datetime.datetime(2026, 8, 3, 0, 30)
    # 00:30 -> today's 02:00 is 1h30m away, NOT ~25h.
    assert _seconds_until_next(2, now) == 5400


def test_seconds_until_next_rolls_to_tomorrow_when_passed():
    now = datetime.datetime(2026, 8, 3, 3, 0)
    # 03:00 -> next 02:00 is tomorrow, 23h away.
    assert _seconds_until_next(2, now) == 23 * 3600


def test_seconds_until_next_exactly_on_hour_rolls_forward():
    now = datetime.datetime(2026, 8, 3, 2, 0)
    assert _seconds_until_next(2, now) == 24 * 3600


def test_seconds_until_next_midnight():
    # Midnight = hour 0 — used by the time-tracker's midnight date-rollover timer.
    assert _seconds_until_next(0, datetime.datetime(2026, 8, 3, 14, 30)) == 9.5 * 3600
    assert _seconds_until_next(0, datetime.datetime(2026, 8, 3, 23, 59)) == 60
