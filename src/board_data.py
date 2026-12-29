"""The Board's data (spec next-ui-build-7 D2): its tabs, a tab's columns and
cards, the Done zone, a card's open children and parent, the search with
"Incl. done", and the combined board.

Plain functions over a user's TrackerEngine, with no UI and no FastAPI: the
API's board routes answer them, and NiceGUI's Board (src/pages/board.py)
draws them, so both apps show the same board. They answer frozen dataclasses
(`dataclasses.asdict` makes plain dicts and lists of them).

- **Matched by customer + id** (D2 d): ids repeat across customers, each
  tracker numbering its own, so a card's parent, its open children and the
  search's ancestor chain are looked up by (customer, id), never by id alone.
- **One Done rule** (D2 e, work_tree.is_done, also the Hierarchy's), each
  item by its own customer's tracker: without a process (Jira, the Demo's
  Helpdesk; work_tree.no_process, connected or not) its status category,
  which its fetch keeps as `board_column_done` (so "Won't Do" is done); with
  one (Azure DevOps) its state's category is Completed (process.categories),
  `board_column_done` only marking a split column's Done half; the done names
  (work_tree.DONE_TOKENS), the column's or else the state's, count only where
  neither is known. Done and removed items leave the columns, and a done item
  is no open child; "Incl. done" with a search brings the done ones back
  into the columns.
- **A tab's Done column**, the Done zone's drop target, is the column its
  done items sit in (the one most of them do). Where none sits in a column,
  the names are the fallback: a column whose name reads as a done state of
  the type, by the same rule (its process's Completed state, else the done
  names). A done column called "Released" therefore works. The Done zone
  counts the tab's done items of the type and holds the `limit`
  (DONE_COLUMN_LIMIT) most recently changed; without a Done column it is
  empty.
- **A tab's columns:** on the task level its type's states, Removed left out
  (no board there: a move changes the state, `Tab.moves_state`); otherwise
  the board's columns as its tracker gave them (TrackerEngine.columns_cache),
  else the ones its cached items sit in. Every column seen earlier stays,
  per engine (one per user) and in memory, and never goes; the done columns
  go last. A column is `split` where the tracker splits it into a Doing and a
  Done half (TrackerEngine.split_columns), a card's `done_half` telling which.
- **The combined board:** every customer's and project's items on one level
  (Epics, Features…, "Working items", "Tasks": TrackerEngine.item_levels), in
  To do and In progress by their state category (process.combined_column);
  its Done zone, the drop target DONE_COLUMN, holds the level's done items.
- **The search** (`q`, case aside) runs over each card's title, assignee,
  state, board column, description, "#<id>" and its ancestors' "#<id>
  <title>"; "Incl. done" (`done`) counts only with a search. The Done zone is
  never searched.
- **Priority** is None where the item has none (NaN included): no dot.
- **A card's changed time** is its cached `changed_date` as an aware UTC
  moment (the data layer hands it out in UTC without an offset), None where
  the copy has none: "Recently completed" ends each row with it. The routes
  give it in the user's zone.
"""

import threading
import weakref
from collections import Counter
from dataclasses import dataclass
from datetime import datetime

import pandas as pd

from .trackers.base import DEFAULT_TYPE_HIERARCHY, WORK_ITEM_COLUMNS, board_key
from .trackers.process import (COMBINED_COLUMNS, REMOVED, WORKING_LEVEL, categories,
                               combined_column, guess_category, is_open)
from .work_tree import done_flags, is_done, no_process

# The Done zone's most recently changed items.
DONE_COLUMN_LIMIT = 10

# The combined board's Done column, shown with "Incl. done" and a search, and
# its Done zone's drop target: a drop there sets the first Completed state.
DONE_COLUMN = "Done"

# The column of a card that sits in none.
UNASSIGNED_COLUMN = "— Unassigned —"

# The fields the search looks in, besides "#<id>" and the ancestors.
_SEARCHED = ("title", "assigned_to", "state", "board_column", "description")


