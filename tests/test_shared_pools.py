"""The connection pools for DATABASE_URL are opened once per process. Each
request resolves its user in a worker thread, so the first requests after a
start can ask for them at the same moment: without a lock, each built its own
set and all but one were never closed.

Fakes only: no database.
"""

import threading
import time

import pytest

from src import auth
from src import globals as wt_globals
from src import pg_connection

URL = "postgresql://worktimer_app@db/worktimer"


class _Pools:
    """Pools that take a while to open, as real ones do over the network."""

    opened: list = []

    def __init__(self, config):
        time.sleep(0.2)
        _Pools.opened.append(self)

    def signed_in_users(self) -> int:
        return 0

    def close(self):
        pass


@pytest.fixture(autouse=True)
def fake_pools(monkeypatch):
    monkeypatch.setenv("DATABASE_URL", URL)
    monkeypatch.setattr(wt_globals, "_shared_pools", {})
    monkeypatch.setattr(pg_connection, "Pools", _Pools)
    monkeypatch.setattr(auth, "_config", auth.AuthConfig())  # single-user
    _Pools.opened = []


def test_two_first_calls_at_once_build_one_set_of_pools():
    start = threading.Barrier(2)
    got = []

    def first_request():
        start.wait(5)
        got.append(wt_globals._shared_pools_for(URL))

    threads = [threading.Thread(target=first_request) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(5)

    assert len(_Pools.opened) == 1
    assert got == [_Pools.opened[0]] * 2
    assert wt_globals._shared_pools == {URL: _Pools.opened[0]}


# ── 6.4.2: the server's test copy runs single-user on a copy of hosted data ──


class _SignedInPools(_Pools):
    """A copy of the hosted database: people have signed in to it."""

    closed = 0

    def __init__(self, config):
        _Pools.opened.append(self)

    def signed_in_users(self) -> int:
        return 6

    def close(self):
        _SignedInPools.closed += 1


def test_single_user_refuses_a_database_people_signed_in_to(monkeypatch):
    from src.pg_connection import ConfigError

    monkeypatch.setattr(pg_connection, "Pools", _SignedInPools)
    _SignedInPools.closed = 0

    with pytest.raises(ConfigError, match="6 signed-in user"):
        wt_globals._shared_pools_for(URL)
    assert _SignedInPools.closed == 1 and wt_globals._shared_pools == {}


def test_the_test_copy_runs_single_user_as_user_1_and_says_so(monkeypatch, caplog):
    monkeypatch.setattr(pg_connection, "Pools", _SignedInPools)
    monkeypatch.setattr(auth, "_config", auth.AuthConfig(test_copy=True))

    with caplog.at_level("WARNING"):
        assert wt_globals.user_key_for(None) == pg_connection.LOCAL_USER == 1

    assert wt_globals._shared_pools == {URL: _Pools.opened[0]}
    assert "Test copy (WORKTIMER_TEST_COPY=1)" in caplog.text
    assert "6 signed-in user(s)" in caplog.text
