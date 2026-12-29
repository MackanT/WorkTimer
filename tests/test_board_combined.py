"""The combined Board (6.4.0, D30/D31): a "Combined" checkbox on the Board,
remembered per user, shows every customer's and project's open items on one
board — its columns the state categories To do and In progress, each card
headed by its customer's colour and name — and a drop gives a card the first
state of that category in its own project's process. Its chips are levels
(D37): Epics, Features… by name across processes, "Working items" (each
project's working level) and "Tasks"; each card names its type.

The board's data comes from src/board_data.py (spec next-ui-build-7 D2):
what the board holds is asserted through it (`_module`), and the page is
checked to draw the same.

On the seeded Postgres app of the page smoke tests (tests/_smoke.py: Acme is
#e11d48, Beta #0ea5e9), with a tracker engine over cached items — Acme's
project on Agile, Beta's on Basic (and Acme's second project on Scrum).
"""

import asyncio

import pytest

psycopg = pytest.importorskip("psycopg")
from nicegui import app, ui  # noqa: E402
from nicegui.testing import User  # noqa: E402
from nicegui.testing.user_interaction import UserInteraction  # noqa: E402

from src import board_data  # noqa: E402
from src.core import app as core_app  # noqa: E402
from src.pages import root  # noqa: E402
from src.trackers import process as proc  # noqa: E402
from src.user_paths import pref_key  # noqa: E402

from _smoke import (app_url, isolated_app, page_built, projects_engine,  # noqa: E402, F401
                    readonly_url)

pytestmark = [pytest.mark.module_under_test(root), pytest.mark.asyncio(loop_scope="module"),
              pytest.mark.postgres]

_BASIC_STATES = {"To Do": proc.PROPOSED, "Doing": proc.IN_PROGRESS, "Done": proc.COMPLETED}
BASIC = proc.Process((proc.Level("Epics", ("Epic",)), proc.Level("Issues", ("Issue",)),
                      proc.Level("Tasks", ("Task",), tasks=True)),
                     {t: _BASIC_STATES for t in ("Epic", "Issue", "Task")})
_SCRUM_STATES = {"New": proc.PROPOSED, "In Progress": proc.IN_PROGRESS, "Done": proc.COMPLETED,
                 "Removed": proc.REMOVED}
_PBI_STATES = {"New": proc.PROPOSED, "Approved": proc.PROPOSED, "Committed": proc.IN_PROGRESS,
               "Done": proc.COMPLETED, "Removed": proc.REMOVED}
SCRUM = proc.Process(
    (proc.Level("Epics", ("Epic",)), proc.Level("Features", ("Feature",)),
     proc.Level("Backlog items", ("Product Backlog Item", "Bug")),
     proc.Level("Tasks", ("Task",), tasks=True)),
    {"Epic": _SCRUM_STATES, "Feature": _SCRUM_STATES, "Product Backlog Item": _PBI_STATES,
     "Bug": _PBI_STATES, "Task": {"To Do": proc.PROPOSED, "In Progress": proc.IN_PROGRESS,
                                  "Done": proc.COMPLETED, "Removed": proc.REMOVED}})


async def _until(check, tries: int = 60):
    for _ in range(tries):
        if check():
            return True
        await asyncio.sleep(0.05)
    return check()


async def _engine_over(user: User, processes: dict, items, clients: dict | None = None):
    """The user's tracker engine over cached `items` (customer, project, id,
    type, state), titled "<type> <id>" — each customer's projects on
    `processes` {customer: {project: process}}, main first, plus `clients`
    {customer: a provider}; nothing reaches a tracker."""
    await user.open("/time")
    await page_built()
    core = core_app._app_cores[user.client.id]
    core.tracker_engine = engine = projects_engine(
        core, {c: list(ps) for c, ps in processes.items()},
        [(c, i, p, f"{t} {i}") for c, p, i, t, _ in items])
    for customer, projects in processes.items():
        engine.manager.clients[customer]._processes = dict(projects)
    engine.manager.clients.update(clients or {})
    engine.df["type"] = [t for _, _, _, t, _ in items]
    engine.df["state"] = [s for *_, s in items]
    engine.df["state_category"] = engine._state_categories(engine.df)
    return core, engine


