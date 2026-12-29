"""The Board's API (spec next-ui-build-7 D8, tickets 09 and 10): its tabs,
items and Hierarchy.

GET /api/board answers where the user's trackers are, worked out as GET
/api/tracker/sync does (routes_tracker._sync_state): `none` without a
customer on a tracker; `connecting` while their engine starts, the start
made in the background (core.app.start_tracker_engine_in_background, which
runs tracker_engine_for) and never waited for; `not_connected` within the
pause after a start that did not connect (spec D17's Q31), when nothing
starts, the next answer after it connecting again; else `ready`. Each route
answers 200 with nothing listed while not `ready`. Besides it: whether the
first sync runs with nothing cached (`syncing`), the Board's tabs and the
combined board's levels. A tab carries its customer, colour and tracker
project, its tracker's name, type and connection, its customer's last sync
in the user's zone, its types and whether its moves change the state. The
last sync is when a sync last wrote any of the customer's cached items, the
latest synced_at (ticket 24, spec D17's Q30), not the sync watermark (the
newest change among them, often far older than the sync that cached it),
which stays the incremental sync's starting point.

GET /api/board/items answers one tab's board for a type (`tab`, `type`), or
the combined board on a level (`combined=true`, `level`): its columns with
the cards the search `q` finds, the done ones too with `done` and a search,
and its Done zone. The search and "Incl. done" run here, in board_data, so
the page sends them. An unknown tab, a type the tab doesn't have or an
unknown level is a 404, returned as a JSONResponse. Each card carries when
it last changed (WorkTimer's copy's changed date) in the user's zone, as the
tabs' last sync, which "Recently completed" ends its rows with; POST
/api/work-items/…/move answers its card the same way (routes_work_items).

GET /api/board/tree answers one tab's Hierarchy (`tab`) from src/work_tree.py
(spec D4), the plain module behind NiceGUI's Hierarchy too: its tree as
indented rows, with "N of M done" on the levels above the working one and a
working item's tasks folded, the Focus choices, the default focus and the
board columns in view. Without `focus` it opens on the default focus (the
whole tree when there is none), `focus=0` is the whole tree and any other
the subtree of that shown item; an id that is no shown item of the tab is a
404. `closed` adds the done and removed items.

All three read the user's own tracker engine, the one their NiceGUI tabs
share, through the plain modules NiceGUI's Board and Hierarchy draw
(src/board_data.py, src/work_tree.py), so both apps show the same items.
They list the user's own enabled customers only: a tab or card whose
customer is not among them is left out. While the engine is not ready they
list nothing and say the state. A customer whose tracker is not connected
keeps its tab and cached items (its tree too), with connected false.
"""

from dataclasses import asdict
from datetime import datetime, timezone, tzinfo
from typing import Annotated

import pandas as pd
from fastapi import APIRouter, Query
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from .. import board_data, work_tree
from .deps import ApiUser, CurrentUser
from .models import (
    ApiError,
    BoardCard,
    BoardChild,
    BoardChildLevel,
    BoardColumn,
    BoardDoneZone,
    BoardItems,
    BoardParent,
    BoardTab,
    BoardTabs,
    BoardTree,
    SyncState,
)
from .routes_time import _color as card_color
from .routes_tracker import _sync_state

NO_SUCH_TAB = "No such board tab"
NO_SUCH_TYPE = "No such work-item type on this board"
NO_SUCH_LEVEL = "No such level on the combined board"
NO_SUCH_FOCUS = "No such item to focus on in this tab"

router = APIRouter(tags=["board"])


