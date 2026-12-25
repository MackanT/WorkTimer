"""Work-item writes both apps share (spec next-ui-build-7 D5): a card's move.

A plain module over a user's TrackerEngine, with no UI and no FastAPI:
NiceGUI's Board (src/pages/board.py) moves its cards through it, and the
API's move route answers what it answers.

- **The tracker first.** `move` calls the customer's own tracker and writes
  WorkTimer's copy (the cached row, matched by customer + id, and the
  engine's frame) only once the tracker accepted:
  - on a tab, the board column (`set_board_column`; it leaves a split
    column's Done half, so `board_column_done` becomes 0);
  - on the task level, whose columns are its states, the state;
  - on the combined board, `category`'s first state for the item's type in
    its own project's process (TrackerEngine.first_state).

  On a tracker whose status is its board column (Jira: no process, the
  capability `distinct_board_column` off) a move is a workflow transition,
  also on the combined board, so a refused one comes back refused: the
  cache then gets the status as both the state and the column, and
  `board_column_done` from the status's category, as Jira's sync reads it.
  On Azure a column move tells nothing of the state the column maps to: the
  next sync brings it. The changed date is never written, as the incremental
  sync starts from the latest one cached.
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
- Blocking calls (the tracker, a state lookup, the data layer) run in worker
  threads; the engine's frame is replaced, not changed in place, so a reader
  in another thread sees the old frame or the new one.
"""

import asyncio
import logging
from dataclasses import dataclass, field

import pandas as pd

from . import board_data
from .trackers.process import COMBINED_COLUMNS, COMPLETED, guess_category

# The tracker's name where the engine knows none.
UNKNOWN_TRACKER = "the tracker"

# The label the clients put before the tracker's own text (Azure's
# set_board_column: "Error: <its message>").
_LABELS = ("Error: ",)

# A combined target's column name, for the refusal of a type without one.
_COLUMN_OF = {**{category: name for name, category in COMBINED_COLUMNS.items()},
              COMPLETED: board_data.DONE_COLUMN}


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
    nothing. ValueError unless exactly one of `column` and `category` is
    given."""
    column = _text(column) or None
    category = _text(category) or None
    if (column is None) == (category is None):
        raise ValueError("A move takes a column or a category")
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
        return MoveResult(True, f"{moved} (WorkTimer's copy follows at the next sync)")
    _write_frame(engine, customer, wid, plan)
    log.info(f"[BOARD] #{wid} '{_text(row.get('title'))}' ({customer}): "
             f"'{plan.source}' → '{plan.target}'")
    return MoveResult(True, moved, dict(plan.fields))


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
            plan.fields = _status_fields(target, category)
            _call(plan, manager.set_board_column, customer, wid, target, name)
        else:
            plan.fields = {"state": target}
            _call(plan, manager.update_work_item_fields, customer, wid,
                  {"System.State": target}, name)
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
    if transition:
        plan.state_changed = True
        plan.category = _category(engine, customer, project, wtype, column)
        plan.fields = _status_fields(column, plan.category)
    else:
        plan.fields = {"board_column": column, "board_column_done": 0}
    _call(plan, manager.set_board_column, customer, wid, column, name)
    return plan


def _call(plan, method, customer, wid, value, name) -> None:
    """The tracker's answer into `plan`; an exception is a refusal that says
    so, in WorkTimer's words."""
    try:
        ok, text = method(customer, wid, value)
    except Exception as exc:
        plan.ok, plan.text, plan.ours = False, f"Could not reach {name}: {exc}", True
        return
    plan.ok, plan.text = bool(ok), _text(text)


def _status_fields(status, category) -> dict:
    """The cached fields of a status that is its board column (Jira): both,
    and the Done flag Jira's sync sets for a status in its Done category."""
    return {"state": status, "board_column": status,
            "board_column_done": int(category == COMPLETED)}


def _category(engine, customer, project, wtype, state) -> str | None:
    """`state`'s category for `wtype`: its project's process's, else guessed
    from its name (a tracker without a process)."""
    process = engine.process(customer, project)
    return process.category(wtype, state) if process is not None else guess_category(state)


def _refusal(engine, customer, name, text, ours) -> str:
    """The tracker's refusal as a move answers it: naming the tracker."""
    text = _text(text)
    for label in _LABELS:
        if text.startswith(label) and not ours:
            text = text[len(label):].strip()
    if not text:
        return f"{_capital(name)} refused the move"
    if ours or _names_tracker(engine, customer, name, text):
        return text
    return f"{_capital(name)} says “{text}”"


def _names_tracker(engine, customer, name, text) -> bool:
    """The text names the tracker: its row's name or its kind's."""
    names = {name, engine.provider_label(customer)} - {UNKNOWN_TRACKER}
    low = text.lower()
    return any(n and n.lower() in low for n in names)


def _write_frame(engine, customer, wid, plan) -> None:
    """The move into the engine's frame: a new frame with the item's row
    changed, its state's category with it where the frame keeps one."""
    df = getattr(engine, "df", None)
    if df is None or df.empty:
        return
    mask = (df["customer_name"] == customer) & (df["id"] == wid)
    if not mask.any():
        return
    df = df.copy()
    for key, value in plan.fields.items():
        if key in df.columns:
            df.loc[mask, key] = value
    if plan.state_changed and "state_category" in df.columns:
        df.loc[mask, "state_category"] = plan.category
    engine.df = df


def _capital(name) -> str:
    """The tracker's name to start a sentence: UNKNOWN_TRACKER capitalised,
    a tracker row's name as it is."""
    return name[:1].upper() + name[1:] if name == UNKNOWN_TRACKER else name


def _log(engine) -> logging.Logger:
    """The engine's logger: the user's (events.user_logger)."""
    return getattr(engine, "log", None) or logging.getLogger(__name__)


def _text(value) -> str:
    try:
        if value is None or pd.isna(value):
            return ""
    except (TypeError, ValueError):
        pass
    return str(value).strip()
