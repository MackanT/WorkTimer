"""Work-item reads and writes both apps share (spec next-ui-build-7 D5, D6):
a card's move, and loading and saving one item.

A plain module over a user's TrackerEngine, with no UI and no FastAPI:
NiceGUI's Board (src/pages/board.py) moves its cards through it, NiceGUI's
update dialog (src/ui/work_item_handlers.py) loads and saves through it, and
the API's work-item routes answer what it answers.

- **The tracker first.** `move` calls the customer's own tracker and writes
  WorkTimer's copy (the cached row, matched by customer + id, and the
  engine's frame) only once the tracker accepted:
  - on a tab, the board column (`move_to_column`; it leaves a split
    column's Done half, so `board_column_done` becomes 0);
  - on the task level, whose columns are its states, the state;
  - on the combined board, `category`'s first state for the item's type in
    its own project's process (TrackerEngine.first_state). On a tracker
    whose column is its own (Azure) the new state moves the card too, so an
    item with a board column (not the task level, which has none) is read
    once more (one call, as `update` reads it) and its board column and Done
    half are written with the state, where they differ from the copy's.
    Where that read fails, the state alone is written, and the message says
    the column follows at the next sync.

  On a tracker whose status is its board column (Jira: no process, the
  capability `distinct_board_column` off) a move is a workflow transition,
  also on the combined board, so a refused one comes back refused: the
  cache then gets the status as both the state and the column, and
  `board_column_done` 1 exactly for a status in the tracker's Done category
  (TrackerEngine.done_statuses, case aside: a "Won't Do" counts, a "Closed"
  outside it does not), as Jira's sync reads it; where the tracker names
  none, from the status's name (guess_category). On Azure a column moves
  the state too (each column maps to one): the copy gets the state the
  tracker answered (move_to_column) with its process's category, and
  `board_column_done` 0; where the tracker tells no state, the state stays
  till the next sync. A state the combined board sets moves the column, as
  above: the copy gets the column and Done half the tracker reports. The
  changed date is never written, as the incremental sync starts from the
  latest one cached (spec D17's Q28, Q32).
- **Refused:** nothing is written, and the message is the tracker's own: its
  text as it is where it names the tracker already (its row's name or its
  kind's, "Azure DevOps", "Jira"), else "<tracker> says “<its text>”" (a rule
  such as "The field Acceptance Criteria must have a value.", and Jira's
  refusal, which lists the statuses the workflow allows). So every refusal
  names the tracker. A text the client leads with "Error: " loses that
  label.
- **Not connected:** "Not connected to <tracker>", and the tracker is not
  called. The tracker is the customer's tracker row's name
  (TrackerEngine.tracker_name), else its connection's kind, else "the
  tracker".
- **Loading one item** (`load`, D6): its type, title, project and parent
  from the cached row (matched by customer + id), and from the tracker's one
  call (get_description) the description as markdown (Azure's HTML
  converted, Jira's ADF text as its client flattens it) and the live state,
  assignee, priority, board column and Done half. The live values that
  differ from the copy are written through to it, as a sync would write
  them, but never the changed date (see above). Not connected, or the call
  failed: the cached values, with `connected` False or the reason in
  `message`.
- **Saving one item** (`update`, D6) sends only the keys it is given (state,
  column, assignee, priority, description): never a board column it was not
  asked to move, so an item in a split column's Done half stays there, and a
  description only when it is one of them. None leaves a field, and "" clears
  the assignee or the description (the trackers' convention, ticket 06).
  - The fields first, in one call (Azure's single PATCH: all or nothing). A
    refusal saves nothing and caches nothing, and answers the tracker's
    message as a move's refusal does.
  - Then the column, through `move`, so its refusal and its cache write are a
    move's. A column the tracker refuses after the fields saved is a failure
    that says so, with the fields cached.
  - A save the tracker accepted with a warning (Jira's refused transition:
    "Updated work item N — The workflow allows no move from …", as jira.py
    words it) succeeds with that warning. The tracker is read once more then,
    so the copy holds what it kept, not what was asked.
  - The copy gets what the tracker accepted: the state (with its category in
    the frame), the assignee and the priority. On a tracker whose status is
    its column (Jira) a new status is the column too, with its Done flag, as
    a move writes them. On one whose column is its own (Azure), where a new
    state moves the card too, the item is read once more (one call, as
    `load` reads it) and its board column and Done half written through;
    they follow at the next sync when that read fails. Otherwise
    `board_column_done` changes only when the column moved. The description
    is not cached here: the data layer keeps the sync's search text of it,
    which the next sync brings.
  - Not connected: "Not connected to <tracker>", and nothing is sent.
- **What an update form offers** (`options`, the API's detail; spec D8):
  - the states of the item's type in its own project (Jira: its statuses),
    the current one among them; not connected, the current one alone (the
    form is read-only then);
  - the board columns its type's cards move between, as the Board shows its
    tab (board_data.tab_items: its columns in board order, then its Done
    column), the current one among them; none on the task level, whose
    states are its columns, and none where the status is the column (Jira);
  - the assignees (`assignee_options`): the customer's from the user's
    contacts list, devops_contacts.yml, read from disk on every call (never a
    tab's copy, which only that tab's reload refreshes) as NiceGUI's forms
    read it (the customer's own list, else the default's; the customer's
    default assignee), then the current assignee.
- **Comments** (`comments`, `add_comment`): the thread as the tracker holds
  it, newest first, each with its author, its time (aware; UTC where the
  tracker gives no offset) and its text as markdown, converted as the update
  dialog converts it (HTML, Azure's, through convert_html_to_markdown, which
  drops scripts and styles; other text as it is). Posting one answers the
  comment as the tracker then holds it: its newest. A refusal answers the
  tracker's message, as a move's does, and with no connection "Not connected
  to <tracker>", nothing sent.
- Blocking calls (the tracker, a state lookup, the data layer) run in worker
  threads; the engine's frame is replaced, not changed in place, so a reader
  in another thread sees the old frame or the new one.
"""