@dataclass(frozen=True)
class Tab:
    """One Board tab: a customer, or one of a customer's several tracker
    projects (TrackerEngine.boards)."""

    key: str
    """"Customer", or "Customer · Project" where the customer has several."""
    label: str
    """As NiceGUI's tab reads: the key."""
    customer: str
    project: str | None
    """None for a customer with one tracker project."""
    customer_id: int | None
    """From the customers rows passed in; None where they lack it."""
    color: str | None
    """The customer's colour, from the customers rows passed in."""
    tracker: str | None
    """The name of the customer's tracker row (TrackerEngine.tracker_name)."""
    connected: bool
    types: tuple
    """Its work-item types, leaf first: the task level first."""
    preferred_type: str
    """The type it opens on: its working level's."""
    moves_state: tuple
    """The task level's types: a move there changes the state, elsewhere the
    board column."""


@dataclass(frozen=True)
class Parent:
    id: int
    type: str
    title: str


@dataclass(frozen=True)
class Child:
    """An open child of a card (not started or in progress, never Resolved:
    process.is_open; and not done by the one Done rule, so never a Jira
    "Won't Do")."""

    id: int
    type: str
    title: str
    state: str


@dataclass(frozen=True)
class ChildLevel:
    """The level below a card's type in its own project: its name ("Tasks")
    and default type ("Task")."""

    name: str
    type: str


@dataclass(frozen=True)
class Card:
    """One work item on the board."""

    customer: str
    customer_id: int | None
    project: str | None
    """Its tracker project; None for an item cached without one."""
    board: str
    """Its board's label: the customer, or "Customer · Project" (as the tabs)."""
    id: int
    type: str
    title: str
    state: str
    column: str | None
    """Its board column; None without one (the task level)."""
    done_half: bool
    """It sits in its split column's Done half: never on a tracker without a
    process (Jira), whose `board_column_done` is its status category."""
    priority: int | None
    """None when it has none: no dot."""
    assignee: str | None
    parent: Parent | None
    """Its parent among the customer's cached items, or None."""
    children: tuple = ()
    """Its open children (Child) among the customer's items, by id."""
    child_level: ChildLevel | None = None
    """The level below its type; None on the lowest one."""
    changed: datetime | None = None
    """When it last changed, from WorkTimer's copy (`changed_date`), aware and
    in UTC; None when the copy has none."""


@dataclass(frozen=True)
class Column:
    name: str
    split: bool
    """Split into a Doing and a Done half."""
    cards: tuple


@dataclass(frozen=True)
class DoneZone:
    column: str | None
    """The drop target; None when the board has no Done column."""
    count: int
    """The board's done items (on the combined board: the level's)."""
    recent: tuple
    """The most recently changed of them, newest first (Card)."""


@dataclass(frozen=True)
class BoardItems:
    columns: tuple
    """Column in board order."""
    done: DoneZone


NO_DONE_ZONE = DoneZone(None, 0, ())
EMPTY = BoardItems((), NO_DONE_ZONE)


# ── the tabs and their levels ───────────────────────────────────────────────


def boards(engine, customers=None) -> list:
    """The Board's tabs (Tab), as TrackerEngine.boards() orders them.
    `customers`: the customers rows (customer_id, customer_name, color), a
    frame or mappings."""
    if engine is None:
        return []
    info = _customer_info(customers)
    return [_tab(engine, key, customer, project, info)
            for key, customer, project in engine.boards()]


def find_tab(engine, key, customers=None) -> Tab | None:
    """The tab `key`, or None when there is no such tab."""
    return next((tab for tab in boards(engine, customers) if tab.key == key), None)


def tab_types(engine, customer=None, project=None) -> tuple:
    """A tab's work-item types, leaf first, the task level first (the type
    chips' order): its own tracker project's levels, or its cached ones when
    it is not connected (TrackerEngine.levels)."""
    if engine is None:
        return tuple(reversed(DEFAULT_TYPE_HIERARCHY))
    return tuple(t for level in reversed(engine.levels(customer, project)) for t in level)


