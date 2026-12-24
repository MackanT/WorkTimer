"""NiceGUI's About card (Settings → Data; spec next-ui-build-6 D6, decision 55
Q1): the owner's update status says what the update check found. A check that
could not tell (`checked: False`, since next-ui-build-5 ticket 15: GitHub
unreachable, its answer unreadable) is "Update check unavailable", never "Up
to date"; one that read main's version says "Up to date" or "v… available —
update with git pull".

The app runs as user 1 (single-user mode, the owner) on tests/_smoke.py's
seeded Postgres database, with the update check faked, so nothing reaches
GitHub and the real checker's process-wide cache is never filled.
"""

import re

import pytest

psycopg = pytest.importorskip("psycopg")
from nicegui.testing import User  # noqa: E402

from _smoke import app_url, isolated_app, page_built, readonly_url  # noqa: E402, F401
from src.core import app as core_app  # noqa: E402
from src.pages import root  # noqa: E402
from src.pg_connection import LOCAL_USER  # noqa: E402
from src.services import update_checker  # noqa: E402

pytestmark = [pytest.mark.module_under_test(root), pytest.mark.asyncio(loop_scope="module"),
              pytest.mark.postgres]

UNAVAILABLE = "Update check unavailable"
UP_TO_DATE = "Up to date"
NEWER = "v99.0.0 available — update with git pull"


def _check_finds(monkeypatch, *, checked: bool, latest: str | None = None) -> list:
    """Fake the update check, in the shape check_for_update answers: `checked`
    False is one that could not tell; `latest` a newer version on main (None:
    nothing newer). Returns the list of the checks made."""
    calls = []

    async def check_for_update(force: bool = False) -> dict:
        calls.append(force)
        current = update_checker._current_version()
        return {"available": latest is not None, "latest": latest or current,
                "current": current, "checked": checked}

    monkeypatch.setattr(update_checker, "check_for_update", check_for_update)
    return calls


async def _open_about(user: User):
    user.javascript_rules[re.compile(r".*resolvedOptions\(\)\.timeZone")] = lambda _: None
    await user.open("/settings?tab=data")
    await page_built()
    assert core_app._app_cores[user.client.id].user_key == LOCAL_USER
    await user.should_see(f"WorkTimer v{update_checker._current_version()}")


async def test_a_check_that_could_not_tell_says_unavailable(user: User, monkeypatch):
    calls = _check_finds(monkeypatch, checked=False)

    await _open_about(user)

    await user.should_see(UNAVAILABLE)
    await user.should_not_see(UP_TO_DATE)
    await user.should_not_see("available —")
    assert calls  # the card asked


async def test_a_check_that_found_nothing_newer_says_up_to_date(user: User, monkeypatch):
    calls = _check_finds(monkeypatch, checked=True)

    await _open_about(user)

    await user.should_see(UP_TO_DATE)
    await user.should_not_see(UNAVAILABLE)
    await user.should_not_see("available —")
    assert calls


async def test_a_newer_version_says_so_with_how_to_update(user: User, monkeypatch):
    calls = _check_finds(monkeypatch, checked=True, latest="99.0.0")

    await _open_about(user)

    await user.should_see(NEWER)
    await user.should_not_see(UP_TO_DATE)
    await user.should_not_see(UNAVAILABLE)
    assert calls


async def test_a_check_that_failed_outright_says_unavailable(user: User, monkeypatch):
    async def check_for_update(force: bool = False) -> dict:
        raise OSError("GitHub is unreachable")

    monkeypatch.setattr(update_checker, "check_for_update", check_for_update)

    await _open_about(user)

    await user.should_see(UNAVAILABLE)
    await user.should_not_see(UP_TO_DATE)
