"""The combined Board (6.4.0, D30/D31): a "Combined" checkbox on the Board,
remembered per user, shows every customer's and project's open items on one
board — its columns the state categories To do and In progress, each card
headed by its customer's colour and name — and a drop gives a card the first
state of that category in its own project's process.

On the seeded Postgres app of the page smoke tests (tests/_smoke.py: Acme is
#e11d48, Beta #0ea5e9), with a tracker engine over cached items — Acme's
project on Agile, Beta's on Basic.
"""

import asyncio

import pytest

psycopg = pytest.importorskip("psycopg")
from nicegui import app, ui  # noqa: E402
from nicegui.testing import User  # noqa: E402
from nicegui.testing.user_interaction import UserInteraction  # noqa: E402

from src.core import app as core_app  # noqa: E402
from src.pages import root  # noqa: E402
from src.trackers import process as proc  # noqa: E402
from src.user_paths import pref_key  # noqa: E402

from _smoke import app_url, isolated_app, page_built, projects_engine  # noqa: E402, F401

pytestmark = [pytest.mark.module_under_test(root), pytest.mark.asyncio(loop_scope="module"),
              pytest.mark.postgres]

_BASIC_STATES = {"To Do": proc.PROPOSED, "Doing": proc.IN_PROGRESS, "Done": proc.COMPLETED}
BASIC = proc.Process((proc.Level("Epics", ("Epic",)), proc.Level("Issues", ("Issue",)),
                      proc.Level("Tasks", ("Task",), tasks=True)),
                     {t: _BASIC_STATES for t in ("Epic", "Issue", "Task")})


async def _until(check, tries: int = 60):
    for _ in range(tries):
        if check():
            return True
        await asyncio.sleep(0.05)
    return check()


async def _engine(user: User, items):
    """The user's tracker engine over cached `items` (customer, id, type,
    state) — Acme's on Agile, Beta's on Basic; nothing reaches a tracker."""
    await user.open("/time")
    await page_built()
    core = core_app._app_cores[user.client.id]
    core.tracker_engine = engine = projects_engine(
        core, {"Acme": ["Platform"], "Beta": ["Ops"]},
        [(c, i, "Platform" if c == "Acme" else "Ops", f"{t} {i}") for c, i, t, _ in items])
    engine.manager.clients["Acme"]._processes = {"Platform": proc.AGILE}
    engine.manager.clients["Beta"]._processes = {"Ops": BASIC}
    engine.df["type"] = [t for _, _, t, _ in items]
    engine.df["state"] = [s for _, _, _, s in items]
    engine.df["state_category"] = engine._state_categories(engine.df)
    return core, engine


def _of(user: User, kind, check=lambda e: True) -> list:
    return [e for e in user.client.elements.values() if isinstance(e, kind) and check(e)]


def _board_columns(user: User) -> dict:
    """{column: [the titles of its cards]} as the board shows them."""
    columns = {}
    for col in _of(user, ui.card, lambda e: "board-col" in e.classes):
        labels = [d for d in col.descendants() if isinstance(d, ui.label)]
        header = [d.text for d in labels if "text-base" in d.classes]
        if header:
            columns[header[0]] = [d.text for d in labels if d.text.startswith("Task ")]
    return columns


def _cards(user: User) -> dict:
    """{card title: the card}."""
    return {next(d.text for d in c.descendants()
                 if isinstance(d, ui.label) and d.text.startswith(("Task ", "User Story "))): c
            for c in _of(user, ui.card, lambda e: "board-card" in e.classes)}


async def test_items_of_two_processes_group_into_to_do_and_in_progress(user: User):
    """Agile's New and Basic's To Do are To do; Active and Doing In progress;
    Closed and Done hidden — each card headed by its customer."""
    from src.pages.board import board_page

    core, engine = await _engine(user, [
        ("Acme", 1, "Task", "New"), ("Acme", 2, "Task", "Active"), ("Acme", 3, "Task", "Closed"),
        ("Beta", 4, "Task", "To Do"), ("Beta", 5, "Task", "Doing"), ("Beta", 6, "Task", "Done"),
        ("Acme", 7, "Task", "Waiting")])  # a state of no known category: still open

    assert engine.combined_columns(engine.df).tolist() == [
        "To do", "In progress", None, "To do", "In progress", None, "In progress"]
    assert proc.combined_column("Resolved", proc.IN_PROGRESS) is None  # done in all but name

    with user.client:
        app.storage.user[pref_key(core.user_key, "board_combined")] = True
        await board_page()
        [task_chip] = _of(user, ui.button, lambda e: e.text == "Task")
        chips = [e.text for e in _of(user, ui.button) if e.text in (
            "Task", "User Story", "Issue", "Feature", "Epic")]
    assert chips == ["Task", "User Story", "Issue", "Feature", "Epic"]  # every board's types
    UserInteraction(user, {task_chip}, None).click()
    await user.should_see("Task 4")

    with user.client:
        assert _board_columns(user) == {"To do": ["Task 1", "Task 4"],
                                        "In progress": ["Task 2", "Task 5", "Task 7"]}
        heads = {title: [d.text for d in card.descendants() if isinstance(d, ui.label)
                         and d.text in ("Acme", "Beta")]
                 for title, card in _cards(user).items()}
        dots = {title: [d._style.get("background") for d in card.descendants()
                        if d._style.get("border-radius") == "50%"]
                for title, card in _cards(user).items()}
    assert heads == {
        "Task 1": ["Acme"], "Task 2": ["Acme"], "Task 7": ["Acme"],
        "Task 4": ["Beta"], "Task 5": ["Beta"]}
    assert dots["Task 1"] == ["#e11d48"] and dots["Task 4"] == ["#0ea5e9"]