def moves_state(engine, customer, project=None) -> tuple:
    """The types whose moves change the state (the task level's): their
    columns are their states."""
    if engine is None:
        return ()
    return tuple(engine.task_types(customer, project) or ())


def combined_levels(engine) -> tuple:
    """The combined board's level chips, root → leaf
    (TrackerEngine.combined_levels)."""
    return engine.combined_levels() if engine is not None else (WORKING_LEVEL,)


def child_level(engine, customer, project, wtype) -> ChildLevel | None:
    """The level below `wtype` in the customer's tracker project: its process's
    next level, or for a tracker without one, the next type named as its
    board would be (Story → "Stories"). None on the lowest level."""
    if engine is None:
        return None
    process = engine.process(customer, project)
    if process is not None:
        levels = [(level.name, level.types) for level in process.levels]
    else:
        levels = [(_plural(level[0]), level) for level in engine.levels(customer, project)
                  if level]
    at = next((i for i, (_, types) in enumerate(levels) if wtype in types), None)
    if at is None or at + 1 >= len(levels):
        return None
    name, types = levels[at + 1]
    return ChildLevel(name, types[0])


# ── one tab's items ─────────────────────────────────────────────────────────


def tab_items(engine, key, wtype, q: str = "", done: bool = False, customers=None,
              limit: int = DONE_COLUMN_LIMIT) -> BoardItems:
    """One tab's board for the type `wtype`: its columns with the cards the
    search `q` finds (done ones too with `done` and a search), and its Done
    zone. LookupError when there is no tab `key`."""
    scope = _scope(engine, key)
    if scope is None:
        raise LookupError(f"No board tab {key!r}")
    customer, project = scope
    df = _frame(engine)
    rows = df[engine.project_mask(df, customer, project) & (df["type"] == wtype)]
    by_state = wtype in moves_state(engine, customer, project)
    index = _Index(engine, df, customers)
    items = _rows(engine, rows, "state" if by_state else "board_column")

    order = _column_order(engine, key, customer, project, wtype, items, by_state)
    canon = {c.lower(): c for c in order}
    for item in items:
        item.place = _canonical(item.raw_column, canon)

    on_board = set(order)
    done_at = Counter(i.place for i in items if i.done and i.place in on_board)
    open_at = {i.place for i in items if not i.done and not i.removed}
    if done_at:
        done_columns = [c for c in order if done_at[c] and c not in open_at]
        target = max((c for c in order if done_at[c]), key=done_at.__getitem__)
    else:
        done_columns = [c for c in order if c not in open_at
                        and _named_done(engine, customer, project, wtype, c)]
        target = done_columns[0] if done_columns else None
    hidden = set(done_columns)
    order = [c for c in order if c not in hidden] + [c for c in order if c in hidden]

    show_done = bool(done) and bool(_query(q))
    found = _matches(items, index, q)
    columns: dict = {c: [] for c in order if show_done or c not in hidden}
    for item, hit in zip(items, found):
        if hit and not item.removed and (show_done or not item.done):
            columns.setdefault(item.place, []).append(index.card(item.record))

    split = set() if by_state else {c.lower() for c in _split_columns(engine, customer,
                                                                       project, wtype)}
    zone = (_done_zone(target, [i for i in items if i.done], index, limit)
            if target is not None else NO_DONE_ZONE)
    return BoardItems(
        columns=tuple(Column(name, name.lower() in split, tuple(cards))
                      for name, cards in columns.items()),
        done=zone,
    )


# ── the combined board ──────────────────────────────────────────────────────