import asyncio
import html
import logging
from dataclasses import dataclass, field
from datetime import datetime, timezone

import pandas as pd
import yaml

from . import board_data, clock
from .config import ConfigDevOpsContacts
from .markdown_utils import convert_html_to_markdown
from .trackers.process import COMBINED_COLUMNS, COMPLETED, guess_category
from .work_tree import no_process

# The tracker's name where the engine knows none.
UNKNOWN_TRACKER = "the tracker"

NOT_A_COLUMN = (f"A card can't be moved to {board_data.UNASSIGNED_COLUMN}: it only holds the "
                "cards that have no column")
"""A move's refusal of board_data.UNASSIGNED_COLUMN (case aside), before the
tracker is called: the Board's placeholder for the cards without a column is
no column of the tracker's (Jira would look for a status by that name)."""

FOLLOWS = " (its board column in WorkTimer's copy follows at the next sync)"
"""What an accepted combined move's message ends with when the item could not
be read again (Azure): the state is written, its board column is not."""

# The label the clients put before the tracker's own text (Azure's
# set_board_column: "Error: <its message>").
_LABELS = ("Error: ",)

# A combined target's column name, for the refusal of a type without one.
_COLUMN_OF = {**{category: name for name, category in COMBINED_COLUMNS.items()},
              COMPLETED: board_data.DONE_COLUMN}

UPDATE_KEYS = ("state", "column", "assignee", "priority", "description")
"""What `update` takes, in the order it names them."""

LABELS = {"state": "State", "column": "Board column", "assignee": "Assigned To",
          "priority": "Priority", "description": "Description"}
"""How a message names each key, as the forms label them."""

# The keys sent as fields (the board column goes through `move`), by the
# Azure names every tracker's update takes.
_TRACKER_FIELDS = {"state": "System.State", "assignee": "System.AssignedTo",
                   "priority": "Microsoft.VSTS.Common.Priority",
                   "description": "System.Description"}

# The keys "" clears (tracker_manager.CLEARABLE_FIELDS).
_CLEARABLE = frozenset({"assignee", "description"})

# The fields an update writes to the cached row, by the names the cache (and
# the trackers' live values) use. The description is not among them: the
# data layer keeps the sync's search text of it.
_CACHED = {"state": "state", "assignee": "assigned_to", "priority": "priority"}

# What puts a save's warnings after its message: jira.py's (and the Demo's
# Helpdesk) "Updated work item N — <warning>; <warning>".
_WARNING = " — "

# The engine frame's state category stays as it is.
_KEEP = object()


@dataclass(frozen=True)
class MoveResult:
    """What a move did."""

    ok: bool
    """The tracker accepted it, or it was there already (nothing to do)."""
    message: str
    """Accepted: "#<id>: <from> → <to>". Refused: the tracker's message,
    naming the tracker, or "Not connected to <tracker>"."""
    fields: dict = field(default_factory=dict)
    """The cached row's fields written (update_devops_item_fields' names);
    empty when nothing was written."""
    connected: bool = True
    """False when it was refused because the tracker is not connected."""
    moved: bool = False
    """The tracker accepted a move that changed something, whether or not
    WorkTimer's copy was then written; False for one to where the item is
    already, a refusal, no connection and the Unassigned column. Tell a move
    by this, never by its message's words."""
    copy_follows: bool = False
    """Moved, but WorkTimer's copy did not take all of it: it was not written,
    or it got the state without the board column (FOLLOWS). The message says
    so; the rest comes with the next sync."""


@dataclass(frozen=True)
class Detail:
    """One work item as the update forms show it (`load`)."""

    customer: str
    id: int
    type: str
    title: str
    project: str | None
    """Its tracker project; None for an item cached without one (Jira)."""
    parent: board_data.Parent | None
    """Its parent among the customer's cached items, or None."""
    state: str
    column: str | None
    """Its board column; None without one (the task level). The status on a
    tracker whose status is its column (Jira)."""
    done_half: bool
    """It sits in its split column's Done half (never on Jira, whose
    `board_column_done` is its status category)."""
    assignee: str | None
    """As the tracker takes it back: Azure's uniqueName where it gives one
    (the contacts list holds those), else the name; None when unassigned."""
    priority: int | None
    description: str
    """Markdown; "" for none."""
    connected: bool = True
    message: str | None = None
    """None when the live values are the tracker's; else why these are the
    cached ones ("Not connected to <tracker>", or the tracker's error)."""


@dataclass(frozen=True)
class UpdateResult:
    """What an update did."""

    ok: bool
    """Everything asked was saved (a warning aside)."""
    message: str
    """Saved: "#<id> updated: <labels>", or the warning. Refused: the
    tracker's message, naming the tracker, or "Not connected to <tracker>"."""
    sent: tuple = ()
    """The keys sent, in calls the tracker answered with success
    (UPDATE_KEYS' order, the column last; a warning says what it did not
    keep); on a refused column move, the fields saved before it."""
    warning: str | None = None
    """The tracker saved, but not all of it, in its words (Jira's refused
    transition)."""
    fields: dict = field(default_factory=dict)
    """The cached row's fields written (update_devops_item_fields' names)."""
    connected: bool = True
    """False when it was refused because the tracker is not connected."""


