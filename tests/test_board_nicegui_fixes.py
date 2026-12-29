"""NiceGUI's own Board and Hierarchy fixes (spec next-ui-build-7 D7; decision
56's Q8, Q22; ticket 08):

- switching to the Hierarchy keeps the tab's tracker project, its focus and
  its open task lists;
- while the trackers connect, the Board says "Connecting to your trackers…";
  within the pause after a start that did not connect it says it could not
  connect (ticket 25, D17's Q31), and once the pause is over Connecting again,
  unless the tab's own start found every tracker refused (NO_CUSTOMERS, as
  an expired token is: Q35), after which it does not retry by itself;
- the tab group is labelled "Board";
- a customer that is not connected keeps its task level's columns (its
  states) without a process to ask;
- a move the tracker accepted always says so, also when WorkTimer's copy was
  not written (ticket 29);
- the Unassigned column takes no drops, and its cards still move out (ticket
  29, after 27);
- the update dialog's header draws no priority dot for an item without a
  priority, NaN included (ticket 29, D2).

On the seeded Postgres app of the page smoke tests (tests/_smoke.py), with a
tracker engine over cached items; nothing reaches a tracker.
"""

import asyncio
import logging

import pandas as pd
import pytest

psycopg = pytest.importorskip("psycopg")
from nicegui import app, background_tasks, events, ui  # noqa: E402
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
COULD_NOT_CONNECT = ("Could not connect to your trackers. "
                     "Check their tokens under Settings › Trackers.")


