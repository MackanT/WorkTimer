"""Tests for the update-checker version comparison (_is_newer), the what's-new
changelog section extraction, and check_for_update's two outcomes: it read
main's version (`checked: True`, cached for a day), or it could not tell
(`checked: False`, tried again after a short wait; spec next-ui-build-5 D14,
ticket 15). GitHub and NiceGUI's storage are faked: nothing leaves the test."""

import io
import time
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest

from src.services import update_checker
from src.services.update_checker import _is_newer, check_for_update, extract_whats_new

_CHANGELOG = """## Changelog
### 5.0.5 (2026-xx-xx)
- new palette feature

### 5.0.4 (2026-09-01)
- board search

### 5.0.3 (2026-08-11)
- reports dashboard
"""


def test_extract_whats_new_returns_only_newer_sections():
    out = extract_whats_new(_CHANGELOG, "5.0.3")
    assert "5.0.5" in out and "new palette feature" in out
    assert "5.0.4" in out and "board search" in out
    assert "reports dashboard" not in out


def test_extract_whats_new_nothing_newer():
    assert extract_whats_new(_CHANGELOG, "5.0.5") == ""
    assert extract_whats_new("", "5.0.3") == ""


@pytest.mark.parametrize(
    "latest, current, expected",
    [
        ("5.0.3", "5.0.2", True),    # a real upgrade
        ("5.0.2", "5.0.3", False),   # local build ahead of main → no downgrade badge
        ("5.0.2", "5.0.2", False),   # identical
        ("5.0.10", "5.0.2", True),   # semver, not string ('5.0.10' < '5.0.2' lexically)
        ("5.1.0", "5.0.9", True),    # minor bump
        ("6.0.0", "5.9.9", True),    # major bump
        ("5.0.2", "unknown", False), # current unreadable → can't compare
        ("", "5.0.2", False),        # no latest
    ],
)
def test_is_newer(latest, current, expected):
    assert _is_newer(latest, current) is expected


# ── check_for_update ────────────────────────────────────────────────────────

UNCHECKED = {"available": False, "latest": "6.5.0", "current": "6.5.0", "checked": False}


@pytest.fixture
def github(monkeypatch) -> SimpleNamespace:
    """main on GitHub, faked at the HTTP fetch: `pyproject` is the text its
    pyproject.toml answers, None = GitHub is unreachable. This install runs
    6.5.0. `fetches` counts the fetches, `storage` is NiceGUI's general
    storage, and the check's caches start empty."""
    main_branch = SimpleNamespace(pyproject='[project]\nversion = "6.6.0"\n', fetches=0,
                                  storage={})

    def urlopen(url, timeout):
        assert url == update_checker._PYPROJECT_URL
        main_branch.fetches += 1
        if main_branch.pyproject is None:
            raise OSError("GitHub is unreachable")
        return io.BytesIO(main_branch.pyproject.encode("utf-8"))

    monkeypatch.setattr(update_checker.urllib.request, "urlopen", urlopen)
    monkeypatch.setattr(update_checker, "_current_version", lambda: "6.5.0")
    monkeypatch.setattr(update_checker, "_process_cache", None)
    monkeypatch.setattr(update_checker, "_failed_at", None)
    monkeypatch.setattr(update_checker, "app",
                        SimpleNamespace(storage=SimpleNamespace(general=main_branch.storage)))
    return main_branch


def _retry_window_passes(monkeypatch):
    """Moves the last failed check back past the wait before the next try."""
    monkeypatch.setattr(update_checker, "_failed_at",
                        time.monotonic() - update_checker._RETRY_SECONDS - 1)


async def test_a_newer_version_on_main_is_announced(github):
    result = await check_for_update()

    assert result == {"available": True, "latest": "6.6.0", "current": "6.5.0",
                      "checked": True}
    assert github.storage["update_latest_version"] == "6.6.0"


async def test_nothing_newer_is_a_check_that_could_tell(github):
    github.pyproject = '[project]\nversion = "6.5.0"\n'

    result = await check_for_update()

    assert result == {"available": False, "latest": "6.5.0", "current": "6.5.0",
                      "checked": True}


async def test_a_successful_check_holds_for_a_day(github):
    await check_for_update()
    github.pyproject = '[project]\nversion = "6.7.0"\n'

    assert (await check_for_update())["latest"] == "6.6.0"
    assert github.fetches == 1


async def test_the_stored_check_of_today_answers_a_new_process(github):
    github.storage["update_last_check"] = (datetime.now() - timedelta(hours=2)).isoformat()
    github.storage["update_latest_version"] = "6.6.0"

    result = await check_for_update()

    assert result == {"available": True, "latest": "6.6.0", "current": "6.5.0",
                      "checked": True}
    assert github.fetches == 0


async def test_github_unreachable_is_a_check_that_could_not_tell(github):
    github.pyproject = None

    result = await check_for_update()

    assert result == UNCHECKED
    assert "update_last_check" not in github.storage  # not "checked today"
    assert update_checker._process_cache is None


@pytest.mark.parametrize(
    "answer",
    [
        "<html><body>Sign in to GitHub</body></html>",  # not TOML
        '[tool.other]\nname = "x"\n',                   # no [project]
        "[project]\nname = 'worktimer'\n",              # no version
        '[project]\nversion = ""\n',                    # an empty one
        "[project]\nversion = 7\n",                     # not a text
    ],
    ids=["html", "no-project", "no-version", "empty", "number"],
)
async def test_an_unreadable_answer_is_a_check_that_could_not_tell(github, answer):
    github.pyproject = answer

    assert await check_for_update() == UNCHECKED
    assert "update_latest_version" not in github.storage


async def test_a_failed_check_is_tried_again_after_a_while_not_the_next_day(github,
                                                                            monkeypatch):
    github.pyproject = None
    assert await check_for_update() == UNCHECKED
    github.pyproject = '[project]\nversion = "6.6.0"\n'  # GitHub is back

    # Within the wait the failure is answered again, without a fetch.
    assert await check_for_update() == UNCHECKED
    assert github.fetches == 1

    _retry_window_passes(monkeypatch)
    result = await check_for_update()

    assert result == {"available": True, "latest": "6.6.0", "current": "6.5.0",
                      "checked": True}
    assert github.fetches == 2
    assert update_checker._failed_at is None


async def test_a_forced_check_does_not_wait_out_a_failure(github):
    github.pyproject = None
    await check_for_update()
    github.pyproject = '[project]\nversion = "6.6.0"\n'

    assert (await check_for_update(force=True))["available"] is True
    assert github.fetches == 2


async def test_an_unknown_running_version_is_a_check_that_could_not_tell(github, monkeypatch):
    monkeypatch.setattr(update_checker, "_current_version", lambda: "unknown")

    result = await check_for_update()

    assert result == {"available": False, "latest": "unknown", "current": "unknown",
                      "checked": False}


async def test_a_storage_that_cannot_be_written_still_answers_the_check(github, monkeypatch):
    class _ReadOnly(dict):
        def __setitem__(self, key, value):
            raise RuntimeError("storage is not ready")

    monkeypatch.setattr(update_checker, "app",
                        SimpleNamespace(storage=SimpleNamespace(general=_ReadOnly())))

    assert (await check_for_update())["checked"] is True