def tracker_label(engine, customer) -> str:
    """The customer's tracker as the messages name it: its tracker row's name
    ("Granvik DevOps"), else its connection's kind ("Azure DevOps"), else
    UNKNOWN_TRACKER."""
    name = engine.tracker_name(customer) if engine is not None else None
    if not name and engine is not None and engine.connected(customer):
        name = engine.provider_label(customer)
    return name or UNKNOWN_TRACKER


async def move(engine, customer, item_id, column=None, category=None) -> MoveResult:
    """Move the customer's item `item_id` to the board `column` (a tab: its
    board column, or its state on the task level), or, on the combined
    board, to `category`'s first state for its type (a state category:
    process.PROPOSED, IN_PROGRESS or COMPLETED). Its tracker first; WorkTimer's
    copy only once the tracker accepted. A move to where the item is changes
    nothing. A move to board_data.UNASSIGNED_COLUMN, the Board's column of
    the cards without one, is refused (NOT_A_COLUMN) before the tracker is
    called, connected or not, and writes nothing. A combined move on a
    tracker whose column is its own (Azure) reads an item above the task
    level once more and writes its board column and Done half with the
    state (FOLLOWS in the message where that read failed). The result's
    `moved` says the tracker accepted a move that changed something, and
    `copy_follows` that WorkTimer's copy lacks some of it until the next
    sync. ValueError unless exactly one of `column` and `category` is
    given."""
    column = _text(column) or None
    category = _text(category) or None
    if (column is None) == (category is None):
        raise ValueError("A move takes a column or a category")
    if column is not None and column.lower() == board_data.UNASSIGNED_COLUMN.lower():
        return MoveResult(False, NOT_A_COLUMN)
    name = tracker_label(engine, customer)
    if engine is None or not engine.connected(customer):
        return MoveResult(False, f"Not connected to {name}", connected=False)
    row = board_data.cached_row(engine, customer, item_id)
    if row is None:
        return MoveResult(False, f"#{item_id} is not among {customer}'s items from {name}")

    plan = await asyncio.to_thread(_send, engine, customer, row, column, category, name)
    wid, log = int(row["id"]), _log(engine)
    if plan.unchanged:
        return MoveResult(True, f"#{wid} is in {plan.target} already")
    if not plan.ok:
        message = _refusal(engine, customer, name, plan.text, plan.ours)
        log.warning(f"[BOARD] Couldn't move #{wid} ({customer}) from '{plan.source}' to "
                    f"'{plan.target}': {message}")
        return MoveResult(False, message)

    moved = f"#{wid}: {plan.source or board_data.UNASSIGNED_COLUMN} → {plan.target}"
    try:
        await engine.query_engine.function_db(
            "update_devops_item_fields", work_item_id=wid, fields=plan.fields,
            customer_name=customer)
    except Exception as exc:
        log.warning(f"[BOARD] Moved #{wid} ({customer}) in {name}, but WorkTimer's copy was "
                    f"not written: {exc}")
        return MoveResult(True, f"{moved} (WorkTimer's copy follows at the next sync)",
                          moved=True, copy_follows=True)
    _write_frame(engine, customer, wid, plan.fields,
                 plan.category if plan.state_changed else _KEEP)
    log.info(f"[BOARD] #{wid} '{_text(row.get('title'))}' ({customer}): "
             f"'{plan.source}' → '{plan.target}'")
    return MoveResult(True, moved + plan.note, dict(plan.fields), moved=True,
                      copy_follows=bool(plan.note))


async def load(engine, customer, item_id) -> Detail | None:
    """The customer's item `item_id` for an update form: the cached row's
    type, title, project and parent, and the tracker's live values and
    description, which are written through to the copy where they differ.
    None when the customer's cache does not hold the item. Not connected, or
    the tracker's call failed: the cached values (`connected`, `message`)."""
    row = board_data.cached_row(engine, customer, item_id)
    if row is None:
        return None
    name = tracker_label(engine, customer)
    parent = _parent(engine, customer, row.get("parent_id"))
    if not engine.connected(customer):
        return _cached_detail(engine, customer, row, parent, connected=False,
                              message=f"Not connected to {name}")

    read = await asyncio.to_thread(_read, engine, customer, row, parent, name)
    wid = int(row["id"])
    if read.detail is None:
        _log(engine).warning(f"[BOARD] Could not read #{wid} ({customer}) from {name}: "
                             f"{read.error}")
        return _cached_detail(engine, customer, row, parent, connected=True,
                              message=read.error)
    if read.fields:
        await _write_copy(engine, customer, wid, read.fields, read.category)
    return read.detail


async def update(engine, customer, item_id, changes) -> UpdateResult:
    """Save `changes` (UPDATE_KEYS; None leaves a field, "" clears the
    assignee or the description) to the customer's item `item_id`: the
    fields first, then the column through `move`. Only those keys are sent.
    WorkTimer's copy gets what the tracker accepted. ValueError for another
    key, an empty state or column, or a priority that is no number."""
    wanted = _wanted(changes)
    name = tracker_label(engine, customer)
    if engine is None or not engine.connected(customer):
        return UpdateResult(False, f"Not connected to {name}", connected=False)
    row = board_data.cached_row(engine, customer, item_id)
    if row is None:
        return UpdateResult(False, f"#{item_id} is not among {customer}'s items from {name}")
    wid, log = int(row["id"]), _log(engine)
    column = wanted.pop("column", None)
    if not wanted and column is None:
        return UpdateResult(True, f"#{wid}: nothing to update")

    sent, fields, warning, note = (), {}, None, ""
    if wanted:
        saved = await asyncio.to_thread(_save, engine, customer, row, wanted, name)
        if not saved.ok:
            log.warning(f"[BOARD] Couldn't update #{wid} ({customer}): {saved.message}")
            return UpdateResult(False, saved.message)
        sent, warning = tuple(k for k in UPDATE_KEYS if k in wanted), saved.warning
        if saved.fields:
            if await _write_copy(engine, customer, wid, saved.fields, saved.category):
                fields = dict(saved.fields)
            else:
                note = " (WorkTimer's copy follows at the next sync)"
        (log.warning if warning else log.info)(
            f"[BOARD] #{wid} ({customer}) updated in {name}: {_labels(sent)}"
            + (f" — {warning}" if warning else ""))

    if column is not None:
        moved = await move(engine, customer, wid, column=column)
        if not moved.ok:
            if not sent:
                return UpdateResult(False, moved.message, connected=moved.connected)
            return UpdateResult(
                False, f"Saved {_labels(sent)}, but #{wid} was not moved to {column}: "
                       f"{moved.message}", sent, warning, fields)
        sent += ("column",)
        fields.update(moved.fields)
    return UpdateResult(True, (warning or f"#{wid} updated: {_labels(sent)}") + note,
                        sent, warning, fields)


