"""Monitoring: a health check for Docker and an outbound heartbeat.

- **GET /healthz**, for Docker's health check on the app container: 200 ``ok``
  while the database answers, 503 ``unavailable`` when it doesn't. No sign-in,
  and nothing else in the answer: it tells only whether the app reaches its
  database. Without DATABASE_URL (SQLite) there is no server to be down, so
  it answers ``ok``.
- **The heartbeat**, with HEALTHCHECK_APP_URL set (a Healthchecks.io-style
  ping URL): at start-up and then every PING_INTERVAL seconds the same
  database check, then a GET of the URL, or of ``<url>/fail`` when the check
  failed. Healthchecks.io emails the owner when the pings stop or fail.
  Outbound only, and a ping carries no data. Unset: no heartbeat.

The backup service pings its own URL (scripts/pg_backup.sh).
"""

import asyncio
import logging
import os
from urllib.request import urlopen

from fastapi.responses import PlainTextResponse

logger = logging.getLogger(__name__)

PING_INTERVAL = 300  # seconds between heartbeats (the Healthchecks.io check's period)
PING_TIMEOUT = 10  # seconds a ping may take
DB_TIMEOUT = 3  # seconds the database check waits for a connection: under Docker's 5 s


def _pools(url: str):
    """The app's own connection pools for `url` (src/globals.py)."""
    from ..globals import _shared_pools_for

    return _shared_pools_for(url)


def database_ok() -> bool:
    """Whether the database answers. Blocking: run it in a thread."""
    url = os.getenv("DATABASE_URL")
    if not url:
        return True
    try:
        _pools(url).ping(timeout=DB_TIMEOUT)
    except Exception as e:
        logger.warning("Database check failed: %s", e)
        return False
    return True


async def healthz() -> PlainTextResponse:
    """GET /healthz: the database check, off the event loop."""
    if await asyncio.to_thread(database_ok):
        return PlainTextResponse("ok")
    return PlainTextResponse("unavailable", status_code=503)


def ping(url: str) -> None:
    """GET `url`, sending no data. Blocking: run it in a thread."""
    with urlopen(url, timeout=PING_TIMEOUT):
        pass


async def beat(url: str) -> None:
    """One heartbeat: the database check, then `url`, or `<url>/fail` when the
    check failed. An error is logged, never raised."""
    try:
        ok = await asyncio.to_thread(database_ok)
        await asyncio.to_thread(ping, url if ok else url.rstrip("/") + "/fail")
    except Exception as e:
        logger.warning("Heartbeat ping failed: %s", e)


async def heartbeat(url: str, interval: float = PING_INTERVAL) -> None:
    """A beat now and every `interval` seconds after it, until cancelled."""
    while True:
        await beat(url)
        await asyncio.sleep(interval)


def start_heartbeat() -> asyncio.Task | None:
    """At app start-up: the heartbeat task when HEALTHCHECK_APP_URL is set,
    else none."""
    url = os.getenv("HEALTHCHECK_APP_URL", "").strip()
    if not url:
        return None
    from nicegui import background_tasks

    return background_tasks.create(heartbeat(url), name="heartbeat")


def install(app) -> None:
    """Add GET /healthz and the start-up heartbeat to the app (before ui.run)."""
    app.add_api_route("/healthz", healthz, methods=["GET"], include_in_schema=False)
    app.on_startup(start_heartbeat)