async def test_a_drop_gives_the_first_state_of_the_category_in_its_own_process(user: User):
    """In progress is Active on Agile, Doing on Basic; To do New / To Do;
    the Done zone Closed / Done — through the same update as any drag. A
    tracker without a process (Jira) goes by its state names."""
    from src.pages.board import board_page

    core, engine = await _engine(user, [
        ("Acme", 1, "Task", "New"), ("Beta", 4, "Task", "To Do"),
        ("Acme", 2, "Task", "Active"), ("Beta", 5, "Task", "Doing")])

    assert [engine.first_state(c, p, "Task", category)
            for category in (proc.PROPOSED, proc.IN_PROGRESS, proc.COMPLETED)
            for c, p in (("Acme", "Platform"), ("Beta", "Ops"))] == [
        "New", "To Do", "Active", "Doing", "Closed", "Done"]
    assert engine.first_state("Acme", None, "User Story", proc.IN_PROGRESS) == "Active"
    assert proc.first_state(None, "Story", proc.IN_PROGRESS,
                            ["Backlog", "To Do", "In Progress", "Done"]) == "In Progress"
    assert proc.first_state(None, "Story", proc.PROPOSED, ["Backlog", "Doing"]) is None

    updated = []

    def update_work_item_fields(customer, work_item_id, fields, markdown=False):
        updated.append((customer, work_item_id, fields))
        return True, "ok"

    async def loaded():
        pass  # nothing in the database behind these items

    engine.manager.update_work_item_fields, engine.load_df = update_work_item_fields, loaded
    with user.client:
        app.storage.user[pref_key(core.user_key, "board_combined")] = True
        await board_page()
        [task_chip] = _of(user, ui.button, lambda e: e.text == "Task")
    UserInteraction(user, {task_chip}, None).click()
    await user.should_see("Task 4")

    def column(name):
        return next(e for e in _of(user, ui.card, lambda e: "board-col" in e.classes)
                    if any(isinstance(d, ui.label) and d.text == name for d in e.descendants()))

    async def drop(title, target):
        with user.client:
            card, col = _cards(user)[title], column(target)
        count = len(updated)
        UserInteraction(user, {card}, None).trigger("dragstart")
        UserInteraction(user, {col}, None).trigger("drop")
        assert await _until(lambda: len(updated) > count), list(user.notify.messages)

    await drop("Task 1", "In progress")
    await drop("Task 4", "In progress")
    await drop("Task 2", "To do")
    await drop("Task 5", "Done")

    assert updated == [("Acme", 1, {"System.State": "Active"}),
                       ("Beta", 4, {"System.State": "Doing"}),
                       ("Acme", 2, {"System.State": "New"}),
                       ("Beta", 5, {"System.State": "Done"})]
    states = engine.df.set_index("id")
    assert states["state"].to_dict() == {1: "Active", 4: "Doing", 2: "New", 5: "Done"}
    assert states["state_category"].to_dict() == {
        1: proc.IN_PROGRESS, 4: proc.IN_PROGRESS, 2: proc.PROPOSED, 5: proc.COMPLETED}
    with user.client:
        assert _board_columns(user) == {"To do": ["Task 2"], "In progress": ["Task 1", "Task 4"]}


async def test_the_combined_checkbox_is_remembered_per_user(user: User):
    """Unchecked, a tab's board as before; checked, every customer's — and
    the choice is the user's, kept for the next time the Board opens."""
    from src.pages.board import board_page

    core, engine = await _engine(user, [("Acme", 1, "User Story", "New"),
                                        ("Beta", 2, "User Story", "Active")])
    key = pref_key(core.user_key, "board_combined")
    with user.client:
        with ui.column() as first:
            await board_page()
        [box] = _of(user, ui.checkbox, lambda e: e.text == "Combined")
        [tabs] = _of(user, ui.tabs, lambda e: e.value == "Acme")
    assert box.value is False and tabs.visible
    await user.should_see("User Story 1")
    await user.should_not_see("User Story 2")

    with user.client:
        box.value = True
        assert app.storage.user[key] is True
        assert pref_key(core.user_key + 1, "board_combined") not in app.storage.user
    await user.should_see("User Story 2")
    assert not tabs.visible
    with user.client:
        assert set(_board_columns(user)) == {"To do", "In progress"}

    with user.client:
        box.value = False
        assert app.storage.user[key] is False
    await user.should_not_see("User Story 2")
    assert tabs.visible

    with user.client:
        box.value = True
        first.delete()
        await board_page()  # the Board opened again
        [box] = _of(user, ui.checkbox, lambda e: e.text == "Combined")
    assert box.value is True
    await user.should_see("User Story 1")
    await user.should_see("User Story 2")
