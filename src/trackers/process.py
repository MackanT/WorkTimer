"""A tracker project's work-item process: its levels root → leaf, each with
its board and types, and every type's states with their category.

Azure DevOps reads it per project (Basic, Agile, Scrum, CMMI or a custom
process) from the project's backlog configuration; `AGILE` is the fallback —
what the app assumed before it asked.
"""

from dataclasses import dataclass, field

PROPOSED, IN_PROGRESS, RESOLVED, COMPLETED, REMOVED = (
    "Proposed", "InProgress", "Resolved", "Completed", "Removed")

# A state's category where no process says (offline, or a tracker without
# categories): the state names of Azure's system processes and Jira's.
_GUESSED = {
    "new": PROPOSED, "to do": PROPOSED, "proposed": PROPOSED, "approved": PROPOSED,
    "design": PROPOSED, "active": IN_PROGRESS, "doing": IN_PROGRESS,
    "in progress": IN_PROGRESS, "committed": IN_PROGRESS, "resolved": RESOLVED,
    "closed": COMPLETED, "done": COMPLETED, "removed": REMOVED,
}


def guess_category(state) -> str | None:
    return _GUESSED.get(str(state or "").strip().lower())


def category_of(state, cached=None) -> str | None:
    """A cached item's state category: the one its process gave it, else
    guessed from the state's name."""
    return cached if isinstance(cached, str) else guess_category(state)


def categories(df) -> list:
    """category_of() for each row of a work-item frame."""
    cached = df["state_category"] if "state_category" in df.columns else [None] * len(df)
    return [category_of(s, c) for s, c in zip(df["state"], cached)]


def is_closed(category) -> bool:
    """Finished or removed — hidden where only live work shows."""
    return category in (COMPLETED, REMOVED)


def is_open(state, category) -> bool:
    """Still to work on: not started or in progress (a state of unknown
    category counts too) — except one named Resolved, done in all but name
    (Agile files it under In Progress)."""
    if str(state or "").strip().lower() == "resolved":
        return False
    return category in (None, PROPOSED, IN_PROGRESS)


# The combined Board's columns (6.4.0, D31): the state categories every
# process shares — Done hidden, as on every board.
TO_DO_COLUMN, IN_PROGRESS_COLUMN = "To do", "In progress"
COMBINED_COLUMNS = {TO_DO_COLUMN: PROPOSED, IN_PROGRESS_COLUMN: IN_PROGRESS}


def combined_column(state, category) -> str | None:
    """An item's column on the combined Board: To do when not started, In
    progress once started (a state of unknown category too) — None when it
    is not open (is_open: finished, removed or Resolved)."""
    if not is_open(state, category):
        return None
    return TO_DO_COLUMN if category == PROPOSED else IN_PROGRESS_COLUMN


def first_state(process, wtype, category, options=()) -> str | None:
    """The first state of `category` for `wtype` in workflow order — the
    state a card dropped in that category's column gets. From the process;
    without one (Jira), or where it has no states for the type, the first of
    `options` (the tracker's state names) whose name says that category.
    None when there is none."""
    states = process.states.get(wtype) if process is not None else None
    if states:
        return next((s for s, c in states.items() if c == category), None)
    return next((s for s in options if guess_category(s) == category), None)


@dataclass(frozen=True)
class Level:
    name: str            # the backlog's name, also its board's (e.g. Stories)
    types: tuple         # its work-item types, the default one first
    tasks: bool = False  # the task level: no board — the state is the column


@dataclass(frozen=True)
class Process:
    levels: tuple                               # root → leaf, the task level last
    states: dict = field(default_factory=dict)  # type → {state: category}, workflow order

    @property
    def types(self) -> tuple:
        """Every type above the task level, root → the working level."""
        return tuple(t for lv in self.levels if not lv.tasks for t in lv.types)

    @property
    def task_types(self) -> tuple:
        return tuple(t for lv in self.levels if lv.tasks for t in lv.types)

    @property
    def root_types(self) -> tuple:
        return self.levels[0].types

    @property
    def working_type(self) -> str:
        """The type boards open on: the requirement level's default (User
        Story, Issue, Product Backlog Item, Requirement)."""
        return next(lv for lv in reversed(self.levels) if not lv.tasks).types[0]

    def level_of(self, wtype) -> Level | None:
        return next((lv for lv in self.levels if wtype in lv.types), None)

    def board(self, wtype) -> str | None:
        """The board a type's cards live on — None on the task level."""
        level = self.level_of(wtype)
        return level.name if level and not level.tasks else None

    def state_options(self, wtype=None) -> list:
        """A type's states in workflow order — or every type's, merged."""
        if wtype is not None:
            return list(self.states.get(wtype, {}))
        return list(dict.fromkeys(
            s for t in self.types + self.task_types for s in self.states.get(t, {})))

    def category(self, wtype, state) -> str | None:
        return self.states.get(wtype, {}).get(state) or guess_category(state)

    @property
    def portfolio(self) -> tuple:
        """The levels above the working level, root first (Epics, Features)."""
        above = [lv for lv in self.levels if not lv.tasks]
        return tuple(above[:-1])


