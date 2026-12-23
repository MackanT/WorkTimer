"""
Checks GitHub for a newer version of WorkTimer once per day.

A check that cannot tell, because GitHub could not be reached or its answer
could not be read, says so (`checked: False`) instead of "nothing newer", and
is tried again after _RETRY_SECONDS rather than the next day (spec
next-ui-build-5 D14, ticket 15).
"""

import asyncio
import logging
import time
import urllib.request
import tomllib
from datetime import datetime, timedelta
from pathlib import Path

from nicegui import app

logger = logging.getLogger(__name__)

# Local pyproject.toml lives two directories above this file (src/services/ → root)
_LOCAL_PYPROJECT = Path(__file__).parent.parent.parent / "pyproject.toml"
_PYPROJECT_URL = (
    "https://raw.githubusercontent.com/mackant/worktimer"
    "/refs/heads/main/pyproject.toml"
)
_CHANGELOG_URL = (
    "https://raw.githubusercontent.com/mackant/worktimer"
    "/refs/heads/main/docs/CHANGELOG.md"
)
_CHECK_INTERVAL = timedelta(hours=24)
# A failed check is tried again this long after it ended (seconds), not a day later.
_RETRY_SECONDS = 15 * 60

# Process-level cache so multiple clients don't re-trigger the network call:
# the last check that read main's version, and when the last failed one ended
# (time.monotonic(); None once a check succeeds).
_process_cache: dict | None = None
_failed_at: float | None = None


def _is_newer(latest: str, current: str) -> bool:
    """True only when `latest` is a strictly higher version than `current`.

    Uses packaging.version for proper semver ordering (so 5.0.10 > 5.0.2 and a
    local build ahead of main never flags a "downgrade"). Falls back to a plain
    string inequality if a version can't be parsed. Returns False when the
    current version is unknown (can't compare) or the two are equal.
    """
    if not latest or latest == current or current == "unknown":
        return False
    try:
        from packaging.version import parse as _parse
        return _parse(latest) > _parse(current)
    except Exception:
        return latest != current


def _current_version() -> str:
    """Read version from the local pyproject.toml (always available from source)."""
    try:
        with open(_LOCAL_PYPROJECT, "rb") as f:
            return tomllib.load(f)["project"]["version"]
    except Exception:
        return "unknown"


def github_issue_url(kind: str) -> str:
    """Prefilled GitHub new-issue link ('bug' or anything else = feature
    request), carrying the environment details a report always needs
    (app version, Docker vs direct). No API, no tokens — the user submits
    the issue themselves in the browser."""
    import os
    from urllib.parse import urlencode

    in_docker = bool(os.getenv("WORKTIMER_DOCKER")) or os.path.exists("/.dockerenv")
    env = (
        f"WorkTimer v{_current_version()} · "
        f"{'Docker' if in_docker else 'direct Python'}"
    )
    if kind == "bug":
        params = {
            "title": "[Bug] ",
            "labels": "bug",
            "body": (
                "## What happened\n\n\n"
                "## What I expected\n\n\n"
                "## Steps to reproduce\n\n1. \n\n"
                f"---\n_{env}_\n"
            ),
        }
    else:
        params = {
            "title": "[Feature] ",
            "labels": "enhancement",
            "body": (
                "## The idea\n\n\n"
                "## Why it helps\n\n\n"
                f"---\n_{env}_\n"
            ),
        }
    return f"https://github.com/mackant/worktimer/issues/new?{urlencode(params)}"


def extract_whats_new(changelog_text: str, since_version: str) -> str:
    """The changelog sections for versions strictly newer than `since_version`,
    as markdown ('### x.y.z (date)' headings and their bodies). Empty string
    when there is nothing newer (or nothing parseable)."""
    import re

    out = []
    for sec in re.split(r"(?m)^### ", changelog_text or "")[1:]:
        m = re.match(r"(\d+\.\d+\.\d+)", sec)
        if m and _is_newer(m.group(1), since_version):
            out.append("### " + sec.rstrip())
    return "\n\n".join(out)


def fetch_remote_changelog_blocking() -> str:
    """Blocking fetch of main's CHANGELOG.md — run in a thread executor. Used
    by the update badge's what's-new preview (the local changelog predates the
    version the badge is announcing)."""
    with urllib.request.urlopen(_CHANGELOG_URL, timeout=5) as resp:
        return resp.read().decode("utf-8")


def _fetch_latest_blocking() -> str:
    """Blocking HTTP fetch — must run in a thread executor. Raises when main's
    pyproject.toml cannot be fetched or read, or names no version."""
    with urllib.request.urlopen(_PYPROJECT_URL, timeout=5) as resp:
        raw = resp.read().decode("utf-8")
    latest = tomllib.loads(raw)["project"]["version"]
    if not _is_version(latest):
        raise ValueError(f"main's pyproject.toml names no version: {latest!r}")
    return latest


def _is_version(value) -> bool:
    """A version as pyproject.toml names one: a text that is not empty."""
    return isinstance(value, str) and bool(value.strip())


def _result(latest: str, current: str) -> dict:
    """The answer of a check that read main's version `latest`. It could not
    tell when the running version is unknown: there is nothing to compare."""
    if current == "unknown":
        return _unchecked(current)
    return {"available": _is_newer(latest, current), "latest": latest, "current": current,
            "checked": True}


def _unchecked(current: str) -> dict:
    """The answer of a check that could not tell: nothing is announced."""
    return {"available": False, "latest": current, "current": current, "checked": False}


async def check_for_update(force: bool = False) -> dict:
    """
    Return {"available": bool, "latest": str, "current": str, "checked": bool}.

    `checked` is False when the check could not tell whether main is newer:
    GitHub could not be reached, its answer could not be read, or the running
    version is unknown. `available` is then False and `latest` is `current`.

    Network call only fires when >24 h have passed since the last successful
    check (or when force=True). That result is cached process-wide and
    persisted to app.storage.general so other clients see it instantly. A
    failed check is neither: its answer holds for _RETRY_SECONDS, and the
    next request after that tries GitHub again.
    """
    global _process_cache, _failed_at
    current = _current_version()

    if not force and _process_cache is not None:
        return _process_cache
    if (not force and _failed_at is not None
            and time.monotonic() - _failed_at < _RETRY_SECONDS):
        return _unchecked(current)

    # Consult persistent daily gate before hitting the network. Only a
    # successful check writes it.
    if not force:
        try:
            last_str = app.storage.general.get("update_last_check")
            latest = app.storage.general.get("update_latest_version")
            if last_str and _is_version(latest):
                elapsed = datetime.now() - datetime.fromisoformat(last_str)
                if elapsed < _CHECK_INTERVAL:
                    # Recompute available against the actual current version (guards
                    # against stale cache from a previous bad version read)
                    _process_cache = _result(latest, current)
                    return _process_cache
        except Exception:
            pass

    # Hit the network in a thread so we don't block the event loop
    try:
        loop = asyncio.get_event_loop()
        latest = await loop.run_in_executor(None, _fetch_latest_blocking)
    except Exception as exc:
        logger.debug(f"Update check failed: {exc!r}")
        _failed_at = time.monotonic()
        return _unchecked(current)

    _failed_at = None
    _process_cache = _result(latest, current)
    logger.info(f"Update check: current={current}, latest={latest}, "
                f"available={_process_cache['available']}")
    try:
        app.storage.general["update_last_check"] = datetime.now().isoformat()
        app.storage.general["update_latest_version"] = latest
    except Exception as exc:
        logger.debug(f"Update check not stored: {exc!r}")
    return _process_cache