async def _engine(user: User, items):
    """The user's tracker engine over cached `items` (customer, id, type,
    state) — Acme's on Agile, Beta's on Basic."""
    return await _engine_over(
        user, {"Acme": {"Platform": proc.AGILE}, "Beta": {"Ops": BASIC}},
        [(c, "Platform" if c == "Acme" else "Ops", i, t, st) for c, i, t, st in items])


# Acme's Platform on Agile and Product on Scrum, Beta's Ops on Basic.
THREE_PROCESSES = {"Acme": {"Platform": proc.AGILE, "Product": SCRUM}, "Beta": {"Ops": BASIC}}
LEVEL_ITEMS = [
    ("Acme", "Platform", 1, "Epic", "New"), ("Acme", "Platform", 2, "Feature", "Active"),
    ("Acme", "Platform", 3, "User Story", "New"), ("Acme", "Platform", 4, "Task", "Active"),
    ("Acme", "Platform", 5, "Bug", "New"),  # a type none of Agile's levels lists
    ("Acme", "Product", 11, "Epic", "New"), ("Acme", "Product", 12, "Feature", "New"),
    ("Acme", "Product", 13, "Product Backlog Item", "Committed"),
    ("Acme", "Product", 14, "Task", "To Do"),
    ("Beta", "Ops", 21, "Epic", "To Do"), ("Beta", "Ops", 22, "Issue", "Doing"),
    ("Beta", "Ops", 23, "Task", "To Do"), ("Beta", "Ops", 24, "Issue", "Done"),
]
LEVELS = ("Epics", "Features", "Working items", "Tasks")


def _of(user: User, kind, check=lambda e: True) -> list:
    return [e for e in user.client.elements.values() if isinstance(e, kind) and check(e)]


def _title(card) -> str:
    """A card's title — its one text-sm label."""
    return next(d.text for d in card.descendants()
                if isinstance(d, ui.label) and "text-sm" in d.classes)


def _board_columns(user: User) -> dict:
    """{column: [the titles of its cards]} as the board shows them."""
    columns = {}
    for col in _of(user, ui.card, lambda e: "board-col" in e.classes):
        labels = [d for d in col.descendants() if isinstance(d, ui.label)]
        header = [d.text for d in labels if "text-base" in d.classes]
        if header:
            columns[header[0]] = [_title(c) for c in col.descendants()
                                  if isinstance(c, ui.card) and "board-card" in c.classes]
    return columns


def _module(engine, level, q: str = "", done: bool = False) -> dict:
    """{column: [the titles of its cards]} of the combined board on `level`,
    as board_data answers it."""
    items = board_data.combined_items(engine, level, q, done)
    return {c.name: [card.title for card in c.cards] for c in items.columns}


def _cards(user: User) -> dict:
    """{card title: the card}."""
    return {_title(c): c for c in _of(user, ui.card, lambda e: "board-card" in e.classes)}


def _chips(user: User, names) -> dict:
    """{chip text: whether it is the chosen one} of the chips named `names`,
    in toolbar order."""
    return {e.text: "unelevated" in e.props
            for e in _of(user, ui.button, lambda e: e.text in names)}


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
        [task_chip] = _of(user, ui.button, lambda e: e.text == "Tasks")
        chips = list(_chips(user, ("Tasks", "Working items", "Features", "Epics", "Task")))
    assert chips == ["Epics", "Features", "Working items", "Tasks"]  # levels, not types
    UserInteraction(user, {task_chip}, None).click()
    await user.should_see("Task 4")

    tasks = {"To do": ["Task 1", "Task 4"], "In progress": ["Task 2", "Task 5", "Task 7"]}
    assert _module(engine, "Tasks") == tasks
    with user.client:
        assert _board_columns(user) == tasks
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
        [task_chip] = _of(user, ui.button, lambda e: e.text == "Tasks")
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
    after = {"To do": ["Task 2"], "In progress": ["Task 1", "Task 4"]}
    assert _module(engine, "Tasks") == after
    with user.client:
        assert _board_columns(user) == after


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
    assert _module(engine, "Working items") == {"To do": ["User Story 1"],
                                                "In progress": ["User Story 2"]}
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


