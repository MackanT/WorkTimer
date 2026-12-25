"""NiceGUI's own Board and Hierarchy fixes (spec next-ui-build-7 D7; decision
56's Q8, Q22; ticket 08):

- switching to the Hierarchy keeps the tab's tracker project, its focus and
  its open task lists;
- while the trackers connect, the Board says "Connecting to your trackers…";
- the tab group is labelled "Board";
- a customer that is not connected keeps its task level's columns (its
  states) without a process to ask.

On the seeded Postgres app of the page smoke tests (tests/_smoke.py), with a
tracker engine over cached items; nothing reaches a tracker.
"""

import asyncio
import logging

import pandas as pd
import pytest

psycopg = pytest.importorskip("psycopg")
from nicegui import app, events, ui  # noqa: E402
from nicegui.testing import User  # noqa: E402
from nicegui.testing.user_interaction import UserInteraction  # noqa: E402

from src import board_data  # noqa: E402
from src.core import app as core_app  # noqa: E402
from src.pages import root  # noqa: E402
from src.trackers.base import WORK_ITEM_COLUMNS  # noqa: E402
from src.user_paths import pref_key  # noqa: E402

from _smoke import (app_url, isolated_app, page_built, projects_engine,  # noqa: E402, F401
                    readonly_url)

pytestmark = [pytest.mark.module_under_test(root), pytest.mark.asyncio(loop_scope="module"),
              pytest.mark.postgres]

CONNECTING = "Connecting to your trackers…"
NO_BOARD = "No customers with tracker data available."


async def _until(check, tries: int = 60):
    for _ in range(tries):
        if check():
            return True
        await asyncio.sleep(0.05)
    return check()


def _of(user: User, kind, check=lambda e: True) -> list:
    return [e for e in user.client.elements.values() if isinstance(e, kind) and check(e)]


def _click(user: User, text: str) -> None:
    """Click the button `text` (a chip)."""
    with user.client:
        [button] = _of(user, ui.button, lambda e: e.text == text)
    UserInteraction(user, {button}, None).click()


def _graph(user: User) -> str:
    """The Hierarchy's Mermaid code, "" while there is none."""
    with user.client:
        graphs = _of(user, ui.mermaid)
    return graphs[0].content if len(graphs) == 1 else ""


def _click_node(user: User, node: str) -> None:
    """A click on the graph's node `node` (n<id>, t<id>, a<id>), as its
    script emits it."""
    with user.client:
        layout = user.client.layout
        for listener in list(layout._event_listeners.values()):
            if listener.type == "hier_node_click":
                events.handle_event(listener.handler, events.GenericEventArguments(
                    sender=layout, client=user.client, args=node))


def _focus(user: User) -> ui.select:
    with user.client:
        [select] = _of(user, ui.select, lambda e: e.props.get("label") == "Focus")
    return select


async def _engine(user: User, projects: dict, items):
    """The user's tracker engine over cached `items` (customer, project, id,
    type, title, parent id) — the customers' tracker projects `projects`
    {customer: [main, …]}, on Agile."""
    await user.open("/time")
    await page_built()
    core = core_app._app_cores[user.client.id]
    core.tracker_engine = engine = projects_engine(
        core, projects, [(c, i, p, t) for c, p, i, _, t, _ in items])
    engine.df["type"] = [wtype for _, _, _, wtype, _, _ in items]
    engine.df["parent_id"] = [parent for *_, parent in items]
    return core, engine


async def test_the_hierarchy_keeps_the_tabs_project_focus_and_open_task_lists(user: User):
    """Acme · Mobile's Hierarchy shows the Mobile project only; Board and back
    keeps its focus and its open task list."""
    from src.pages.board import board_page

    core, _ = await _engine(user, {"Acme": ["Platform", "Mobile"]}, [
        ("Acme", "Platform", 1, "Epic", "Platform epic", None),
        ("Acme", "Platform", 2, "User Story", "Platform story", 1),
        ("Acme", "Mobile", 11, "Epic", "Mobile epic", None),
        ("Acme", "Mobile", 12, "User Story", "Mobile story", 11),
        ("Acme", "Mobile", 13, "Task", "Mobile task", 12),
        ("Acme", "Mobile", 21, "Epic", "Other mobile epic", None),
    ])
    with user.client:
        app.storage.user[pref_key(core.user_key, "devops_view")] = "board"
        await board_page()
        [tabs] = _of(user, ui.tabs, lambda e: e.value == "Acme · Platform")
        tabs.value = "Acme · Mobile"
    await user.should_see("Mobile story")

    _click(user, "Hierarchy")
    assert await _until(lambda: "n11(" in _graph(user)), _graph(user)
    code = _graph(user)
    assert "n12(" in code and "n21(" in code
    assert "n1(" not in code and "n2(" not in code  # Platform's: another tab's
    assert 't12("1 task ▸")' in code

    focus = _focus(user)
    with user.client:
        focus.value = "11"
    assert await _until(lambda: "n21(" not in _graph(user)), _graph(user)
    _click_node(user, "t12")
    assert await _until(lambda: 't12("1 task ▾")' in _graph(user)), _graph(user)
    assert "n13(" in _graph(user)

    _click(user, "Board")
    await user.should_see("Mobile story")
    _click(user, "Hierarchy")
    assert await _until(lambda: "n11(" in _graph(user)), _graph(user)
    code = _graph(user)
    assert _focus(user).value == "11"
    assert 't12("1 task ▾")' in code and "n13(" in code
    assert "n21(" not in code and "n1(" not in code

    _click(user, "Board")  # as the next test opens the Board
    await user.should_see("Mobile story")