@router.get("/board", response_model=BoardTabs)
async def board(user: CurrentUser) -> JSONResponse:
    """The Board's tabs and the combined board's levels, once the user's
    trackers are ready. Never waits: while they connect the state is
    connecting, with no tabs, and they are started in the background;
    within a minute after a start that did not connect it is not_connected,
    with no tabs, and nothing is started. syncing says the first sync runs
    with nothing cached yet."""
    state, engine = await _sync_state(user)
    if engine is None:
        return _answer(BoardTabs(state=state, syncing=False, tabs=[], combined_levels=[]))
    customers = await _own_customers(user)
    kinds = _tracker_kinds(await user.call("get_tracker_types"))
    synced = _last_synced(await user.call("get_work_items_last_synced"))
    zone = await user.timezone()
    tabs = [_tab(tab, kinds, synced, zone)
            for tab in board_data.boards(engine, customers) if tab.customer_id is not None]
    return _answer(BoardTabs(
        state=state, syncing=bool(engine.syncing and engine.df is None), tabs=tabs,
        combined_levels=list(board_data.combined_levels(engine))))


@router.get(
    "/board/items",
    response_model=BoardItems,
    responses={404: {"model": ApiError,
                     "description": "No such tab, type on the tab, or combined level"}},
)
async def board_items(
    user: CurrentUser,
    tab: Annotated[str | None, Query(
        description="The tab's key (GET /api/board's tabs), unless combined")] = None,
    wtype: Annotated[str | None, Query(
        alias="type", description="The tab's work-item type to show, one of its types")] = None,
    combined: Annotated[bool, Query(
        description="The combined board, every board's items on one level, instead of a tab")
    ] = False,
    level: Annotated[str | None, Query(
        description="With combined: the level, one of GET /api/board's combined_levels")] = None,
    q: Annotated[str, Query(
        description="The search, case aside: in the title, assignee, state, board column, "
                    "description, \"#<id>\" and the ancestors' \"#<id> <title>\"")] = "",
    done: Annotated[bool, Query(
        description="Incl. done: with a search, the done items show in their column too")
    ] = False,
) -> JSONResponse:
    """One tab's board for a type, or the combined board on a level: the
    columns in board order with the cards the search finds, and the Done
    zone with its 10 most recently changed items. Never waits: while the
    trackers are not ready the state says so and nothing is listed. 404 for
    a tab the user does not have, a type it doesn't have, or a level the
    combined board doesn't have."""
    state, engine = await _sync_state(user)
    zone = await user.timezone()
    if engine is None:
        return _answer(_items(state, board_data.EMPTY, zone))
    customers = await _own_customers(user)
    if combined:
        if level not in board_data.combined_levels(engine):
            return _not_found(NO_SUCH_LEVEL)
        items = board_data.combined_items(engine, level, q, done, customers)
    else:
        found = board_data.find_tab(engine, tab, customers) if tab else None
        if found is None or found.customer_id is None:
            return _not_found(NO_SUCH_TAB)
        if wtype not in found.types:
            return _not_found(NO_SUCH_TYPE)
        items = board_data.tab_items(engine, tab, wtype, q, done, customers)
    return _answer(_items(state, items, zone))


@router.get(
    "/board/tree",
    response_model=BoardTree,
    responses={404: {"model": ApiError,
                     "description": "No such tab, or no such item shown in its tree to focus on"}},
)
async def board_tree(
    user: CurrentUser,
    tab: Annotated[str, Query(description="The tab's key (GET /api/board's tabs)")],
    focus: Annotated[int | None, Query(
        description="The item whose subtree to show: one of the focus_options, or any item "
                    "shown in the tree; 0: the whole tree; left out: the default focus (the "
                    "whole tree when it has none)")
    ] = None,
    closed: Annotated[bool, Query(
        description="Closed: show the done and removed items too")] = False,
) -> JSONResponse:
    """One tab's Hierarchy: its tree as indented rows, the Focus choices,
    the default focus and the board columns in view. Never waits: while the
    trackers are not ready the state says so and nothing is listed. 404 for
    a tab the user does not have, or a focus that is no item shown in its
    tree (a done one while closed is off)."""
    state, engine = await _sync_state(user)
    if engine is None:
        return _answer(_tree(state, work_tree.EMPTY))
    found = board_data.find_tab(engine, tab, await _own_customers(user))
    if found is None or found.customer_id is None:
        return _not_found(NO_SUCH_TAB)
    tree = work_tree.tree(engine, found.customer, found.project, focus=focus, closed=closed)
    if focus is None and tree.default_focus is not None:
        tree = work_tree.tree(engine, found.customer, found.project, focus=tree.default_focus,
                              closed=closed)
    elif focus not in (None, 0) and tree.focus is None:
        return _not_found(NO_SUCH_FOCUS)
    return _answer(_tree(state, tree))