# ── what an update form offers ──────────────────────────────────────────────

CONTACTS_FILE = "devops_contacts.yml"
"""The user's contacts list (ConfigLoader.USER_FILES): each customer's
contacts, assignees and default assignee, and the default's."""


@dataclass(frozen=True)
class Options:
    """The choices of an item's update form (`options`)."""

    states: tuple
    """Its type's states, the current one among them."""
    columns: tuple
    """The board columns it can move to, the current one among them; () where
    it has none to choose (the task level, Jira)."""
    assignees: tuple
    """The assignees: the contacts list's, then the current one."""


def assignee_options(loader, customer, current=None) -> tuple:
    """The assignees an update form offers for the customer: its own list in
    the user's contacts list (devops_contacts.yml), else the default's, then
    its default assignee, then `current` (who it is assigned to now), each
    once. Read from disk on every call, so a save in Settings shows at once,
    whichever tab made it; a missing or unreadable file offers `current`
    alone."""
    contacts = _contacts(loader)
    entry = contacts["customers"].get(customer)
    listed = entry["assignees"] if entry is not None else contacts["default"]["assignees"]
    default = entry["default_assignee"] if entry is not None else None
    return tuple(_unique([*listed, default, current]))


def options(engine, loader, detail: Detail) -> Options:
    """What the update form of `detail` (load's) offers: its type's states,
    its board columns and the assignees. May make one blocking call (Jira's
    statuses, on a cache miss): run it in a worker thread."""
    customer, project, wtype = detail.customer, detail.project, detail.type
    if detail.connected and engine is not None and engine.connected(customer):
        states = engine.state_options(customer, project, wtype)
    else:  # read-only: the copy's state alone
        states = []
    return Options(
        states=tuple(_unique([*states, detail.state])),
        columns=board_columns(engine, customer, project, wtype, detail.column),
        assignees=assignee_options(loader, customer, detail.assignee))


def board_columns(engine, customer, project, wtype, current=None) -> tuple:
    """The board columns `wtype`'s cards move between in the customer's
    tracker `project`: its tab's columns as the Board shows them (in board
    order, then its Done column), then `current` where they lack it. () on
    the task level, whose states are its columns, and on a tracker whose
    status is its column (Jira, connected or not)."""
    if engine is None or wtype in board_data.moves_state(engine, customer, project):
        return ()
    if _status_is_column(engine, customer):
        return ()
    names = []
    key = _tab_key(engine, customer, project)
    try:
        board = board_data.tab_items(engine, key, wtype) if key is not None else None
    except LookupError:  # the tab went meanwhile (a sync replaced the items)
        board = None
    if board is not None:
        names = [c.name for c in board.columns if c.name != board_data.UNASSIGNED_COLUMN]
        names.append(board.done.column)
    return tuple(_unique([*names, current]))


# ── comments ────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Comment:
    """One comment on a work item, as its tracker holds it."""

    author: str | None
    """Who wrote it, as the tracker names them; None when it names nobody."""
    created: datetime | None
    """When, aware (UTC where the tracker gives no offset); None when the
    tracker gives no time it can be read as."""
    text: str
    """Markdown: HTML (Azure's) converted as the update dialog converts it."""


@dataclass(frozen=True)
class Thread:
    """A work item's comments (`comments`)."""

    ok: bool
    comments: tuple = ()
    """Comment, newest first."""
    message: str | None = None
    """Why there are none to show: "Not connected to <tracker>", or the
    tracker's error, naming it."""
    connected: bool = True


@dataclass(frozen=True)
class Posted:
    """What posting a comment did (`add_comment`)."""

    ok: bool
    message: str
    """Posted: "Comment added". Refused: the tracker's message, naming the
    tracker, or "Not connected to <tracker>"."""
    comment: Comment | None = None
    """The comment posted, as the tracker then holds it (its newest one); the
    text as sent, from now, by nobody named, when it can't be read back."""
    connected: bool = True
    """False when it was refused because the tracker is not connected."""


COMMENT_ADDED = "Comment added"


async def comments(engine, customer, item_id) -> Thread | None:
    """The comments on the customer's item `item_id`, newest first, from its
    tracker. None when the customer's cache does not hold the item. Not
    connected, or the tracker's call failed: not ok, with the reason."""
    row = board_data.cached_row(engine, customer, item_id)
    if row is None:
        return None
    name = tracker_label(engine, customer)
    if not engine.connected(customer):
        return Thread(False, message=f"Not connected to {name}", connected=False)
    thread = await asyncio.to_thread(_thread, engine, customer, int(row["id"]), name)
    if not thread.ok:
        _log(engine).warning(f"[BOARD] Could not read the comments on #{int(row['id'])} "
                             f"({customer}): {thread.message}")
    return thread