async def test_the_tab_group_is_labelled_board(user: User):
    """The group holding the tabs (several) or the one board's name says
    "Board", not "Customer"."""
    from src.pages.board import board_page

    def group_labels() -> list:
        with user.client:
            return [e.text for e in _of(user, ui.label, lambda e: "uppercase" in e.classes)]

    core, engine = await _engine(user, {"Acme": ["Platform", "Mobile"], "Beta": ["Ops"]}, [
        ("Acme", "Platform", 1, "User Story", "Platform story", None),
        ("Beta", "Ops", 3, "User Story", "Beta story", None),
    ])
    with user.client:
        with ui.column() as first:
            await board_page()
        assert _of(user, ui.tabs)
    assert "Board" in group_labels() and "Customer" not in group_labels()

    core.tracker_engine = projects_engine(core, {"Beta": ["Ops"]},
                                          [("Beta", 3, "Ops", "Beta story")])
    with user.client:
        first.delete()
        await board_page()
        assert not _of(user, ui.tabs)  # one board: its name
    await user.should_see("Beta story")
    assert "Board" in group_labels() and "Customer" not in group_labels()


async def test_a_disconnected_customers_task_level_shows_its_states(user: User):
    """A customer that is not connected keeps its cached task level (Task),
    with no process to ask: its columns are the default states by their
    guessed categories, Removed left out and Closed the Done zone — not an
    AttributeError on the process."""
    from src.pages.board import board_page

    title = "Mobile task"
    _, engine = await _engine(user, {"Acme": ["Platform"]}, [
        ("Acme", "Platform", 1, "Epic", "Platform epic", None),
        ("Acme", "Platform", 2, "User Story", "Platform story", 1),
        ("Acme", "Platform", 3, "Task", title, 2),
        ("Acme", "Platform", 4, "Task", "Closed task", 2),
    ])
    engine.df["state"] = ["New", "New", "Active", "Closed"]
    engine.df["board_column"] = ["New", "New", "", ""]
    engine.manager = None  # not connected
    engine._has_process = {"Acme": True}  # its tracker (Azure DevOps) has one
    assert not engine.connected("Acme") and engine.process("Acme") is None
    assert engine.task_types("Acme") == ("Task",)

    items = board_data.tab_items(engine, "Acme", "Task")
    assert {c.name: [card.title for card in c.cards] for c in items.columns} == {
        "New": [], "Active": [title], "Resolved": []}
    assert (items.done.column, items.done.count) == ("Closed", 1)

    with user.client:
        await board_page()
    _click(user, "Task")
    await user.should_see(title)
    with user.client:
        headers = [d.text for col in _of(user, ui.card, lambda e: "board-col" in e.classes)
                   for d in col.descendants() if isinstance(d, ui.label)
                   and "text-base" in d.classes]
    assert headers == ["New", "Active", "Resolved"]


async def test_while_the_trackers_connect_the_board_says_so(user: User, monkeypatch):
    """No tracker: no customers with tracker data. A customer with a tracker
    and no engine ready yet: a spinner and "Connecting to your trackers…".
    Once the engine is up with no board, the empty state again. Last: it
    links a seeded customer to a tracker."""
    from src.globals import TrackerEngine
    from src.pages.board import board_page
    from src.tracker_manager import TrackerManager

    await user.open("/time")
    await page_built()
    core = core_app._app_cores[user.client.id]
    assert core.tracker_engine is None and core_app.get_tracker_engine(core.user_key) is None

    with user.client:
        with ui.column() as first:
            await board_page()
    await user.should_see(NO_BOARD)
    await user.should_not_see(CONNECTING)

    await core.query_engine.function_db("insert_tracker", "Ops DevOps", "devops",
                                        org_url="ops", pat_token="pat")
    await core.query_engine.function_db("update_customer", "Beta", "Beta",
                                        tracker_name="Ops DevOps")
    with user.client:
        first.delete()
        await board_page()
        assert _of(user, ui.spinner)
    await user.should_see(CONNECTING)
    await user.should_not_see(NO_BOARD)

    log = logging.getLogger("board_fixes.engine")
    engine = TrackerEngine(core.query_engine, log)
    engine.manager = TrackerManager.__new__(TrackerManager)
    engine.manager.clients, engine.manager.log = {}, log
    engine.df = pd.DataFrame(columns=WORK_ITEM_COLUMNS)  # nothing cached: no board
    monkeypatch.setitem(core_app._tracker_engines, core.user_key, engine)
    with user.client:
        core.event_bus.emit("devops_refreshed")  # as the engine's start does
    await user.should_see(NO_BOARD)
    await user.should_not_see(CONNECTING)