def _answer(model) -> JSONResponse:
    return JSONResponse(jsonable_encoder(model))


def _not_found(detail: str) -> JSONResponse:
    # Returned, not raised: NiceGUI turns a raised 404 into its HTML page.
    return JSONResponse({"detail": detail}, status_code=404)


async def _own_customers(user: ApiUser) -> list[dict]:
    """The user's enabled customers, as board_data reads its customers rows:
    their ids and colours."""
    return [{"customer_id": c.customer_id, "customer_name": c.customer_name, "color": c.color}
            for c in await user.call("get_customer_list") if c.enabled]


def _tracker_kinds(frame: pd.DataFrame) -> dict:
    """{tracker name: its type} of the user's trackers."""
    if frame.empty:
        return {}
    return dict(zip(frame["tracker_name"], frame["itype"]))


def _last_synced(frame: pd.DataFrame) -> dict:
    """{customer name: when a sync last wrote any of its cached items} (UTC,
    ISO); a customer with nothing cached is not in it."""
    if frame.empty:
        return {}
    return {name: stamp for name, stamp in zip(frame["customer_name"], frame["last_synced"])
            if isinstance(stamp, str) and stamp}


def _in_zone(stamp: str | datetime | None, zone: tzinfo) -> datetime | None:
    """A time from the data layer (UTC, without an offset), or a moment, in
    the user's zone."""
    if not stamp:
        return None
    if isinstance(stamp, datetime):
        moment = stamp
    else:
        try:
            moment = datetime.fromisoformat(stamp)
        except ValueError:
            return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(zone).replace(microsecond=0)


def _tab(tab: board_data.Tab, kinds: dict, synced: dict, zone: tzinfo) -> BoardTab:
    return BoardTab(
        key=tab.key, label=tab.label, customer_id=tab.customer_id, customer=tab.customer,
        project=tab.project, color=card_color(tab.color), tracker=tab.tracker,
        kind=kinds.get(tab.tracker), connected=tab.connected,
        last_sync=_in_zone(synced.get(tab.customer), zone), types=list(tab.types),
        preferred_type=tab.preferred_type, moves_state=list(tab.moves_state))


def _tree(state: SyncState, tree: work_tree.Tree) -> BoardTree:
    return BoardTree.model_validate({**asdict(tree), "state": state})


def _items(state: SyncState, items: board_data.BoardItems, zone: tzinfo) -> BoardItems:
    done = items.done
    return BoardItems(
        state=state,
        columns=[BoardColumn(name=c.name, split=c.split, cards=_cards(c.cards, zone))
                 for c in items.columns],
        done=BoardDoneZone(column=done.column, count=done.count,
                           recent=_cards(done.recent, zone)))


def _cards(cards, zone: tzinfo) -> list[BoardCard]:
    """The cards of the user's own customers (a customer_id of theirs)."""
    return [_card(card, zone) for card in cards if card.customer_id is not None]


def _card(card: board_data.Card, zone: tzinfo) -> BoardCard:
    """The card as the API answers it, its changed time in the user's `zone`."""
    parent, level = card.parent, card.child_level
    return BoardCard(
        customer_id=card.customer_id, customer=card.customer, project=card.project,
        board=card.board, id=card.id, type=card.type, title=card.title, state=card.state,
        column=card.column, done_half=card.done_half, priority=card.priority,
        assignee=card.assignee,
        parent=BoardParent(id=parent.id, type=parent.type, title=parent.title)
        if parent is not None else None,
        children=[BoardChild(id=c.id, type=c.type, title=c.title, state=c.state)
                  for c in card.children],
        child_level=BoardChildLevel(name=level.name, type=level.type)
        if level is not None else None,
        changed=_in_zone(card.changed, zone))