async def add_comment(engine, customer, item_id, text) -> Posted:
    """Post the comment `text` (spaces around it dropped) to the customer's
    item `item_id`, on its tracker, and answer it as the tracker then holds
    it. ValueError for an empty one."""
    text = str(text or "").strip()
    if not text:
        raise ValueError("A comment can't be empty")
    name = tracker_label(engine, customer)
    if engine is None or not engine.connected(customer):
        return Posted(False, f"Not connected to {name}", connected=False)
    row = board_data.cached_row(engine, customer, item_id)
    if row is None:
        return Posted(False, f"#{item_id} is not among {customer}'s items from {name}")
    wid, log = int(row["id"]), _log(engine)
    try:
        ok, answer = await asyncio.to_thread(engine.manager.save_comment, customer, text, wid)
    except Exception as exc:
        ok, answer, ours = False, f"Could not reach {name}: {exc}", True
    else:
        ours = False
    if not ok:
        message = _refusal(engine, customer, name, answer, ours, "the comment")
        log.warning(f"[BOARD] Couldn't comment on #{wid} ({customer}): {message}")
        return Posted(False, message)
    log.info(f"[BOARD] Commented on #{wid} ({customer}) in {name}")
    thread = await asyncio.to_thread(_thread, engine, customer, wid, name)
    if thread.ok and thread.comments:
        return Posted(True, COMMENT_ADDED, thread.comments[0])
    return Posted(True, COMMENT_ADDED, Comment(None, clock.now_utc().replace(microsecond=0),
                                                _comment_text(text)))


# ── internals ───────────────────────────────────────────────────────────────


@dataclass
class _Plan:
    """A move as the tracker answered it."""

    source: str
    target: str
    ok: bool = False
    text: str = ""
    """The tracker's answer (a refusal's text)."""
    ours: bool = False
    """The text is WorkTimer's, not the tracker's: never "<tracker> says"."""
    unchanged: bool = False
    fields: dict = field(default_factory=dict)
    """The cached row's fields to write once accepted."""
    state_changed: bool = False
    category: str | None = None
    """The new state's category, when the state changed."""
    note: str = ""
    """What the accepted move's message ends with (FOLLOWS, or nothing)."""


def _send(engine, customer, row, column, category, name) -> _Plan:
    """Decide the move of the cached `row` and send it to the tracker. Runs in
    a worker thread: the state lookup and the tracker calls may block."""
    wid, wtype = int(row["id"]), _text(row.get("type"))
    project = _text(row.get("project")) or None
    state = _text(row.get("state"))
    # The status is the board column (Jira): a move is a workflow transition.
    transition = not engine.capabilities(customer).distinct_board_column
    manager = engine.manager

    if category is not None:  # the combined board
        target = engine.first_state(customer, project, wtype, category)
        if not target:
            label = _COLUMN_OF.get(category, category)
            return _Plan(state, label, text=f"{_capital(name)} has no {label} state for a "
                                            f"{wtype}", ours=True)
        plan = _Plan(state, target, state_changed=True, category=category)
        if target == state:
            plan.unchanged = True
        elif transition:
            plan.fields = _status_fields(target, _done_flag(engine, customer, target))
            _call(plan, manager.set_board_column, customer, wid, target, name)
        else:
            plan.fields = {"state": target}
            _call(plan, manager.update_work_item_fields, customer, wid,
                  {"System.State": target}, name)
            # Azure: the new state moved the card too, where it has a board
            # column (the task level has none, so it is not read again).
            if plan.ok and wtype not in board_data.moves_state(engine, customer, project):
                live = _live(engine, customer, wid, name, "moved to a new state",
                             "its board column")
                if live is None:
                    plan.note = FOLLOWS
                else:
                    plan.fields.update(_board_fields(row, live))
        return plan

    if wtype in board_data.moves_state(engine, customer, project):  # the task level
        plan = _Plan(state, column, state_changed=True,
                     category=_category(engine, customer, project, wtype, column))
        if column == state:
            plan.unchanged = True
        else:
            plan.fields = {"state": column}
            _call(plan, manager.update_work_item_fields, customer, wid,
                  {"System.State": column}, name)
        return plan

    plan = _Plan(_text(row.get("board_column")), column)
    if column == plan.source:
        plan.unchanged = True
        return plan
    # The column move, and the state the tracker says it gave the item.
    moved_to = _call(plan, manager.move_to_column, customer, wid, column, name)
    if not plan.ok:
        return plan
    if transition:  # the status is the column: the tracker's, else the one asked
        status = moved_to or column
        plan.state_changed = True
        plan.category = _category(engine, customer, project, wtype, status)
        plan.fields = _status_fields(status, _done_flag(engine, customer, status))
    elif moved_to:  # Azure: the column's state, with its process's category
        plan.state_changed = True
        plan.category = _category(engine, customer, project, wtype, moved_to)
        plan.fields = {"state": moved_to, "board_column": column, "board_column_done": 0}
    else:  # no state told: it stays till the next sync
        plan.fields = {"board_column": column, "board_column_done": 0}
    return plan


def _call(plan, method, customer, wid, value, name) -> str | None:
    """The tracker's answer into `plan`; an exception is a refusal that says
    so, in WorkTimer's words. Answers the state the tracker told with an
    accepted move (move_to_column's third value), else None."""
    try:
        answer = method(customer, wid, value)
    except Exception as exc:
        plan.ok, plan.text, plan.ours = False, f"Could not reach {name}: {exc}", True
        return None
    ok, text = answer[0], answer[1]
    plan.ok, plan.text = bool(ok), _text(text)
    told = answer[2] if len(answer) > 2 else None
    return (_text(told) or None) if plan.ok else None


