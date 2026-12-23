"""NiceGUI's way to the new front end (spec next-ui-build-1, decisions 7 and
21; ticket 09; spec next-ui-build-4 D10; spec next-ui-build-5 D10).

With the switch on (WORKTIMER_NEXT_UI=1) the nav bar has one more button after
each page that has moved: "Time Tracker (new)" after the Time Tracker, which
loads /next/time in the tab, "Reports (new)" after Reports, which loads
/next/reports, and "Settings (new)" after Settings, which loads
/next/settings. NiceGUI keeps its own pages, Log and Documentation among them.
With the switch off it is as in 6.4.3: no such button.
(/time?open=<entity>, which opened a Data Input dialog for the new shell's
flyout, went with the flyout: decision 44 and C10 of build 3.)

The pages run in NiceGUI's simulated browser on a seeded throwaway Postgres
database, as user 1 (tests/_smoke.py).
"""

import asyncio
import re

import pytest

psycopg = pytest.importorskip("psycopg")
from nicegui import ui  # noqa: E402
from nicegui.testing import User  # noqa: E402

from src import api  # noqa: E402
from src.core import app as core_app  # noqa: E402
from src.pages import root  # noqa: E402
from src.ui import elements  # noqa: E402

from _smoke import app_url, isolated_app, page_built, readonly_url  # noqa: E402, F401

pytestmark = [pytest.mark.module_under_test(root), pytest.mark.asyncio(loop_scope="module"),
              pytest.mark.postgres]


@pytest.fixture
def switch_on(monkeypatch):
    monkeypatch.setenv(api.SWITCH, "1")


@pytest.fixture
def switch_off(monkeypatch):
    monkeypatch.delenv(api.SWITCH, raising=False)


async def _open(user: User, path: str):
    """Open `path` (no zone notice: the browser tells no zone), wait for its
    page; the tab's AppCore."""
    user.javascript_rules[re.compile(r".*resolvedOptions\(\)\.timeZone")] = lambda _: None
    await user.open(path)
    await page_built()
    return core_app._app_cores[user.client.id]


async def _until(condition, what: str):
    for _ in range(200):
        if condition():
            return
        await asyncio.sleep(0.05)
    raise AssertionError(f"timed out waiting for {what}")


def _nav_buttons(user: User) -> list:
    """The nav bar's buttons, in order."""
    [header] = [e for e in user.client.elements.values() if isinstance(e, ui.header)]
    return [e for e in header.descendants() if isinstance(e, ui.button)]


def _nav_labels(core) -> list[str]:
    """The nav as 6.4.3 renders it: config_ui.yml's enabled entries."""
    return [row["label"] for row in core.nav_bar.navigation_config.values()
            if row.get("enabled", True)]


# ── The nav bar ─────────────────────────────────────────────────────────────


async def test_without_the_switch_the_nav_is_as_before(user: User, switch_off):
    core = await _open(user, "/time")

    labels = [button.text for button in _nav_buttons(user)]
    assert labels == _nav_labels(core)
    assert elements.NEXT_TIME_LABEL not in labels
    assert elements.NEXT_REPORTS_LABEL not in labels
    assert elements.NEXT_SETTINGS_LABEL not in labels
    assert not [label for label in labels if "(new)" in label]


async def test_the_switch_adds_each_new_page_after_its_nicegui_page(user: User, switch_on):
    core = await _open(user, "/time")

    buttons = _nav_buttons(user)
    expected = _nav_labels(core)
    expected.insert(expected.index("Time Tracker") + 1, "Time Tracker (new)")
    expected.insert(expected.index("Reports") + 1, "Reports (new)")
    expected.insert(expected.index("Settings") + 1, "Settings (new)")
    assert [button.text for button in buttons] == expected
    # NiceGUI keeps the pages that moved, and the two the new app has inside Settings.
    for label in ("Time Tracker", "Reports", "Settings", "Log", "Documentation"):
        assert label in expected
    for label in ("Time Tracker (new)", "Reports (new)", "Settings (new)"):
        [new] = [button for button in buttons if button.text == label]
        assert new.props["icon"] == "fiber_new"  # the icon that marks it new


@pytest.mark.parametrize("label, path", [
    ("Time Tracker (new)", "/next/time"),
    ("Reports (new)", "/next/reports"),
    ("Settings (new)", "/next/settings"),
])
async def test_a_new_page_loads_in_the_tab(user: User, switch_on, label, path):
    """A full page load (the browser's `open`), not a NiceGUI sub page: the
    new front end is another app."""
    await _open(user, "/time")
    opened = []
    user.client.open = lambda target, new_tab=False: opened.append((target, new_tab))

    user.find(kind=ui.button, content=label).click()

    await _until(lambda: opened, "the page load")
    assert opened == [(path, False)]