# The combined Board's level chips besides the levels above the working one,
# which keep their own names (6.4.0, D37).
WORKING_LEVEL, TASK_LEVEL = "Working items", "Tasks"


def from_types(types, working_type) -> Process:
    """The levels of a tracker without a process (Jira): one per type of its
    hierarchy root → leaf, named as its board would be (Epics, Stories) —
    those below `working_type`, the level people work at, its task level."""
    types = tuple(types)
    cut = types.index(working_type) + 1 if working_type in types else len(types)
    return Process(tuple(
        Level(t[:-1] + "ies" if t.endswith("y") else t + "s", (t,), tasks=i >= cut)
        for i, t in enumerate(types)))


def combined_level(process, wtype) -> str:
    """A type's chip on the combined Board: its level's name above the
    working level (Epics, Features), TASK_LEVEL on the task level, else
    WORKING_LEVEL — the working level, and a type no level lists."""
    level = process.level_of(wtype)
    if level is None:
        return WORKING_LEVEL
    if level.tasks:
        return TASK_LEVEL
    return level.name if level in process.portfolio else WORKING_LEVEL


def combined_levels(processes) -> tuple:
    """The combined Board's chips for `processes`, root → leaf: the levels
    above each one's working level by name — a name once, in the order the
    processes give them (Epics before Features) — then WORKING_LEVEL, then
    TASK_LEVEL where any has a task level."""
    names: list = []
    for process in processes:
        above = [lv.name for lv in process.portfolio]
        for i, name in enumerate(above):
            if name not in names:
                after = [names.index(n) for n in above[i + 1:] if n in names]
                names.insert(min(after, default=len(names)), name)
    tasks = any(lv.tasks for process in processes for lv in process.levels)
    return (*names, WORKING_LEVEL, *((TASK_LEVEL,) if tasks else ()))


_AGILE_STATES = {"New": PROPOSED, "Active": IN_PROGRESS, "Resolved": IN_PROGRESS,
                 "Closed": COMPLETED, "Removed": REMOVED}

AGILE = Process(
    levels=(Level("Epics", ("Epic",)), Level("Features", ("Feature",)),
            Level("Stories", ("User Story",)), Level("Tasks", ("Task",), tasks=True)),
    states={"Epic": _AGILE_STATES, "Feature": _AGILE_STATES, "User Story": _AGILE_STATES,
            "Task": {"New": PROPOSED, "Active": IN_PROGRESS, "Closed": COMPLETED,
                     "Removed": REMOVED}},
)


def from_azure(config, work_item_types) -> Process:
    """A project's process from Azure DevOps: its backlog configuration
    (levels and their boards) and work-item types (states and category)."""

    def level(backlog, tasks=False) -> Level:
        names = [t.name for t in (backlog.work_item_types or [])]
        default = getattr(backlog.default_work_item_type, "name", None)
        if default in names:
            names.insert(0, names.pop(names.index(default)))
        return Level(backlog.name, tuple(names), tasks)

    portfolio = sorted(config.portfolio_backlogs or [], key=lambda b: -(b.rank or 0))
    levels = [level(b) for b in portfolio]
    if config.requirement_backlog:
        levels.append(level(config.requirement_backlog))
    if config.task_backlog:
        levels.append(level(config.task_backlog, tasks=True))
    levels = tuple(lv for lv in levels if lv.types)
    if not any(not lv.tasks for lv in levels):
        raise ValueError("no backlog levels")
    covered = {t for lv in levels for t in lv.types}
    states = {t.name: {s.name: s.category for s in (t.states or [])}
              for t in work_item_types if t.name in covered}
    return Process(levels, states)