def _status_fields(status, done) -> dict:
    """The cached fields of a status that is its board column (Jira): both,
    and its Done flag (`done`, _done_flag's), as Jira's sync sets it."""
    return {"state": status, "board_column": status, "board_column_done": int(bool(done))}


def _done_flag(engine, customer, status) -> int:
    """`board_column_done` for `status` on a tracker whose status is its
    column (no process: Jira, the Demo's Helpdesk), as its sync reads the
    status category: 1 exactly when the tracker names it among its Done
    category's statuses (TrackerEngine.done_statuses, case aside), else 0;
    where it names none, from the status's name (guess_category). May make
    one blocking call (Jira's statuses, on a cache miss)."""
    done = engine.done_statuses(customer)
    if done is None:
        return int(guess_category(status) == COMPLETED)
    return int(_text(status).lower() in {_text(s).lower() for s in done})


def _category(engine, customer, project, wtype, state) -> str | None:
    """`state`'s category for `wtype`: its project's process's, else guessed
    from its name (a tracker without a process)."""
    process = engine.process(customer, project)
    return process.category(wtype, state) if process is not None else guess_category(state)


def _refusal(engine, customer, name, text, ours, what="the move") -> str:
    """The tracker's refusal (of `what`) as a move or an update answers it:
    naming the tracker."""
    text = _text(text)
    for label in _LABELS:
        if text.startswith(label) and not ours:
            text = text[len(label):].strip()
    if not text:
        return f"{_capital(name)} refused {what}"
    if ours or _names_tracker(engine, customer, name, text):
        return text
    return f"{_capital(name)} says “{text}”"


def _names_tracker(engine, customer, name, text) -> bool:
    """The text names the tracker: its row's name or its kind's."""
    names = {name, engine.provider_label(customer)} - {UNKNOWN_TRACKER}
    low = text.lower()
    return any(n and n.lower() in low for n in names)


def _write_frame(engine, customer, wid, fields, category=_KEEP) -> None:
    """The cached `fields` into the engine's frame: a new frame with the
    item's row changed, and the new state's `category` where the frame keeps
    one (_KEEP: the state did not change)."""
    df = getattr(engine, "df", None)
    if df is None or df.empty:
        return
    mask = (df["customer_name"] == customer) & (df["id"] == wid)
    if not mask.any():
        return
    df = df.copy()
    for key, value in fields.items():
        if key in df.columns:
            df.loc[mask, key] = value
    if category is not _KEEP and "state_category" in df.columns:
        df.loc[mask, "state_category"] = category
    engine.df = df


async def _write_copy(engine, customer, wid, fields, category=_KEEP) -> bool:
    """`fields` into WorkTimer's copy: the cached row (matched by customer +
    id), then the engine's frame. False, logged, when the data layer failed:
    the next sync brings them."""
    try:
        await engine.query_engine.function_db(
            "update_devops_item_fields", work_item_id=wid, fields=fields,
            customer_name=customer)
    except Exception as exc:
        _log(engine).warning(f"[BOARD] WorkTimer's copy of #{wid} ({customer}) was not "
                             f"written: {exc}")
        return False
    _write_frame(engine, customer, wid, fields, category)
    return True


# ── load and update's internals ─────────────────────────────────────────────


@dataclass
class _Read:
    """The tracker's answer to `load`."""

    detail: Detail | None = None
    error: str = ""
    fields: dict = field(default_factory=dict)
    """The cached row's fields that differ from the live values."""
    category: object = _KEEP


@dataclass
class _Saved:
    """The tracker's answer to an update's fields."""

    ok: bool
    message: str
    warning: str | None = None
    fields: dict = field(default_factory=dict)
    """The cached row's fields to write: what the tracker accepted."""
    category: object = _KEEP


def _wanted(changes) -> dict:
    """The keys an update sends, from `changes`: None (or a key left out)
    leaves a field, "" clears the assignee or the description. ValueError
    for another key, an empty state or column, or a priority that is no
    number."""
    changes = dict(changes or {})
    unknown = sorted(set(changes) - set(UPDATE_KEYS))
    if unknown:
        raise ValueError(f"An update takes {', '.join(UPDATE_KEYS)}, not {', '.join(unknown)}")
    wanted = {}
    for key in UPDATE_KEYS:
        value = changes.get(key)
        if value is None:
            continue
        if key == "priority":
            try:
                wanted[key] = int(value)
            except (TypeError, ValueError, OverflowError):
                raise ValueError(f"The priority must be a number, not {value!r}") from None
            continue
        text = str(value) if key == "description" else str(value).strip()
        if not text and key not in _CLEARABLE:
            raise ValueError(f"The {LABELS[key].lower()} can't be cleared")
        wanted[key] = text
    return wanted