class _NoConnect:
    """A tracker engine whose start does not connect: connecting fails."""

    syncing = False

    async def setup_manager(self):
        raise ConnectionError("The tracker does not answer")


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
    """No tracker: no customers with tracker data, also within the pause
    after a start that did not connect. A customer with a tracker and no
    engine ready yet: a spinner and "Connecting to your trackers…". Within
    the pause after the user's last start ended NOT_CONNECTED: that it could
    not connect, with no button; once the pause is over, Connecting again.
    A rejected token, this tab's own start ending NO_CUSTOMERS: could not
    connect, within the pause and after it. Once the engine is up with no
    board, the empty state again. Last: it links a seeded customer to a
    tracker."""
    from src.globals import TrackerEngine
    from src.pages import board
    from src.pages.board import board_page
    from src.tracker_manager import TrackerManager
    from src import pat_crypto
    from src.trackers.azure import AzureDevOpsProvider

    assert board.COULD_NOT_CONNECT == COULD_NOT_CONNECT
    monkeypatch.setattr(core_app, "_tracker_not_connected", {})  # no pause of another test's
    await user.open("/time")
    await page_built()
    core = core_app._app_cores[user.client.id]
    assert core.tracker_engine is None and core_app.get_tracker_engine(core.user_key) is None
    log = logging.getLogger("board_fixes.engine")

    def pause_over():
        ended, outcome = core_app._tracker_not_connected[core.user_key]
        core_app._tracker_not_connected[core.user_key] = (
            ended - core_app.TRACKER_RETRY_PAUSE - 1, outcome)

    def notice_alone(shown) -> bool:
        """The notice saying it could not connect: in its own column, with
        no button and no spinner beside it."""
        [label] = [d for d in shown.descendants()
                   if isinstance(d, ui.label) and d.text == COULD_NOT_CONNECT]
        notice = label.parent_slot.parent
        return not [d for d in notice.descendants() if isinstance(d, (ui.button, ui.spinner))]

    with user.client:
        with ui.column() as first:
            await board_page()
    await user.should_see(NO_BOARD)
    await user.should_not_see(CONNECTING)

    # No tracker to connect: no board, within a pause too.
    assert await core_app.start_tracker_engine(
        core.user_key, _NoConnect(), log) == core_app.NOT_CONNECTED
    assert core_app.tracker_paused(core.user_key) > 0
    with user.client:
        first.delete()
        with ui.column() as no_tracker:
            await board_page()
    await user.should_see(NO_BOARD)
    await user.should_not_see(COULD_NOT_CONNECT)
    pause_over()

    await core.query_engine.function_db("insert_tracker", "Ops DevOps", "devops",
                                        org_url="ops", pat_token="pat")
    await core.query_engine.function_db("update_customer", "Beta", "Beta",
                                        tracker_name="Ops DevOps")
    with user.client:
        no_tracker.delete()
        with ui.column() as connecting:
            await board_page()
        assert _of(user, ui.spinner)
    await user.should_see(CONNECTING)
    await user.should_not_see(NO_BOARD)
    await user.should_not_see(COULD_NOT_CONNECT)

    # The user's last start did not connect: within the pause after it the
    # board says so, without a button (nothing to try: the pause holds every
    # start back) and without a spinner.
    assert await core_app.start_tracker_engine(
        core.user_key, _NoConnect(), log) == core_app.NOT_CONNECTED
    assert core_app.tracker_paused(core.user_key) > 0
    with user.client:
        connecting.delete()
        with ui.column() as paused:
            await board_page()
        assert notice_alone(paused)
    await user.should_see(COULD_NOT_CONNECT)
    await user.should_not_see(CONNECTING)
    await user.should_not_see(NO_BOARD)

    # The pause is over: the next start connects again, so Connecting… again.
    pause_over()
    assert not core_app.tracker_paused(core.user_key, core_app.API_PAUSE)
    with user.client:
        paused.delete()
        with ui.column() as again:
            await board_page()
        assert _of(user, ui.spinner)
    await user.should_see(CONNECTING)
    await user.should_not_see(COULD_NOT_CONNECT)

    # A rejected token (every tracker refuses it at once, as an expired one
    # is): TrackerManager catches the refusal, so this tab's own start ends
    # NO_CUSTOMERS. That tab does not retry by itself, so its board says it
    # could not connect within the pause and after it, never Connecting….
    refusals = []

    def refused(self):
        refusals.append(self)
        raise ConnectionError("401 Unauthorized: the token has expired")

    async def online() -> bool:
        return True

    monkeypatch.setattr(AzureDevOpsProvider, "connect", refused)
    # The token reads: the module's shared data layer keeps its key in the
    # first test's data folder, not this test's.
    monkeypatch.setattr(pat_crypto, "decrypt_pat", lambda value, db_file, log: "pat")
    monkeypatch.setattr(core, "_check_internet", online)
    monkeypatch.setattr(core, "_tracker_last_attempt", 0)  # this tab's 60 s cooldown aside
    assert not core.tracker_start_found_no_customers
    await core.initialize_trackers()

    assert len(refusals) == 1 and core.tracker_start_found_no_customers
    assert core_app._tracker_not_connected[core.user_key][1] == core_app.NO_CUSTOMERS
    assert core_app.get_tracker_engine(core.user_key) is None
    with user.client:
        again.delete()
        with ui.column() as rejected:
            await board_page()
        assert notice_alone(rejected)
    await user.should_see(COULD_NOT_CONNECT)
    await user.should_not_see(CONNECTING)

    pause_over()
    assert not core_app.tracker_paused(core.user_key, core_app.API_PAUSE)
    with user.client:
        rejected.delete()
        await board_page()
    await user.should_see(COULD_NOT_CONNECT)
    await user.should_not_see(CONNECTING)
    assert len(refusals) == 1  # nothing tried again

    engine = TrackerEngine(core.query_engine, log)
    engine.manager = TrackerManager.__new__(TrackerManager)
    engine.manager.clients, engine.manager.log = {}, log
    engine.df = pd.DataFrame(columns=WORK_ITEM_COLUMNS)  # nothing cached: no board
    monkeypatch.setitem(core_app._tracker_engines, core.user_key, engine)
    with user.client:
        core.event_bus.emit("devops_refreshed")  # as the engine's start does
    await user.should_see(NO_BOARD)
    await user.should_not_see(CONNECTING)


# ── ticket 29: the move notice, the Unassigned column and the priority dot ──

UNASSIGNED = board_data.UNASSIGNED_COLUMN
COPY_FOLLOWS = "(WorkTimer's copy follows at the next sync)"


def _column(user: User, name: str) -> ui.card:
    """The board's column headed `name`."""
    return next(col for col in _of(user, ui.card, lambda e: "board-col" in e.classes)
                if any(isinstance(d, ui.label) and "text-base" in d.classes and d.text == name
                       for d in col.descendants()))


def _card(user: User, title: str) -> ui.card:
    """The card of the item `title`."""
    return next(card for card in _of(user, ui.card, lambda e: "board-card" in e.classes)
                if any(isinstance(d, ui.label) and d.text == title for d in card.descendants()))


def _columns(user: User) -> dict:
    """{column: [card titles]}, in the board's order."""
    with user.client:
        board = {}
        for col in _of(user, ui.card, lambda e: "board-col" in e.classes):
            heads = [d.text for d in col.descendants()
                     if isinstance(d, ui.label) and "text-base" in d.classes]
            if heads:
                board[heads[0]] = [d.text for card in col.descendants()
                                   if isinstance(card, ui.card) and "board-card" in card.classes
                                   for d in card.descendants()
                                   if isinstance(d, ui.label) and "text-sm" in d.classes]
        return board