async def test_the_chips_are_levels_across_processes(user: User):
    """Agile, Scrum and Basic projects on one board: "Working items" holds
    each one's working level (User Story, Product Backlog Item, Issue) — and
    a type no level lists; "Epics" every process's epics; "Features" only
    the processes that have the level; "Tasks" the task level. Each card
    names its board and its type."""
    from src.pages.board import board_page

    core, engine = await _engine_over(user, THREE_PROCESSES, LEVEL_ITEMS)
    assert engine.combined_levels() == LEVELS
    assert dict(zip(engine.df["id"], engine.item_levels(engine.df))) == {
        1: "Epics", 2: "Features", 3: "Working items", 4: "Tasks", 5: "Working items",
        11: "Epics", 12: "Features", 13: "Working items", 14: "Tasks",
        21: "Epics", 22: "Working items", 23: "Tasks", 24: "Working items"}

    with user.client:
        app.storage.user[pref_key(core.user_key, "board_combined")] = True
        await board_page()
        assert _chips(user, LEVELS) == {
            "Epics": False, "Features": False, "Working items": True, "Tasks": False}
        assert not _of(user, ui.button, lambda e: e.text in ("User Story", "Issue", "Task"))
    await user.should_see("Issue 22")
    working = {"To do": ["User Story 3", "Bug 5"],
               "In progress": ["Product Backlog Item 13", "Issue 22"]}
    assert _module(engine, "Working items") == working
    with user.client:
        assert _board_columns(user) == working
        heads = {title: [d.text for d in card.descendants() if isinstance(d, ui.label)][:2]
                 for title, card in _cards(user).items()}
    expected_heads = {"User Story 3": ["Acme · Platform", "User Story"],
                      "Bug 5": ["Acme · Platform", "Bug"],
                      "Product Backlog Item 13": ["Acme · Product", "Product Backlog Item"],
                      "Issue 22": ["Beta", "Issue"]}
    assert heads == expected_heads
    # Each card's board label and type, as board_data gives them.
    assert {card.title: [card.board, card.type]
            for column in board_data.combined_items(engine, "Working items").columns
            for card in column.cards} == expected_heads

    async def chip(name, shows):
        with user.client:
            [button] = _of(user, ui.button, lambda e: e.text == name)
        UserInteraction(user, {button}, None).click()
        await user.should_see(shows)
        with user.client:
            assert _chips(user, LEVELS)[name]
            shown = _board_columns(user)
        assert shown == _module(engine, name)  # the page draws the module's board
        return shown

    assert await chip("Epics", "Epic 21") == {
        "To do": ["Epic 1", "Epic 11", "Epic 21"], "In progress": []}
    assert await chip("Features", "Feature 12") == {  # Basic has no Features
        "To do": ["Feature 12"], "In progress": ["Feature 2"]}
    assert await chip("Tasks", "Task 23") == {
        "To do": ["Task 14", "Task 23"], "In progress": ["Task 4"]}
    with user.client:
        assert [d.text for d in _cards(user)["Task 14"].descendants()
                if isinstance(d, ui.label)][:2] == ["Acme · Product", "Task"]


