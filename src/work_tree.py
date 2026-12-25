"""One Board tab's Hierarchy as indented rows (spec next-ui-build-7 D4).

Plain functions over a user's TrackerEngine, with no UI and no FastAPI: the
API's tree route answers `tree()`, and NiceGUI's flowchart
(src/pages/hierarchy.py) takes its progress and default focus from here, so
both apps count alike.

A tab's tree holds one customer's items in one tracker project
(TrackerEngine.project_mask). Everything goes by level, never by a type's name:
the levels are the customer's own project's process, or, for a tracker without
one, its type hierarchy, one level per type (Jira: Epic → Story → Sub-task);
the working level is the one the board opens on (preferred_type), and the
task level's items (task_types) fold under their working item. A tracker
without a task level folds nothing: Jira's Sub-tasks are a plain level.

- **Done** (`is_done`, spec D2 e, also the Board's: src/board_data.py): on a
  tracker without a process (Jira, the Demo's Helpdesk; `no_process`,
  connected or not) its status category, which its fetch keeps as
  `board_column_done`: 1 is done whatever the status is called ("Won't Do").
  On a tracker with one (Azure DevOps) the state's category is Completed, and
  `board_column_done` only marks a split column's Done half. Where neither is
  known, the board column's name says it (DONE_TOKENS), or the state's where
  the item has no column. A done item is never Removed.
- **Done half** (`done_half`, as the Board's card): the item sits in its
  split column's Done half, its `board_column_done` 1 on a tracker with a
  process (the Demo's Webshop 109 and 113). Never on a tracker without one,
  where that flag is the done flag instead.
- **Shown:** done and removed items only with `closed`. An item whose parent
  is not shown is a root, and Focus shows one item's subtree.
- **Progress** on each level above the working one: the working-level items
  of its whole subtree, every state counted, shown or not, Removed left out.
- **Default focus:** the first root-level item by id when the whole tree has
  over DEFAULT_FOCUS_ROWS rows (folded tasks not counted), else none.
"""

from dataclasses import dataclass

import pandas as pd

from .trackers.process import COMPLETED, REMOVED, categories

# A tree with more rows than this opens on its first root-level item.
DEFAULT_FOCUS_ROWS = 60

# Done column names, for an item whose state has no category.
DONE_TOKENS = frozenset({"done", "closed", "resolved", "completed"})


@dataclass(frozen=True)
class Levels:
    """A tracker project's levels for the tree."""

    types: tuple
    """Each level's types, root → leaf, the task level included."""
    working: int
    """The working level's index in `types`."""
    tasks: tuple = ()
    """The task level's types, folded under a working item; () folds nothing."""
    flag_done: bool = False
    """The items' `board_column_done` says whether they are done: a tracker
    without a process (no_process). False on one with a process, where it
    marks a split column's Done half, and where that is not known."""

    @classmethod
    def of(cls, levels, working_type, task_types=(), flag_done=False) -> "Levels":
        """From each level's types root → leaf, the working level's type and
        the task level's types, as the engine gives them. A working type no
        level lists makes the last level above the tasks the working one."""
        tasks = tuple(task_types or ())
        types = tuple(tuple(lv) for lv in levels if lv) or ((working_type,),)
        working = next((i for i, lv in enumerate(types) if working_type in lv), None)
        if working is None:
            plain = [i for i, lv in enumerate(types) if not set(lv) & set(tasks)]
            working = plain[-1] if plain else len(types) - 1
        return cls(types, working, tasks, bool(flag_done))

    def level(self, wtype) -> int:
        """A type's level index; a type no level lists sorts after them all."""
        return next((i for i, lv in enumerate(self.types) if wtype in lv), len(self.types))

    @property
    def root_types(self) -> tuple:
        return self.types[0]

    @property
    def upper(self) -> tuple:
        """The types above the working level, root first: those with progress
        and Focus options."""
        return tuple(t for lv in self.types[:self.working] for t in lv)

    @property
    def working_types(self) -> tuple:
        return self.types[self.working]