async def _drop(user: User, title: str, column: str) -> None:
    """Drag the card `title` onto the column `column`, as the browser's
    dragstart and drop do, and wait for the drop's handler (an async event
    handler, so a background task named after it) to finish, as the browser's
    next drag starts after this one's drop."""
    with user.client:
        card, target = _card(user, title), _column(user, column)
    UserInteraction(user, {card}, None).trigger("dragstart")
    UserInteraction(user, {target}, None).trigger("drop")
    for _ in range(100):
        pending = [t for t in background_tasks.running_tasks
                   if "_make_drop_handler" in t.get_name() and not t.done()]
        if not pending:
            return
        await asyncio.wait(pending, timeout=0.1)
    raise AssertionError(f"the drop of {title!r} on {column!r} still runs after 10 s")


def _accept_moves(engine) -> list:
    """The tracker accepts every column move, recorded as (customer, id,
    column), and tells no state."""
    moves = []

    def move_to_column(customer, work_item_id, column_name):
        moves.append((customer, work_item_id, column_name))
        return True, f"Moved to {column_name}", None

    engine.manager.move_to_column = move_to_column
    return moves


def _move_notices(user: User) -> list:
    """The board's notices about moves: an accepted one's ("#id: …") and a
    refused one's ("Couldn't move …")."""
    return [m for m in user.notify.messages if m.startswith(("#", "Couldn't"))]


def _drop_listeners(element) -> set:
    return {listener.type for listener in element._event_listeners.values()} & {
        "dragover.prevent", "dragenter", "dragleave", "drop"}


async def test_a_move_the_tracker_accepted_always_says_so(user: User, monkeypatch):
    """An accepted move notifies "#id: from → to"; when WorkTimer's copy
    could not be written it still does, saying the copy follows at the next
    sync — the redrawn card stays where the copy has it until then, which
    without the notice looked like a failure. A drop where the card is, and
    a move to where the item is already, say nothing."""
    from src import work_items
    from src.pages import board
    from src.pages.board import board_page

    core, engine = await _engine(user, {"Acme": ["Platform"]}, [
        ("Acme", "Platform", 1, "User Story", "First story", None),
        ("Acme", "Platform", 2, "User Story", "Second story", None),
    ])
    engine.columns_cache["Acme"] = {"User Story": ["New", "Active"]}
    moves = _accept_moves(engine)
    with user.client:
        app.storage.user[pref_key(core.user_key, "devops_view")] = "board"
        await board_page()
    await user.should_see("Second story")
    assert _columns(user) == {"New": ["First story", "Second story"], "Active": []}

    await _drop(user, "First story", "New")  # where it is: nothing
    await _drop(user, "First story", "Active")
    assert await _until(lambda: user.notify.contains("#1: New → Active")), \
        list(user.notify.messages)
    assert moves == [("Acme", 1, "Active")]
    assert _move_notices(user) == ["#1: New → Active"]
    assert _columns(user) == {"New": ["Second story"], "Active": ["First story"]}

    real = engine.query_engine.function_db

    async def copy_not_written(method, *args, **kwargs):
        if method == "update_devops_item_fields":
            raise RuntimeError("the database went away")
        return await real(method, *args, **kwargs)

    monkeypatch.setattr(engine.query_engine, "function_db", copy_not_written)
    await _drop(user, "Second story", "Active")
    notice = f"#2: New → Active {COPY_FOLLOWS}"
    assert await _until(lambda: notice in user.notify.messages), list(user.notify.messages)
    assert moves == [("Acme", 1, "Active"), ("Acme", 2, "Active")]
    assert _move_notices(user) == ["#1: New → Active", notice]
    # The tracker has it in Active; the copy, and so the board, at the next sync.
    assert _columns(user) == {"New": ["Second story"], "Active": ["First story"]}

    # A move to where the item is already is no move: the board stays silent.
    already = await work_items.move(engine, "Acme", 1, column="Active")
    assert already.ok and "already" in already.message and not board._moved(already)
    # Told by the result's `moved`, never by the words of its message.
    assert board._moved(work_items.MoveResult(True, "Moved", moved=True))
    assert not board._moved(work_items.MoveResult(True, notice))
    assert len(moves) == 2