async def test_a_type_no_level_lists_is_a_working_item(user: User):
    """A Jira project has no process: its levels come from its type hierarchy
    (Epics, Stories, Sub-tasks — Story the working level), so its Epic is an
    epic, its Sub-task a task, and a Bug, which no level names, a working
    item — as a Bug is on Agile, whose levels name none either."""
    import logging

    from src.trackers.jira import JiraProvider

    jira = proc.from_types(JiraProvider.type_hierarchy(), JiraProvider.preferred_type())
    assert [(lv.name, lv.types, lv.tasks) for lv in jira.levels] == [
        ("Epics", ("Epic",), False), ("Stories", ("Story",), False),
        ("Sub-tasks", ("Sub-task",), True)]
    assert [proc.combined_level(jira, t) for t in ("Epic", "Story", "Sub-task", "Bug")] == [
        "Epics", proc.WORKING_LEVEL, proc.TASK_LEVEL, proc.WORKING_LEVEL]
    assert proc.combined_level(proc.AGILE, "Bug") == proc.WORKING_LEVEL
    assert proc.combined_levels([BASIC]) == ("Epics", "Working items", "Tasks")
    assert proc.combined_levels([  # a level of one process only, in its place
        BASIC, proc.Process((proc.Level("Initiatives", ("Initiative",)),
                             proc.Level("Epics", ("Epic",)), proc.Level("Stories", ("Story",))))
    ]) == ("Initiatives", "Epics", "Working items", "Tasks")

    delta = JiraProvider("me@delta.test", "token", "https://delta.atlassian.net",
                         logging.getLogger("test_board_combined"), project_key="DEL")
    delta.customer_name = "Delta"
    core, engine = await _engine_over(
        user, THREE_PROCESSES,
        LEVEL_ITEMS + [("Delta", "DEL", 31, "Epic", "To Do"), ("Delta", "DEL", 32, "Story", "To Do"),
                       ("Delta", "DEL", 33, "Bug", "In Progress"),
                       ("Delta", "DEL", 34, "Sub-task", "To Do")],
        clients={"Delta": delta})
    assert engine.process("Delta", "DEL") is None
    assert engine.combined_levels() == LEVELS
    assert board_data.combined_levels(engine) == LEVELS
    levels = dict(zip(engine.df["id"], engine.item_levels(engine.df)))
    assert [levels[i] for i in (31, 32, 33, 34)] == [
        "Epics", "Working items", "Working items", "Tasks"]


async def test_a_disconnected_customer_keeps_its_own_levels(user: User):
    """Beta and Delta have no live client, Acme is connected on Agile: their
    levels come from their own cached types — Beta's Task is a task and its
    Issue a working item (as on Basic), Delta's Sub-task a task (as on Jira)
    — never from Acme's process, which names no Issue and no Sub-task.
    Nothing cached: the default hierarchy's levels."""
    from src.pages.board import board_page
    from src.trackers.base import DEFAULT_TYPE_HIERARCHY

    core, engine = await _engine_over(user, {"Acme": {"Platform": proc.AGILE}}, [
        ("Acme", "Platform", 1, "User Story", "New"), ("Acme", "Platform", 2, "Task", "Active"),
        ("Beta", "Ops", 21, "Epic", "To Do"), ("Beta", "Ops", 22, "Issue", "Doing"),
        ("Beta", "Ops", 23, "Task", "To Do"),
        ("Delta", "DEL", 32, "Story", "To Do"), ("Delta", "DEL", 34, "Sub-task", "In Progress")])
    assert set(engine.manager.clients) == {"Acme"}
    assert dict(zip(engine.df["id"], engine.item_levels(engine.df))) == {
        1: "Working items", 2: "Tasks", 21: "Epics", 22: "Working items", 23: "Tasks",
        32: "Working items", 34: "Tasks"}
    assert engine.combined_levels() == LEVELS
    assert engine.level_process("Gamma").types == DEFAULT_TYPE_HIERARCHY  # nothing cached

    with user.client:
        app.storage.user[pref_key(core.user_key, "board_combined")] = True
        await board_page()
        [tasks] = _of(user, ui.button, lambda e: e.text == "Tasks")
    UserInteraction(user, {tasks}, None).click()
    await user.should_see("Task 23")
    module = _module(engine, "Tasks")
    assert sorted(module["To do"]) == ["Task 23"]
    assert sorted(module["In progress"]) == ["Sub-task 34", "Task 2"]
    with user.client:
        columns = _board_columns(user)
    assert columns == module


async def test_the_chips_are_headed_level_on_the_combined_board_type_on_a_tab(user: User):
    """The toolbar group above the chips names what they are: levels on the
    combined board, a tab's types otherwise."""
    from src.pages.board import board_page

    await _engine_over(user, THREE_PROCESSES, LEVEL_ITEMS)

    def heading() -> list:
        return [e.text for e in _of(user, ui.label, lambda e: e.text in ("Type", "Level"))]

    with user.client:
        await board_page()
        assert heading() == ["Type"]
        [box] = _of(user, ui.checkbox, lambda e: e.text == "Combined")
        box.value = True
    await user.should_see("Issue 22")
    with user.client:
        assert heading() == ["Level"]
        box.value = False
    await user.should_see("User Story 3")
    with user.client:
        assert heading() == ["Type"]