@dataclass(frozen=True)
class Progress:
    """An upper-level item's working-level items: how many are done, of all."""

    done: int
    total: int


@dataclass(frozen=True)
class Tasks:
    """A working item's tasks, folded under it."""

    count: int
    rows: tuple
    """Their rows in tree order (TreeRow), one level deeper than the item."""


@dataclass(frozen=True)
class TreeRow:
    """One item of the tree."""

    id: int
    type: str
    title: str
    depth: int
    """0 for a root; a task one deeper than its working item."""
    parent_id: int | None
    """Its parent, as the tracker says, also when that parent is not shown."""
    column: str | None
    """Its board column; None without one (tasks)."""
    done: bool
    done_half: bool
    """It sits in its split column's Done half: its `board_column_done` on a
    tracker with a process, never on one without (where that flag says done)."""
    assignee: str | None
    progress: Progress | None = None
    """On a level above the working one (total may be 0), else None."""
    tasks: Tasks | None = None
    """On a working item when the tracker has a task level (count may be 0),
    else None."""


@dataclass(frozen=True)
class FocusOption:
    id: int
    label: str
    """"<type> #<id>: <title>"."""


@dataclass(frozen=True)
class Tree:
    """One tab's tree, as the Hierarchy shows it."""

    rows: tuple
    """TreeRow in tree order: the whole tree, or the focused item's subtree."""
    focus_options: tuple
    """FocusOption for every shown item above the working level, root level
    first, then by id."""
    default_focus: int | None
    columns: tuple
    """The board columns of the rows in view (their tasks included) that are
    not done, sorted: one colour each."""
    focus: int | None = None
    """The item `rows` are focused on; None for the whole tree, also when the
    focus asked for is no shown item."""


EMPTY = Tree((), (), None, ())


def is_done(state, category, column=None, column_done=None) -> bool:
    """The one Done rule. `column_done` is the item's `board_column_done`
    where its tracker has no process (no_process: Jira, the Demo's
    Helpdesk), whose fetch sets it from the status category: 1 is done, 0 is
    not, whatever the status is called. Pass None for a tracker with a
    process (Azure DevOps), where it marks only a split column's Done half,
    and where that is not known: then the state's category is Completed.
    Where neither is known (no flag, no category), the board column's name,
    or the state's where the item has no column (on the task level the state
    is the column)."""
    flag = _flag(column_done)
    if flag is not None:
        return flag
    if isinstance(category, str):
        return category == COMPLETED
    return str(column or state or "").strip().lower() in DONE_TOKENS


def no_process(engine, customer) -> bool:
    """The customer's tracker has no process (Jira, the Demo's Helpdesk), so
    its items' `board_column_done` is their status category: connected, its
    connection has none; not connected, the tracker its customers row names
    has none, as the engine read it before connecting (setup_manager's
    `_has_process`, for task_types). False for a tracker with a process
    (Azure DevOps, the Demo's Webshop) and where it is not known (no tracker,
    or before the trackers were read)."""
    if engine is None or not customer:
        return False
    if engine.connected(customer):
        return engine.process(customer) is None
    return getattr(engine, "_has_process", {}).get(customer) is False


def done_flags(engine, items: pd.DataFrame) -> list:
    """For is_done, each row of a work-item frame (several customers'): its
    `board_column_done` where its customer's tracker has no process
    (no_process), else None."""
    if items is None or items.empty:
        return []
    count = len(items)
    customers = items["customer_name"] if "customer_name" in items.columns else [None] * count
    flags = items["board_column_done"] if "board_column_done" in items.columns else [None] * count
    memo: dict = {}
    result = []
    for customer, flag in zip(customers, flags):
        name = _text(customer)
        if name not in memo:
            memo[name] = no_process(engine, name)
        result.append(flag if memo[name] else None)
    return result


def levels_of(engine, customer, project=None) -> Levels:
    """The tree's levels for a customer's tracker project, from the engine's
    levels, preferred (working) type and task types, and whether its items'
    `board_column_done` says done (no_process)."""
    return Levels.of(engine.levels(customer, project), engine.preferred_type(customer, project),
                     engine.task_types(customer, project), no_process(engine, customer))