async def test_the_unassigned_column_takes_no_drops_and_its_cards_move_out(user: User):
    """The column of the cards without one is no column of the tracker's
    (work_items' NOT_A_COLUMN): it is no drop target, so a drop on it — also
    of one of its own cards — calls no tracker and warns nothing. Its cards
    still move out of it."""
    from src.pages.board import board_page

    core, engine = await _engine(user, {"Acme": ["Platform"]}, [
        ("Acme", "Platform", 1, "User Story", "First story", None),
        ("Acme", "Platform", 2, "User Story", "Loose story", None),
    ])
    engine.df["board_column"] = ["New", ""]
    engine.columns_cache["Acme"] = {"User Story": ["New", "Active"]}
    moves = _accept_moves(engine)
    with user.client:
        app.storage.user[pref_key(core.user_key, "devops_view")] = "board"
        await board_page()
    await user.should_see("Loose story")
    assert _columns(user) == {"New": ["First story"], "Active": [], UNASSIGNED: ["Loose story"]}
    with user.client:
        assert not _drop_listeners(_column(user, UNASSIGNED))
        assert _drop_listeners(_column(user, "Active")) == {
            "dragover.prevent", "dragenter", "dragleave", "drop"}

    await _drop(user, "First story", UNASSIGNED)
    await _drop(user, "Loose story", UNASSIGNED)  # its own column
    await _drop(user, "Loose story", "Active")
    assert await _until(lambda: moves), list(user.notify.messages)
    assert await _until(lambda: _move_notices(user)), list(user.notify.messages)
    assert moves == [("Acme", 2, "Active")]
    assert _move_notices(user) == [f"#2: {UNASSIGNED} → Active"]
    assert _columns(user) == {"New": ["First story"], "Active": ["Loose story"]}


async def test_the_update_dialogs_header_has_a_priority_dot_only_for_a_priority(
        user: User, monkeypatch):
    """No priority — None, NaN (as the Hierarchy's rows from the cached frame
    carry it) or "" — draws no dot in the update dialog's header; a priority
    draws its colour, as before (spec D2)."""
    from src.pages.board import board_page
    from src.ui import work_item_forms

    async def no_form(*args, **kwargs):
        return None  # the header only: no tracker to load the fields from

    monkeypatch.setattr(work_item_forms, "render_devops_form", no_form)
    core, engine = await _engine(user, {"Acme": ["Platform"]}, [
        ("Acme", "Platform", 1, "Epic", "Unprioritised epic", None),
        ("Acme", "Platform", 2, "User Story", "Critical story", 1),
    ])
    engine.df["priority"] = [None, 1]
    assert pd.isna(engine.df["priority"][0])  # NaN in a float column

    def open_dialog(title: str):
        """The open update dialog of `title`, or None."""
        with user.client:
            dialogs = _of(user, ui.dialog, lambda e: e.value and any(
                isinstance(d, ui.label) and d.text == title for d in e.descendants()))
        return dialogs[0] if len(dialogs) == 1 else None

    async def header_dots(title: str) -> list:
        """The priority dots (each one's colour classes) in the header of the
        update dialog of `title`, once it is open; it is closed then."""
        assert await _until(lambda: open_dialog(title) is not None), title
        dialog = open_dialog(title)
        with user.client:
            dots = [[c for c in d.classes if c.startswith("text-")]
                    for d in dialog.descendants()
                    if isinstance(d, ui.icon) and d.props.get("name") == "circle"]
            dialog.close()
        return dots

    with user.client:
        app.storage.user[pref_key(core.user_key, "devops_view")] = "board"
        await board_page()
    _click(user, "Hierarchy")
    assert await _until(lambda: "n2(" in _graph(user)), _graph(user)

    _click_node(user, "n1")  # the item's row from the frame: its priority NaN
    assert await header_dots("Unprioritised epic") == []
    _click_node(user, "n2")
    assert await header_dots("Critical story") == [["text-red-5"]]

    for priority, expected in ((None, []), ("", []), (float("nan"), []), (3, [["text-blue-4"]]),
                               ("2", [["text-orange-4"]])):
        with user.client:
            await work_item_forms.open_work_item_dialog(core, {
                "customer_name": "Acme", "id": 1, "type": "Epic",
                "title": "Unprioritised epic", "priority": priority})
        assert await header_dots("Unprioritised epic") == expected, priority

    with user.client:  # as the other tests open the Board
        app.storage.user[pref_key(core.user_key, "devops_view")] = "board"
