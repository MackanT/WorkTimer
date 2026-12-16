"""Monitoring (src/services/heartbeat.py): GET /healthz for Docker's health
check, and the outbound heartbeat to a Healthchecks.io ping URL — with fake
pools and a fake HTTP client; Pools.ping itself on the dev Postgres."""

import asyncio
import urllib.error

import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

from src.services import heartbeat

URL = "https://hc-ping.example/0b1c"


class _Pools:
    def __init__(self, fails=False):
        self.fails, self.timeouts = fails, []

    def ping(self, timeout):
        self.timeouts.append(timeout)
        if self.fails:
            raise OSError("connection refused")


class _App(FastAPI):
    """The app as NiceGUI gives it: FastAPI plus on_startup."""

    def on_startup(self, handler):
        self.startup = handler


@pytest.fixture
def pools(monkeypatch):
    """The app's pools, faked; DATABASE_URL set, so the check asks them."""
    fake = _Pools()
    monkeypatch.setenv("DATABASE_URL", "postgresql://worktimer_app@db/worktimer")
    monkeypatch.setattr(heartbeat, "_pools", lambda url: fake)
    return fake


@pytest.fixture
def client():
    app = _App()
    heartbeat.install(app)
    assert app.startup is heartbeat.start_heartbeat
    return TestClient(app)


@pytest.fixture
def pings(monkeypatch):
    """Every URL the heartbeat GETs (fake HTTP), with its timeout. Set
    `pings.error` to make the next one fail."""
    class _Sent(list):
        error = None

    sent = _Sent()

    class _Response:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    def urlopen(url, timeout):
        sent.append((url, timeout))
        error, sent.error = sent.error, None
        if error:
            raise error
        return _Response()

    monkeypatch.setattr(heartbeat, "urlopen", urlopen)
    return sent


# ── GET /healthz ────────────────────────────────────────────────────────────


def test_healthz_is_ok_while_the_database_answers(client, pools):
    response = client.get("/healthz")

    assert (response.status_code, response.content) == (200, b"ok")
    assert pools.timeouts == [heartbeat.DB_TIMEOUT]


def test_healthz_is_unavailable_when_the_database_does_not_answer(client, pools):
    pools.fails = True

    response = client.get("/healthz")

    assert (response.status_code, response.content) == (503, b"unavailable")


def test_healthz_is_unavailable_without_a_database_url(client, monkeypatch):
    # Start-up refuses without DATABASE_URL (6.4.0): there is no database-less
    # "ok" any more.
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.setattr(heartbeat, "_pools", lambda url: pytest.fail("no pools without a URL"))

    response = client.get("/healthz")

    assert (response.status_code, response.text) == (503, "unavailable")


# ── the heartbeat ───────────────────────────────────────────────────────────


async def test_a_beat_pings_the_url_when_the_database_answers(pools, pings):
    await heartbeat.beat(URL)

    assert pings == [(URL, heartbeat.PING_TIMEOUT)]


async def test_a_beat_pings_fail_when_the_database_check_fails(pools, pings):
    pools.fails = True

    await heartbeat.beat(URL + "/")

    assert pings == [(URL + "/fail", heartbeat.PING_TIMEOUT)]


async def test_a_failed_ping_is_logged_and_never_stops_the_heartbeat(pools, pings, caplog):
    pings.error = urllib.error.URLError("no route to host")

    task = asyncio.create_task(heartbeat.heartbeat(URL, interval=0))
    for _ in range(200):
        if len(pings) >= 3:
            break
        await asyncio.sleep(0.01)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert len(pings) >= 3 and {url for url, _ in pings} == {URL}
    assert "Heartbeat ping failed" in caplog.text


async def test_no_heartbeat_without_a_ping_url(monkeypatch):
    monkeypatch.delenv("HEALTHCHECK_APP_URL", raising=False)

    assert heartbeat.start_heartbeat() is None


async def test_the_heartbeat_starts_with_a_ping_url(monkeypatch, pools, pings):
    from nicegui import core

    monkeypatch.setattr(core, "loop", asyncio.get_running_loop())
    monkeypatch.setenv("HEALTHCHECK_APP_URL", URL)

    task = heartbeat.start_heartbeat()
    try:
        for _ in range(200):
            if pings:
                break
            await asyncio.sleep(0.01)
        assert pings == [(URL, heartbeat.PING_TIMEOUT)]  # the first beat right away
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task


# ── Pools.ping on the dev Postgres ──────────────────────────────────────────


@pytest.mark.postgres
def test_pools_ping_asks_the_database_without_a_user(pg_schema_db, pg_logins):
    from psycopg.conninfo import make_conninfo
    from psycopg_pool import PoolClosed

    from src.pg_connection import PgConfig, Pools

    pools = Pools(PgConfig(make_conninfo(pg_schema_db, user="worktimer_app",
                                         password=pg_logins["worktimer_app"])),
                  min_size=1, max_size=1)
    try:
        pools.ping()  # no user key: a transaction would refuse one
    finally:
        pools.close()

    with pytest.raises(PoolClosed):
        pools.ping(timeout=1)