async def test_the_chosen_level_is_remembered(user: User):
    """"Working items" first; a chosen chip is the user's, kept for the next
    time the Board opens. Unchecked, the chips are the tab's types again."""
    from src.pages.board import board_page

    core, engine = await _engine_over(user, THREE_PROCESSES, LEVEL_ITEMS)
    key = pref_key(core.user_key, "board_combined_level")
    with user.client:
        app.storage.user[pref_key(core.user_key, "board_combined")] = True
        with ui.column() as first:
            await board_page()
        assert _chips(user, LEVELS)["Working items"]
        [epics] = _of(user, ui.button, lambda e: e.text == "Epics")
    UserInteraction(user, {epics}, None).click()
    await user.should_see("Epic 21")
    with user.client:
        assert app.storage.user[key] == "Epics"
        assert pref_key(core.user_key + 1, "board_combined_level") not in app.storage.user

        first.delete()
        with ui.column() as second:
            await board_page()  # the Board opened again
        assert _chips(user, LEVELS) == {
            "Epics": True, "Features": False, "Working items": False, "Tasks": False}
        epics = {"To do": ["Epic 1", "Epic 11", "Epic 21"], "In progress": []}
        assert _module(engine, "Epics") == epics
        assert _board_columns(user) == epics

        [box] = _of(user, ui.checkbox, lambda e: e.text == "Combined")
        box.value = False
    await user.should_see("User Story 3")
    with user.client:
        # The first tab's (Acme · Platform, Agile) types, leaf-first, as before.
        assert _chips(user, ("Task", "User Story", "Feature", "Epic", *LEVELS)) == {
            "Task": False, "User Story": True, "Feature": False, "Epic": False}
        assert app.storage.user[key] == "Epics"

        second.delete()
        app.storage.user[key] = "Initiatives"  # a level no board has any more
        await board_page()
        box_again = _of(user, ui.checkbox, lambda e: e.text == "Combined")
        assert [b.value for b in box_again] == [False]
        box_again[0].value = True
    await user.should_see("Issue 22")
    with user.client:
        assert _chips(user, LEVELS)["Working items"]