def items_of(engine, customer, project=None) -> pd.DataFrame:
    """The customer's cached items in `project`, every state; an empty frame
    when nothing is loaded."""
    df = getattr(engine, "df", None)
    if df is None or df.empty or not customer:
        return pd.DataFrame()
    return df[engine.project_mask(df, customer, project)]


def tree(engine, customer, project=None, focus=None, closed=False) -> Tree:
    """One tab's tree: the customer's items in `project` (several projects:
    the tab's; one: None), focused on the item `focus` (None or 0: the whole
    tree), closed and removed items only with `closed`."""
    if engine is None or not customer:
        return EMPTY
    return build(items_of(engine, customer, project), levels_of(engine, customer, project),
                 focus=focus, closed=closed)


def progress_map(items: pd.DataFrame, levels: Levels) -> dict:
    """{id: Progress} for every item above the working level in `items` (one
    customer's, in one project)."""
    nodes = _read(items, levels)
    return _progress(nodes, _children(nodes, levels), levels)


def default_focus_id(items: pd.DataFrame, levels: Levels, closed: bool = False,
                     threshold: int = DEFAULT_FOCUS_ROWS) -> int | None:
    """The item a tree of `items` opens focused on: the first root-level item
    by id when the whole tree has over `threshold` rows, else None."""
    return build(items, levels, closed=closed, threshold=threshold).default_focus


def build(items: pd.DataFrame, levels: Levels, focus=None, closed: bool = False,
          threshold: int = DEFAULT_FOCUS_ROWS) -> Tree:
    """The tree of `items`: one customer's work items in one project, every
    state (progress counts them all)."""
    nodes = _read(items, levels)
    if not nodes:
        return EMPTY
    children = _children(nodes, levels)
    progress = _progress(nodes, children, levels)
    shown = {i for i, n in nodes.items() if closed or not (n.done or n.removed)}
    walk = _Walk(nodes, children, shown, levels, progress)

    whole = walk.forest()
    roots = sorted(i for i in shown if nodes[i].type in levels.root_types)
    default = roots[0] if roots and len(whole) > threshold else None

    focus = _int(focus)
    if focus is not None and focus in shown:
        rows = walk.subtree(focus)
    else:
        rows, focus = whole, None

    upper = set(levels.upper)
    options = sorted((i for i in shown if nodes[i].type in upper),
                     key=lambda i: (levels.level(nodes[i].type), i))
    return Tree(
        rows=tuple(rows),
        focus_options=tuple(FocusOption(i, _label(nodes[i])) for i in options),
        default_focus=default,
        columns=_columns(rows),
        focus=focus,
    )


# ── internals ───────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class _Item:
    id: int
    type: str
    title: str
    parent: int | None
    column: str | None
    done: bool
    done_half: bool
    removed: bool
    assignee: str | None


def _int(value) -> int | None:
    """An id as an int; None for None, NaN, 0 or anything else."""
    try:
        if value is None or pd.isna(value):
            return None
        number = int(value)
    except (TypeError, ValueError):
        return None
    return number or None


def _text(value) -> str:
    try:
        if value is None or pd.isna(value):
            return ""
    except (TypeError, ValueError):
        pass
    return str(value).strip()


def _flag(value) -> bool | None:
    """A 0/1 flag as a bool; None for None, NaN or anything that is no number."""
    try:
        if value is None or pd.isna(value):
            return None
        return bool(int(value))
    except (TypeError, ValueError, OverflowError):
        return None