def combined_items(engine, level, q: str = "", done: bool = False, customers=None,
                   limit: int = DONE_COLUMN_LIMIT) -> BoardItems:
    """The combined board on `level` (a combined_levels chip): every board's
    items of that level in To do and In progress, the ones the search `q`
    finds (with `done` and a search, the done ones in a Done column), and its
    Done zone, the level's done items."""
    if engine is None:
        return EMPTY
    df = _frame(engine)
    rows = df[engine.item_levels(df) == level] if not df.empty else df
    index = _Index(engine, df, customers)
    items = _rows(engine, rows, "state")

    show_done = bool(done) and bool(_query(q))
    columns: dict = {c: [] for c in COMBINED_COLUMNS}
    if show_done:
        columns[DONE_COLUMN] = []
    for item, hit in zip(items, _matches(items, index, q)):
        if not hit:
            continue
        if item.done:
            if show_done:
                columns[DONE_COLUMN].append(index.card(item.record))
            continue
        column = combined_column(item.record.get("state"), item.category)
        if column is not None:
            columns.setdefault(column, []).append(index.card(item.record))

    return BoardItems(
        columns=tuple(Column(name, False, tuple(cards)) for name, cards in columns.items()),
        done=_done_zone(DONE_COLUMN, [i for i in items if i.done], index, limit),
    )


# ── one card ────────────────────────────────────────────────────────────────


def card(engine, customer, item_id, customers=None) -> Card | None:
    """The card of the customer's item `item_id`, or None when its cache
    holds no such item."""
    record = cached_row(engine, customer, item_id)
    if record is None:
        return None
    return _Index(engine, _frame(engine), customers).card(record)


def cached_row(engine, customer, item_id) -> dict | None:
    """The cached row of the customer's item `item_id` (matched by customer +
    id), or None."""
    wid = _number(item_id)
    df = getattr(engine, "df", None)
    if wid is None or df is None or df.empty:
        return None
    hit = df[(df["customer_name"] == customer) & (df["id"] == wid)]
    return hit.iloc[0].to_dict() if not hit.empty else None


# ── internals ───────────────────────────────────────────────────────────────


# Columns seen earlier: {engine: {(tab key, type): [columns]}}, one engine per
# user; they never shrink while the engine lives.
_SEEN: "weakref.WeakKeyDictionary" = weakref.WeakKeyDictionary()
_SEEN_LOCK = threading.Lock()


def _seen(engine) -> dict:
    try:
        return _SEEN.setdefault(engine, {})
    except TypeError:  # an engine that takes no weak reference: nothing kept
        return {}


def _frame(engine) -> pd.DataFrame:
    df = getattr(engine, "df", None)
    return df if df is not None else pd.DataFrame(columns=WORK_ITEM_COLUMNS)


def _scope(engine, key) -> tuple | None:
    if engine is None or key is None:
        return None
    return next(((c, p) for k, c, p in engine.boards() if k == key), None)


def _tab(engine, key, customer, project, info) -> Tab:
    customer_id, color = info.get(customer, (None, None))
    return Tab(
        key=key, label=key, customer=customer, project=project, customer_id=customer_id,
        color=color, tracker=engine.tracker_name(customer),
        connected=bool(engine.connected(customer)),
        types=tab_types(engine, customer, project),
        preferred_type=engine.preferred_type(customer, project),
        moves_state=moves_state(engine, customer, project),
    )


def _customer_info(customers) -> dict:
    """{customer name: (its id, its colour)} of the customers rows."""
    if customers is None:
        return {}
    records = customers.to_dict("records") if isinstance(customers, pd.DataFrame) else customers
    info = {}
    for row in records:
        name = _text(row.get("customer_name"))
        if name:
            info[name] = (_number(row.get("customer_id")), _text(row.get("color")) or None)
    return info


class _Row:
    """A cached item, as one board reads it."""

    __slots__ = ("record", "category", "done", "removed", "raw_column", "place")

    def __init__(self, record, category, field, flag=None):
        self.record = record
        self.category = category
        self.done = is_done(record.get("state"), category,
                            _text(record.get("board_column")) or None, flag)
        self.removed = category == REMOVED and not self.done
        self.raw_column = _text(record.get(field))
        self.place = None