async def test_drops_the_done_zone_and_incl_done_on_a_level(user: User):
    """On "Working items" a drop gives each card its own process's first
    state of the column's category (Scrum's New for a Product Backlog Item,
    Basic's Done for an Issue); the Done zone counts the level's finished
    items; "Incl. done" with a search shows them in a Done column."""
    from src.pages.board import board_page

    core, engine = await _engine_over(user, THREE_PROCESSES, LEVEL_ITEMS)
    updated, reads = [], []

    def update_work_item_fields(customer, work_item_id, fields, markdown=False):
        updated.append((customer, work_item_id, fields))
        return True, "ok"

    def get_description(customer, work_item_id):
        """The re-read after a combined move on Azure (src/work_items.py):
        the card in the column of the state it was given, as Azure maps
        them."""
        reads.append((customer, work_item_id))
        state = next(f["System.State"] for c, i, f in reversed(updated)
                     if (c, i) == (customer, work_item_id))
        return True, "", "markdown", {"state": state, "board_column": state,
                                      "board_column_done": 0}

    async def loaded():
        pass  # nothing in the database behind these items

    engine.manager.update_work_item_fields, engine.load_df = update_work_item_fields, loaded
    engine.manager.get_description = get_description

    def zone_count() -> list:
        return [b.text for z in _of(user, ui.card, lambda e: "board-col" in e.classes)
                if any(isinstance(d, ui.label) and d.text == "Done" for d in z.descendants())
                for b in z.descendants() if isinstance(b, ui.badge)]

    zone = board_data.combined_items(engine, "Working items").done
    assert (zone.column, zone.count, [c.title for c in zone.recent]) == ("Done", 1, ["Issue 24"])
    with user.client:
        app.storage.user[pref_key(core.user_key, "board_combined")] = True
        await board_page()
        assert zone_count() == ["1"]  # Issue 24
    await user.should_see("Issue 22")

    def column(name):
        return next(e for e in _of(user, ui.card, lambda e: "board-col" in e.classes)
                    if any(isinstance(d, ui.label) and d.text == name for d in e.descendants()))

    async def drop(title, target):
        with user.client:
            card, col = _cards(user)[title], column(target)
        count = len(updated)
        UserInteraction(user, {card}, None).trigger("dragstart")
        UserInteraction(user, {col}, None).trigger("drop")
        # The read follows the update: one per drop of a board-level type.
        assert await _until(lambda: len(reads) > count), list(user.notify.messages)

    await drop("Product Backlog Item 13", "To do")
    await drop("Issue 22", "Done")
    await drop("User Story 3", "In progress")
    assert updated == [("Acme", 13, {"System.State": "New"}),
                       ("Beta", 22, {"System.State": "Done"}),
                       ("Acme", 3, {"System.State": "Active"})]
    assert reads == [("Acme", 13), ("Beta", 22), ("Acme", 3)]
    moved = {"To do": ["Bug 5", "Product Backlog Item 13"], "In progress": ["User Story 3"]}
    assert _module(engine, "Working items") == moved
    # Each copy in the column the tracker reported.
    assert [board_data.cached_row(engine, c, i)["board_column"] for c, i in reads] == [
        "New", "Done", "Active"]
    assert board_data.combined_items(engine, "Working items").done.count == 2
    with user.client:
        assert _board_columns(user) == moved
        assert zone_count() == ["2"]  # Issues 22 and 24

        [search] = _of(user, ui.input, lambda e: e.props.get("placeholder", "").startswith("title"))
        [incl] = _of(user, ui.switch, lambda e: e.text == "Incl. done")
        search.value = "Issue"
        incl.value = True
    await user.should_see("Issue 24")
    found = {"To do": [], "In progress": [], "Done": ["Issue 22", "Issue 24"]}
    assert _module(engine, "Working items", q="Issue", done=True) == found
    assert _module(engine, "Working items", done=True) == moved  # only with a search
    with user.client:
        assert _board_columns(user) == found


async def test_each_card_shows_its_own_customers_parent(user: User):
    """Acme and Beta both have an item 1 with an item 2 under it (ids repeat
    across trackers): each card's parent line, and the search through the
    parent, go by customer + id — before, every card took the first item 1."""
    from src.pages.board import board_page

    core, engine = await _engine(user, [
        ("Acme", 1, "Epic", "New"), ("Acme", 2, "User Story", "New"),
        ("Beta", 1, "Epic", "To Do"), ("Beta", 2, "Issue", "To Do")])
    engine.df["parent_id"] = [None, 1, None, 1]
    engine.df.loc[engine.df["type"] == "Epic", "title"] = ["Acme's epic", "Beta's epic"]

    def parents() -> dict:
        return {title: [d.text for d in card.descendants()
                        if isinstance(d, ui.label) and d.text.startswith("Epic: ")]
                for title, card in _cards(user).items()}

    working = board_data.combined_items(engine, "Working items")
    assert {(c.customer, c.title): c.parent for col in working.columns for c in col.cards} == {
        ("Acme", "User Story 2"): board_data.Parent(1, "Epic", "Acme's epic"),
        ("Beta", "Issue 2"): board_data.Parent(1, "Epic", "Beta's epic")}
    assert _module(engine, "Working items", q="beta's epic") == {
        "To do": ["Issue 2"], "In progress": []}

    with user.client:
        app.storage.user[pref_key(core.user_key, "board_combined")] = True
        await board_page()
    await user.should_see("Issue 2")
    with user.client:
        assert parents() == {"User Story 2": ["Epic: 1 – Acme's epic"],
                             "Issue 2": ["Epic: 1 – Beta's epic"]}
        [search] = _of(user, ui.input, lambda e: e.props.get("placeholder", "").startswith("title"))
        search.value = "Beta's epic"
    await user.should_not_see("User Story 2")
    with user.client:
        assert _board_columns(user) == {"To do": ["Issue 2"], "In progress": []}