def _read(engine, customer, row, parent, name) -> _Read:
    """The live values of the cached `row`'s item, from the tracker's one
    call, and the cached fields they change. Runs in a worker thread: the
    tracker call and the state lookup may block."""
    wid = int(row["id"])
    try:
        ok, raw, _format, live = engine.manager.get_description(customer, wid)
    except Exception as exc:
        return _Read(error=f"Could not reach {name}: {exc}")
    if not ok:
        return _Read(error=_refusal(engine, customer, name, raw, False, "the read"))
    live = live or {}
    # The status is the board column (Jira): no board fields of its own.
    status_column = not engine.capabilities(customer).distinct_board_column
    cached_state = _text(row.get("state"))
    state = _text(live.get("state")) or cached_state
    fields, category = {}, _KEEP
    if state != cached_state:
        category = _category(engine, customer, _text(row.get("project")) or None,
                             _text(row.get("type")), state)
        fields.update(_status_fields(state, _done_flag(engine, customer, state))
                      if status_column else {"state": state})

    column = _text(row.get("board_column"))
    flag = _number(row.get("board_column_done")) or 0
    if status_column:
        column = state
    else:
        board = _board_fields(row, live)
        fields.update(board)
        column = board.get("board_column", column)
        flag = board.get("board_column_done", flag)
    if "assigned_to" in live and _text(live["assigned_to"]) != _text(row.get("assigned_to")):
        fields["assigned_to"] = _text(live["assigned_to"])
    priority = _number(row.get("priority"))
    if "priority" in live and _number(live["priority"]) != priority:
        priority = fields["priority"] = _number(live["priority"])

    detail = Detail(
        customer=customer, id=wid, type=_text(row.get("type")), title=_text(row.get("title")),
        project=_text(row.get("project")) or None, parent=parent, state=state,
        column=column or None, done_half=bool(flag) and not no_process(engine, customer),
        assignee=_assignee(live) if "assigned_to" in live else (
            _text(row.get("assigned_to")) or None),
        priority=priority, description=_markdown(raw))
    return _Read(detail, fields=fields, category=category)


def _save(engine, customer, row, wanted, name) -> _Saved:
    """Send the `wanted` fields (no column) of the cached `row`'s item to
    its tracker in one call, and decide what the copy gets. Runs in a worker
    thread."""
    wid = int(row["id"])
    sent = {_TRACKER_FIELDS[key]: value for key, value in wanted.items()}
    try:
        ok, text = engine.manager.update_work_item_fields(customer, wid, sent, markdown=True)
    except Exception as exc:
        return _Saved(False, f"Could not reach {name}: {exc}")
    text = _text(text)
    if not ok:
        return _Saved(False, _refusal(engine, customer, name, text, False, "the update"))
    warning = text if _WARNING in text else None
    # A new state on a tracker whose column is its own (Azure) moves the card
    # too: read once more for its column, as `load` reads it.
    own_column = engine.capabilities(customer).distinct_board_column
    moves_card = own_column and _text(wanted.get("state")) not in ("", _text(row.get("state")))
    live = None
    if warning is not None:
        live = _live(engine, customer, wid, name, "saved with a warning", "the copy")
    elif moves_card:
        live = _live(engine, customer, wid, name, "saved a new state", "its board column")
    if warning is None:
        accepted = {_CACHED[key]: value for key, value in wanted.items() if key in _CACHED}
    else:  # some of it was not kept: the copy gets what the tracker holds now
        accepted = _kept(live, wanted)
    fields, category = _cache_fields(engine, customer, row, accepted)
    if moves_card and live is not None and "state" in fields:
        fields.update(_board_fields(row, live))
    return _Saved(True, text, warning, fields, category)


def _live(engine, customer, wid, name, done, what) -> dict | None:
    """The item's live values, read once more after a save that `done` says
    (the tracker's one call, as `load` makes it); None, logged, when it
    can't be read: `what` follows at the next sync."""
    try:
        ok, _raw, _format, live = engine.manager.get_description(customer, wid)
    except Exception:
        ok, live = False, None
    if not ok or not isinstance(live, dict):
        _log(engine).warning(f"[BOARD] #{wid} ({customer}) {done}, and {name} could not be "
                             f"read again: {what} follows at the next sync")
        return None
    return live


def _kept(live, wanted) -> dict:
    """After a save with a warning: the wanted fields as the tracker holds
    them now (`live`, _live's), in the cache's names; {} when they could not
    be read (the next sync brings them)."""
    if live is None:
        return {}
    kept = {}
    for key, cached in _CACHED.items():
        if key in wanted and cached in live:
            value = live[cached]
            kept[cached] = _number(value) if key == "priority" else _text(value)
    return kept


def _board_fields(row, live) -> dict:
    """The live board column and Done half of an item whose column is its
    own (Azure), in the cache's names, where they differ from the cached
    `row`'s."""
    fields = {}
    if "board_column" in live and _text(live["board_column"]) != _text(row.get("board_column")):
        fields["board_column"] = _text(live["board_column"])
    if "board_column_done" in live:
        flag = int(bool(live["board_column_done"]))
        if flag != (_number(row.get("board_column_done")) or 0):
            fields["board_column_done"] = flag
    return fields


def _cache_fields(engine, customer, row, accepted) -> tuple:
    """(the cached row's fields, the frame's new state category or _KEEP)
    for the `accepted` values (the cache's names). A state only where it
    changed: on a tracker whose status is its column (Jira) with the column
    and its Done flag, as a move writes them; elsewhere the state, its board
    column read after it (_save)."""
    fields, category = {}, _KEEP
    state = accepted.get("state")
    if state and state != _text(row.get("state")):
        category = _category(engine, customer, _text(row.get("project")) or None,
                             _text(row.get("type")), state)
        if engine.capabilities(customer).distinct_board_column:
            fields["state"] = state
        else:
            fields.update(_status_fields(state, _done_flag(engine, customer, state)))
    for key in ("assigned_to", "priority"):
        if key in accepted:
            fields[key] = accepted[key]
    return fields, category


def _cached_detail(engine, customer, row, parent, connected, message) -> Detail:
    """The cached `row` as a Detail: what `load` gives when the tracker
    can't be asked."""
    return Detail(
        customer=customer, id=int(row["id"]), type=_text(row.get("type")),
        title=_text(row.get("title")), project=_text(row.get("project")) or None,
        parent=parent, state=_text(row.get("state")),
        column=_text(row.get("board_column")) or None,
        done_half=(bool(_number(row.get("board_column_done")))
                   and not no_process(engine, customer)),
        assignee=_text(row.get("assigned_to")) or None,
        priority=_number(row.get("priority")),
        description=_markdown(row.get("description")),
        connected=connected, message=message)