def _rows(engine, frame, field) -> list:
    """The frame's items with an id, each with its category and done flag
    (by its customer's tracker: work_tree.done_flags); `field` names its
    column (the state on the task level)."""
    if frame.empty:
        return []
    return [_Row(record, category, field, flag)
            for record, category, flag in zip(frame.to_dict("records"), categories(frame),
                                              done_flags(engine, frame))
            if _number(record.get("id")) is not None]


def _column_order(engine, key, customer, project, wtype, items, by_state) -> list:
    """The tab's columns for `wtype` in board order, the done ones not moved
    yet; once a board column is seen it stays."""
    if by_state:
        process = engine.process(customer, project)
        states = engine.state_options(customer, project, wtype)
        return _dedupe(s for s in states if _category(process, wtype, s) != REMOVED)
    cache = getattr(engine, "columns_cache", None) or {}
    cached = cache.get(key, {}).get(wtype)
    with _SEEN_LOCK:
        seen = _seen(engine)
        known = seen.get((key, wtype), [])
        if cached:
            result = _dedupe([*cached, *known])
        else:
            result = _dedupe([*known, *(i.raw_column for i in items)])
        seen[(key, wtype)] = result
    return list(result)


def _dedupe(columns) -> list:
    """Each column once (case aside, trimmed), empty ones left out."""
    result, seen = [], set()
    for column in columns:
        name = _text(column)
        if name and name.lower() not in seen:
            seen.add(name.lower())
            result.append(name)
    return result


def _canonical(raw, canon: dict) -> str:
    """A card's column as the board names it (case aside); UNASSIGNED_COLUMN
    for none."""
    if not raw:
        return UNASSIGNED_COLUMN
    return canon.get(raw.lower(), raw)


def _category(process, wtype, state):
    return process.category(wtype, state) if process is not None else guess_category(state)


def _named_done(engine, customer, project, wtype, name) -> bool:
    """A column whose name, read as a state of `wtype`, is done."""
    return is_done(name, _category(engine.process(customer, project), wtype, name))


def _split_columns(engine, customer, project, wtype) -> set:
    split = getattr(engine, "split_columns", None)
    return set(split(customer, project, wtype) or ()) if split is not None else set()


def _done_zone(column, done_items, index, limit) -> DoneZone:
    newest = sorted(done_items, key=lambda i: _raw(i.record.get("changed_date")), reverse=True)
    return DoneZone(column, len(done_items),
                    tuple(index.card(i.record) for i in newest[:max(int(limit), 0)]))


def _query(q) -> str:
    return str(q or "").strip().lower()


def _matches(items, index, q) -> list:
    """Whether each item is found by the search `q` (every one without)."""
    query = _query(q)
    if not query:
        return [True] * len(items)
    return [query in index.haystack(item.record) for item in items]