def _read(items, levels: Levels) -> dict:
    """{id: _Item} of a work-item frame, done by `levels`' tracker's rule.
    `board_column_done` is the done flag where the tracker has no process
    (flag_done), else the Done half."""
    if items is None or items.empty or "id" not in items.columns:
        return {}
    nodes = {}
    for record, category in zip(items.to_dict("records"), categories(items)):
        wid = _int(record.get("id"))
        if wid is None:
            continue
        column = _text(record.get("board_column")) or None
        flag = _flag(record.get("board_column_done"))
        done = is_done(record.get("state"), category, column,
                       flag if levels.flag_done else None)
        nodes[wid] = _Item(
            id=wid,
            type=_text(record.get("type")),
            title=_text(record.get("title")),
            parent=_int(record.get("parent_id")),
            column=column,
            done=done,
            done_half=bool(flag) and not levels.flag_done,
            removed=category == REMOVED and not done,
            assignee=_text(record.get("assigned_to")) or None,
        )
    return nodes


def _children(nodes: dict, levels: Levels) -> dict:
    """{parent id: its children's ids}, by level, then id."""
    children: dict = {}
    for item in nodes.values():
        if item.parent is not None and item.parent != item.id:
            children.setdefault(item.parent, []).append(item.id)
    for kids in children.values():
        kids.sort(key=lambda i: (levels.level(nodes[i].type), i))
    return children


def _progress(nodes: dict, children: dict, levels: Levels) -> dict:
    upper, working = set(levels.upper), set(levels.working_types)
    progress = {}
    for wid, item in nodes.items():
        if item.type not in upper:
            continue
        done = total = 0
        stack, seen = list(children.get(wid, ())), {wid}
        while stack:
            cur = stack.pop()
            if cur in seen:
                continue
            seen.add(cur)
            below = nodes[cur]
            if below.type in working and not below.removed:
                total += 1
                done += below.done
            stack.extend(children.get(cur, ()))
        progress[wid] = Progress(done, total)
    return progress


class _Walk:
    """Builds the rows depth first over the shown items."""

    def __init__(self, nodes, children, shown, levels: Levels, progress):
        self.nodes, self.children, self.shown = nodes, children, shown
        self.levels, self.progress = levels, progress
        self.upper, self.working = set(levels.upper), set(levels.working_types)
        self.tasks = set(levels.tasks)

    def forest(self) -> list:
        """Every shown item: from each one whose parent is not shown, then
        any left over (a parent loop has no such item)."""
        def key(i):
            return (self.levels.level(self.nodes[i].type), i)

        seen: set = set()
        rows: list = []
        roots = sorted((i for i in self.shown if self.nodes[i].parent not in self.shown), key=key)
        for wid in roots + sorted(self.shown, key=key):
            if wid not in seen:
                rows += self._rows(wid, 0, seen)
        return rows

    def subtree(self, wid) -> list:
        return self._rows(wid, 0, set())

    def _rows(self, wid, depth, seen) -> list:
        seen.add(wid)
        item = self.nodes[wid]
        kids = [k for k in self.children.get(wid, ()) if k in self.shown]
        tasks = None
        if self.tasks and item.type in self.working:
            folded = []
            for kid in kids:
                if self.nodes[kid].type in self.tasks and kid not in seen:
                    folded += self._rows(kid, depth + 1, seen)
            tasks = Tasks(len(folded), tuple(folded))
        row = TreeRow(
            id=wid, type=item.type, title=item.title, depth=depth, parent_id=item.parent,
            column=item.column, done=item.done, done_half=item.done_half,
            assignee=item.assignee,
            progress=self.progress.get(wid) if item.type in self.upper else None,
            tasks=tasks,
        )
        rows = [row]
        for kid in kids:
            if kid not in seen:
                rows += self._rows(kid, depth + 1, seen)
        return rows


def _label(item: _Item) -> str:
    return f"{item.type} #{item.id}: {item.title}" if item.title else f"{item.type} #{item.id}"


def _columns(rows) -> tuple:
    """The board columns of the rows and their tasks that are not done, once
    each (case aside), sorted."""
    seen: dict = {}

    def add(rows):
        for row in rows:
            if row.column and not row.done:
                seen.setdefault(row.column.lower(), row.column)
            if row.tasks is not None:
                add(row.tasks.rows)

    add(rows)
    return tuple(seen[k] for k in sorted(seen))
