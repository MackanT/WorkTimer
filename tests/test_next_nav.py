"""NiceGUI's way to the new front end (spec next-ui-build-1, decisions 7 and
21; ticket 09; spec next-ui-build-4 D10; spec next-ui-build-5 D10; spec
next-ui-build-7 D9).

With the switch on (WORKTIMER_NEXT_UI=1) the nav bar has one more button after
each page that has moved: "Time Tracker (new)" after the Time Tracker, which
loads /next/time in the tab, "Board (new)" after the Board, which loads
/next/board, "Reports (new)" after Reports, which loads /next/reports, and
"Settings (new)" after Settings, which loads /next/settings. NiceGUI keeps its
own pages, Log and Documentation among them. NiceGUI shows its Board only once
a customer has a tracker connection (src/core/app.py), and "Board (new)"
follows it: the tests that need it have one (`tracker_configured`).
With the switch off it is as in 6.4.3: no such button.
(/time?open=<entity>, which opened a Data Input dialog for the new shell's
flyout, went with the flyout: decision 44 and C10 of build 3.)

The pages run in NiceGUI's simulated browser on a seeded throwaway Postgres
database, as user 1 (tests/_smoke.py).
"""

import asyncio
import re

import pandas as pd
import pytest

psycopg = pytest.importorskip("psycopg")
from nicegui import ui  # noqa: E402
from nicegui.testing import User  # noqa: E402

from src import api  # noqa: E402
from src.core import app as core_app  # noqa: E402
from src.pages import root  # noqa: E402
from src.pg_database import PgDatabase  # noqa: E402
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


@pytest.fixture
def tracker_configured(monkeypatch):
    """A customer with a tracker connection, as get_tracker_connections reads
    it: NiceGUI's nav shows the Board only then (src/core/app.py). The seed
    has none, and the tests run offline, so nothing connects to it."""
    connection = pd.DataFrame([{
        "customer_name": "Acme", "pat_token": "a-token", "org_url": "https://dev.azure.com/acme",
        "tracker_project": "PLAT", "extra_tracker_projects": None, "integration_type": "devops",
    }])
    monkeypatch.setattr(PgDatabase, "get_tracker_connections", lambda self: connection.copy())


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


async def test_without_the_switch_the_nav_is_as_before(user: User, switch_off,
                                                       tracker_configured):
    core = await _open(user, "/time")

    labels = [button.text for button in _nav_buttons(user)]
    assert labels == _nav_labels(core)
    assert "Board" in labels
    assert elements.NEXT_TIME_LABEL not in labels
    assert elements.NEXT_BOARD_LABEL not in labels
    assert elements.NEXT_REPORTS_LABEL not in labels
    assert elements.NEXT_SETTINGS_LABEL not in labels
    assert not [label for label in labels if "(new)" in label]


async def test_the_switch_adds_each_new_page_after_its_nicegui_page(user: User, switch_on,
                                                                    tracker_configured):
    core = await _open(user, "/time")

    buttons = _nav_buttons(user)
    expected = _nav_labels(core)
    expected.insert(expected.index("Time Tracker") + 1, "Time Tracker (new)")
    expected.insert(expected.index("Board") + 1, "Board (new)")
    expected.insert(expected.index("Reports") + 1, "Reports (new)")
    expected.insert(expected.index("Settings") + 1, "Settings (new)")
    assert [button.text for button in buttons] == expected
    # NiceGUI keeps the pages that moved, and the two the new app has inside Settings.
    for label in ("Time Tracker", "Board", "Reports", "Settings", "Log", "Documentation"):
        assert label in expected
    for label in ("Time Tracker (new)", "Board (new)", "Reports (new)", "Settings (new)"):
        [new] = [button for button in buttons if button.text == label]
        assert new.props["icon"] == "fiber_new"  # the icon that marks it new


async def test_board_new_follows_niceguis_board(user: User, switch_on):
    """Without a tracker NiceGUI's nav has no Board (src/core/app.py), and so
    no "Board (new)" after it; the other new pages stay."""
    core = await _open(user, "/time")

    labels = [button.text for button in _nav_buttons(user)]
    assert "Board" not in _nav_labels(core)
    assert "Board" not in labels
    assert elements.NEXT_BOARD_LABEL not in labels
    assert [label for label in labels if "(new)" in label] == [
        "Time Tracker (new)", "Reports (new)", "Settings (new)"]


@pytest.mark.parametrize("label, path", [
    ("Time Tracker (new)", "/next/time"),
    ("Board (new)", "/next/board"),
    ("Reports (new)", "/next/reports"),
    ("Settings (new)", "/next/settings"),
])
async def test_a_new_page_loads_in_the_tab(user: User, switch_on, tracker_configured, label,
                                           path):
    """A full page load (the browser's `open`), not a NiceGUI sub page: the
    new front end is another app."""
    await _open(user, "/time")
    opened = []
    user.client.open = lambda target, new_tab=False: opened.append((target, new_tab))

    user.find(kind=ui.button, content=label).click()

    await _until(lambda: opened, "the page load")
    assert opened == [(path, False)]