def _parent(engine, customer, parent_id) -> board_data.Parent | None:
    """The item's parent among the customer's cached items (customer + id)."""
    record = board_data.cached_row(engine, customer, parent_id)
    if record is None:
        return None
    return board_data.Parent(int(record["id"]), _text(record.get("type")),
                             _text(record.get("title")))


def _assignee(live) -> str | None:
    """The live assignee as the tracker takes it back: Azure's identity's
    uniqueName (the update dialog's value), else its name; None when
    unassigned."""
    raw = live.get("assigned_to_raw")
    if isinstance(raw, dict):
        return _text(raw.get("uniqueName") or raw.get("displayName")) or None
    return _text(raw) or _text(live.get("assigned_to")) or None


def _markdown(raw) -> str:
    """A description as markdown, as the update dialog has always shown it:
    HTML (Azure's) converted, other text unescaped; "" for none."""
    if not isinstance(raw, str):
        raw = _text(raw)
    text = convert_html_to_markdown(raw) if "<" in raw and ">" in raw else html.unescape(raw)
    return text.replace("\r\n", "\n")


# ── the options' and the comments' internals ────────────────────────────────


def _contacts(loader) -> dict:
    """The user's contacts list as NiceGUI's forms read it (the loader's
    ConfigDevOpsContacts, dumped), straight from their file; empty when it
    is missing, not YAML or not a valid list."""
    try:
        raw = yaml.safe_load(loader.user_path(CONTACTS_FILE).read_text(encoding="utf-8"))
        return ConfigDevOpsContacts(**(raw if isinstance(raw, dict) else {})).model_dump()
    except (OSError, UnicodeDecodeError, yaml.YAMLError, TypeError, ValueError):
        return ConfigDevOpsContacts().model_dump()


def _status_is_column(engine, customer) -> bool:
    """The customer's tracker has no board column of its own: its status is
    the column (Jira, the Demo's Helpdesk), connected or not."""
    if no_process(engine, customer):
        return True
    return engine.connected(customer) and not engine.capabilities(customer).distinct_board_column


def _tab_key(engine, customer, project) -> str | None:
    """The key of the Board tab the customer's items in `project` show on: the
    customer's, or that project's where it has several (an item cached
    without one: the main project's, listed first)."""
    tabs = [(key, p) for key, c, p in engine.boards() if c == customer]
    for key, tab_project in tabs:
        if tab_project is None or tab_project == project:
            return key
    return tabs[0][0] if tabs and not project else None


def _thread(engine, customer, wid, name) -> Thread:
    """The comments on the customer's item `wid`, from its tracker's one call.
    Runs in a worker thread."""
    try:
        ok, data = engine.manager.get_comments(customer, wid)
    except Exception as exc:
        return Thread(False, message=f"Could not reach {name}: {exc}")
    if not ok:
        return Thread(False, message=_refusal(engine, customer, name, data, False, "the read"))
    found = [_comment(c) for c in (data or ()) if isinstance(c, dict)]
    dated = sorted((c for c in found if c.created is not None), key=lambda c: c.created,
                   reverse=True)  # stable: same times keep the tracker's order
    return Thread(True, tuple(dated + [c for c in found if c.created is None]))


def _comment(raw: dict) -> Comment:
    """One comment as a tracker gives it ({author, date, text})."""
    return Comment(_text(raw.get("author")) or None, _moment(raw.get("date")),
                   _comment_text(raw.get("text")))


def _comment_text(raw) -> str:
    """A comment's text as markdown, as the update dialog has always shown
    it: HTML (Azure's) converted, other text as it is."""
    text = raw if isinstance(raw, str) else _text(raw)
    if "<" in text:
        text = convert_html_to_markdown(text)
    return text.replace("\r\n", "\n").strip()


def _moment(value) -> datetime | None:
    """A tracker's time (ISO 8601: Azure's, Jira's "+0100", the Demo's "Z"),
    aware: UTC where it gives no offset. None for none or one that is no
    time."""
    if isinstance(value, datetime):
        moment = value
    else:
        try:
            moment = datetime.fromisoformat(_text(value))
        except ValueError:
            return None
    return moment if moment.tzinfo is not None else moment.replace(tzinfo=timezone.utc)


def _unique(values) -> list:
    """Each value once, in order, as text; empty ones left out."""
    result = []
    for value in values:
        text = _text(value)
        if text and text not in result:
            result.append(text)
    return result


def _labels(keys) -> str:
    return ", ".join(LABELS[key] for key in keys)


def _capital(name) -> str:
    """The tracker's name to start a sentence: UNKNOWN_TRACKER capitalised,
    a tracker row's name as it is."""
    return name[:1].upper() + name[1:] if name == UNKNOWN_TRACKER else name


def _log(engine) -> logging.Logger:
    """The engine's logger: the user's (events.user_logger)."""
    return getattr(engine, "log", None) or logging.getLogger(__name__)


def _number(value) -> int | None:
    """A whole number (a priority, a flag); None for None, NaN or anything
    that is no number."""
    try:
        if value is None or pd.isna(value):
            return None
    except (TypeError, ValueError):
        pass
    try:
        return int(value)
    except (TypeError, ValueError, OverflowError):
        return None


def _text(value) -> str:
    try:
        if value is None or pd.isna(value):
            return ""
    except (TypeError, ValueError):
        pass
    return str(value).strip()
