"""The Postgres test fixtures (v6 phase 1.1): the dev server is what the v6
schema needs, and every test gets a fresh, empty database of its own; without
a reachable server they skip, except under WORKTIMER_REQUIRE_PG=1 (CI)."""

import socket
from pathlib import Path

import pytest

psycopg = pytest.importorskip("psycopg")
pytest_plugins = ["pytester"]


@pytest.mark.postgres
def test_server_has_what_the_v6_schema_needs(pg_db):
    with psycopg.connect(pg_db) as conn:
        assert conn.info.server_version >= 180000
        conn.execute("create extension btree_gist")  # the no-overlap wage constraint
        assert conn.execute("show timezone").fetchone()[0] in ("UTC", "Etc/UTC")


@pytest.mark.postgres
@pytest.mark.parametrize("run", [1, 2])
def test_each_test_gets_a_fresh_empty_database(pg_db, run):
    """Both runs create the same table: sharing a database would collide."""
    with psycopg.connect(pg_db) as conn:
        tables = conn.execute(
            "select count(*) from information_schema.tables where table_schema = 'public'"
        ).fetchone()[0]
        conn.execute("create table scratch (x int)")
    assert tables == 0


def _a_port_nobody_listens_on() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def test_without_a_reachable_postgres_ci_fails_instead_of_skipping(pytester, monkeypatch):
    """With WORKTIMER_REQUIRE_PG=1 (CI, spec D20) a Postgres that can't be
    reached fails the tests that need it, so a run never passes on skips;
    without it they skip. The real fixtures (tests/conftest.py), each time in
    a pytest run of its own, pointed at a port where nothing listens."""
    pytester.makeconftest((Path(__file__).parent / "conftest.py").read_text(encoding="utf-8"))
    pytester.makepyfile("def test_needs_postgres(pg_db):\n    pass\n")
    port = _a_port_nobody_listens_on()
    monkeypatch.setenv("WORKTIMER_TEST_PG_URL", f"postgresql://postgres@127.0.0.1:{port}/postgres")

    monkeypatch.setenv("WORKTIMER_REQUIRE_PG", "1")
    required = pytester.runpytest_subprocess("-p", "no:cacheprovider", "-rs")
    required.assert_outcomes(errors=1)
    required.stdout.fnmatch_lines(["*Postgres not reachable and WORKTIMER_REQUIRE_PG=1*"])

    monkeypatch.delenv("WORKTIMER_REQUIRE_PG")
    local = pytester.runpytest_subprocess("-p", "no:cacheprovider", "-rs")
    local.assert_outcomes(skipped=1)
    local.stdout.fnmatch_lines(["*Postgres not reachable*docker compose up -d postgres*"])