class _Index:
    """Lookups over a user's cached items for one answer, all by (customer,
    id): titles, types and parents for the parent and the ancestor chain, the
    open children; and the board labels and next levels, asked once each."""

    def __init__(self, engine, df, customers):
        self.engine = engine
        self.info = _customer_info(customers)
        self.items: dict = {}
        self.kids: dict = {}
        self._boards: dict = {}
        self._levels: dict = {}
        self._no_process: dict = {}
        if df.empty:
            return
        records = df.to_dict("records")
        for record, category, flag in zip(records, categories(df), done_flags(engine, df)):
            customer, wid = _text(record.get("customer_name")), _number(record.get("id"))
            if wid is None:
                continue
            self.items.setdefault((customer, wid), record)
            pid = _number(record.get("parent_id"))
            state = record.get("state")
            if pid is not None and is_open(state, category) and not is_done(
                    state, category, _text(record.get("board_column")) or None, flag):
                self.kids.setdefault((customer, pid), []).append(Child(
                    wid, _text(record.get("type")), _text(record.get("title")),
                    _text(record.get("state"))))
        for kids in self.kids.values():
            kids.sort(key=lambda c: c.id)

    def parent(self, customer, parent_id) -> Parent | None:
        pid = _number(parent_id)
        record = self.items.get((customer, pid)) if pid is not None else None
        if record is None:
            return None
        return Parent(pid, _text(record.get("type")), _text(record.get("title")))

    def ancestors(self, customer, parent_id) -> str:
        """"#<id> <title>" of each ancestor, parent first."""
        parts, seen = [], set()
        pid = _number(parent_id)
        while pid is not None and pid not in seen:  # a parent loop ends it
            seen.add(pid)
            record = self.items.get((customer, pid)) or {}
            parts.append(f"#{pid} {_raw(record.get('title'))}")
            pid = _number(record.get("parent_id"))
        return " ".join(parts)

    def haystack(self, record) -> str:
        customer = _text(record.get("customer_name"))
        text = " ".join(_raw(record.get(field)) for field in _SEARCHED)
        return (f"{text} #{_number(record.get('id'))} "
                f"{self.ancestors(customer, record.get('parent_id'))}").lower()

    def board(self, customer, project) -> str:
        if (customer, project) not in self._boards:
            projects = self.engine.projects(customer) if self.engine is not None else []
            self._boards[customer, project] = (
                board_key(customer, project or projects[0]) if len(projects) > 1 else customer)
        return self._boards[customer, project]

    def child_level(self, customer, project, wtype) -> ChildLevel | None:
        key = (customer, project, wtype)
        if key not in self._levels:
            self._levels[key] = child_level(self.engine, customer, project, wtype)
        return self._levels[key]

    def no_process(self, customer) -> bool:
        """The customer's tracker has no process (work_tree.no_process)."""
        if customer not in self._no_process:
            self._no_process[customer] = no_process(self.engine, customer)
        return self._no_process[customer]

    def card(self, record) -> Card:
        customer = _text(record.get("customer_name"))
        project = _text(record.get("project")) or None
        wid = _number(record.get("id"))
        wtype = _text(record.get("type"))
        return Card(
            customer=customer,
            customer_id=self.info.get(customer, (None, None))[0],
            project=project,
            board=self.board(customer, project),
            id=wid,
            type=wtype,
            title=_text(record.get("title")),
            state=_text(record.get("state")),
            column=_text(record.get("board_column")) or None,
            done_half=(bool(_number(record.get("board_column_done")))
                       and not self.no_process(customer)),
            priority=_number(record.get("priority")),
            assignee=_text(record.get("assigned_to")) or None,
            parent=self.parent(customer, record.get("parent_id")),
            children=tuple(self.kids.get((customer, wid), ())),
            child_level=self.child_level(customer, project, wtype),
            changed=_moment(record.get("changed_date")),
        )


def _plural(wtype) -> str:
    return wtype[:-1] + "ies" if wtype.endswith("y") else wtype + "s"


def _missing(value) -> bool:
    try:
        return value is None or bool(pd.isna(value))
    except (TypeError, ValueError):  # a list or other container
        return False


def _number(value) -> int | None:
    """A whole number (an id, a priority, a flag); None for None, NaN or
    anything that is no number."""
    if _missing(value):
        return None
    try:
        return int(value)
    except (TypeError, ValueError, OverflowError):
        return None


def _moment(value) -> datetime | None:
    """A cached time as an aware UTC moment: one without an offset is UTC, as
    the data layer hands them out; None for none, NaN or one that is no
    time."""
    if _missing(value) or not _text(value):
        return None
    try:
        moment = pd.to_datetime(value, utc=True)
    except (TypeError, ValueError, OverflowError):
        return None
    return None if pd.isna(moment) else moment.to_pydatetime()


def _raw(value) -> str:
    """A cell as text, "" for None or NaN."""
    return "" if _missing(value) else str(value)


def _text(value) -> str:
    return _raw(value).strip()
