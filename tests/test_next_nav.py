"""NiceGUI's ways to the new front end (spec next-ui-build-1, decisions 7, 21
and B11; ticket 09).

With the switch on (WORKTIMER_NEXT_UI=1) the nav bar has one more button after
the Time Tracker, "Time Tracker (new)", which loads /next/time in the tab; and
/time?open=<entity> — the new shell's Data Input links — opens that entity's
dialog once on load, through the nav's own Data Input menu. With the switch
off both are as in 6.4.3: no button, and ?open= does nothing.

The pages run in NiceGUI's simulated browser on a seeded throwaway Postgres
database, as user 1 (tests/_smoke.py).
"""

import asyncio
import re

import pytest

psycopg = pytest.importorskip("psycopg")
from nicegui import background_tasks, ui  # noqa: E402
from nicegui.testing import User  # noqa: E402

from src import api  # noqa: E402
from src.core import app as core_app  # noqa: E402
from src.pages import root  # noqa: E402
from src.ui import elements  # noqa: E402

from _smoke import app_url, isolated_app, page_built, readonly_url  # noqa: E402, F401

pytestmark = [pytest.mark.module_under_test(root), pytest.mark.asyncio(loop_scope="module"),
              pytest.mark.postgres]

# config_ui.yml's add_data_page keys, which the new shell's links name, and
# the titles of their dialogs.
ENTITIES = {"customer": "Customers", "project": "Projects", "bonus": "Bonus",
            "tracker": "Trackers"}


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


async def _settled(user: User):
    """Wait until the tab's connect handlers are done: NiceGUI runs each as a
    background task named "… with client <id> <handler>"."""
    def pending():
        return [t for t in background_tasks.running_tasks
                if f"with client {user.client.id}" in t.get_name() and not t.done()]

    await _until(lambda: not pending(), "the tab's connect handlers")


def _nav_buttons(user: User) -> list:
    """The nav bar's buttons, in order."""
    [header] = [e for e in user.client.elements.values() if isinstance(e, ui.header)]
    return [e for e in header.descendants() if isinstance(e, ui.button)]


def _nav_labels(core) -> list[str]:
    """The nav as 6.4.3 renders it: config_ui.yml's enabled entries."""
    return [row["label"] for row in core.nav_bar.navigation_config.values()
            if row.get("enabled", True)]


def _open_dialogs(user: User, title: str | None = None) -> list:
    """The open dialogs (titled `title`)."""
    return [e for e in user.client.elements.values()
            if isinstance(e, ui.dialog) and e.value
            and (title is None or any(isinstance(d, ui.label) and d.text == title
                                      for d in e.descendants()))]


# ── The nav bar ─────────────────────────────────────────────────────────────


async def test_without_the_switch_the_nav_is_as_before(user: User, switch_off):
    core = await _open(user, "/time")

    labels = [button.text for button in _nav_buttons(user)]
    assert labels == _nav_labels(core)
    assert elements.NEXT_TIME_LABEL not in labels


async def test_the_switch_adds_the_new_time_tracker_after_the_time_tracker(user: User, switch_on):
    core = await _open(user, "/time")

    buttons = _nav_buttons(user)
    expected = _nav_labels(core)
    expected.insert(expected.index("Time Tracker") + 1, "Time Tracker (new)")
    assert [button.text for button in buttons] == expected
    [new] = [button for button in buttons if button.text == "Time Tracker (new)"]
    assert new.props["icon"] == "fiber_new"  # the icon that marks it new


async def test_the_new_time_tracker_loads_next_time(user: User, switch_on):
    """A full page load (the browser's `open`), not a NiceGUI sub page: the
    new front end is another app."""
    await _open(user, "/time")
    opened = []
    user.client.open = lambda target, new_tab=False: opened.append((target, new_tab))

    user.find(kind=ui.button, content="Time Tracker (new)").click()

    await _until(lambda: opened, "the page load")
    assert opened == [("/next/time", False)]


# ── /time?open=<entity> ─────────────────────────────────────────────────────


@pytest.mark.parametrize("entity, title", ENTITIES.items())
async def test_open_opens_that_data_input_dialog_through_the_menu(user: User, switch_on,
                                                                  entity, title):
    core = await _open(user, f"/time?open={entity}")

    await _until(lambda: _open_dialogs(user, title), f"the {title} dialog")
    await _settled(user)
    [dialog] = _open_dialogs(user)

    # The menu's own entry opens its dialog in the same host.
    [open_from_menu] = [handler for label, _, handler
                        in core.nav_bar.menu_providers[root.DATA_INPUT_PATH] if label == title]
    with user.client:
        await open_from_menu()
    [first, second] = _open_dialogs(user, title)
    assert first is dialog
    assert second.parent_slot.parent is dialog.parent_slot.parent


async def test_open_opens_the_dialog_once_per_load(user: User, switch_on):
    await _open(user, "/time?open=customer")
    await _until(lambda: _open_dialogs(user, "Customers"), "the Customers dialog")
    await _settled(user)

    # The browser reconnects (a network blip): its connect handlers run again.
    for handler in user.client.connect_handlers:
        user.client.safe_invoke(handler)
    await _settled(user)

    assert len(_open_dialogs(user)) == 1


async def test_an_unknown_name_opens_nothing(user: User, switch_on):
    await _open(user, "/time?open=nowhere")
    await _settled(user)

    assert _open_dialogs(user) == []


async def test_without_the_switch_open_does_nothing(user: User, switch_off):
    await _open(user, "/time?open=customer")
    await _settled(user)

    assert _open_dialogs(user) == []
