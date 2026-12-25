"""
DevOps Board Page — Kanban view from local cache.

v2 — Live mode:
  A drag-and-drop move, to a column or the Done zone, goes to the card's own
  tracker first and reaches the local cache only once the tracker accepted
  it (src/work_items.py, spec next-ui-build-7 D5): a refused one stays where
  it was, with the tracker's message.
  Card click opens the full update form in a dialog.
  The + button opens the full add form in a dialog.

Combined (6.4.0, D30/D31): one board of every customer's and project's open
items, its columns the state categories To do / In progress; a drop gives a
card the first state of that category in its own project's process. Its chips
are levels (D37): Epics, Features… by name across processes, "Working items"
(each project's working level) and "Tasks"; each card names its type.

What the board shows — the tabs, a tab's types, columns and cards, the Done
zone, a card's children and parent, the search and the combined board — comes
from src/board_data.py (spec next-ui-build-7 D2), as the new app's does: this
page only draws it.
"""

import asyncio
from nicegui import app, context, ui
from .. import board_data, work_items
from ..core.app import API_PAUSE, AppCore, get_tracker_engine, tracker_paused
from ..services.services import CONNECTING, TrackerSyncService
from ..user_paths import pref_key
from .. import helpers
from ..ui.elements import segmented_chips, toolbar, toolbar_group
from ..ui.work_item_forms import open_add_work_item_dialog, open_work_item_dialog
from ..trackers.base import DEFAULT_TYPE_HIERARCHY
from ..trackers.process import (COMBINED_COLUMNS, COMPLETED, WORKING_LEVEL, category_of,
                                combined_column)
from .hierarchy import create_hierarchy_view

# The user's last start of their trackers did not connect (spec next-ui-build-7
# D17's Q31): the new app's Board and Settings › Trackers say the same.
COULD_NOT_CONNECT = ("Could not connect to your trackers. "
                     "Check their tokens under Settings › Trackers.")


_BOARD_CSS = """<style>
/* Cards: rounded, borderless, soft shadow — matches the app's cards and the
   hierarchy nodes. Shadow lifts a little on hover for affordance. */
.board-card { cursor: grab; user-select: none; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35); transition: box-shadow 0.15s ease, transform 0.15s ease; }
.board-card:hover { box-shadow: 0 4px 14px rgba(0, 0, 0, 0.45); transform: translateY(-1px); }
.board-card:active { cursor: grabbing; }
.wt-board-col-hover { outline: 2px dashed rgba(100, 160, 255, 0.65) !important; outline-offset: -3px; }
.board-col { transition: outline 0.1s ease; }
</style>"""


def _sentence(text: str) -> str:
    """`text` ending as a sentence does: a full stop added unless it ends in
    one (or in ! or ?), also inside a closing quote."""
    text = text.strip()
    return text if text.rstrip("”\"'")[-1:] in (".", "!", "?") else f"{text}."


def _moved(result) -> bool:
    """work_items.move's `result` is a move the tracker accepted: its message
    "#<id>: <from> → <to>", also when WorkTimer's copy was not written (no
    fields, the message then saying the copy follows at the next sync) — not
    one to where the item is already ("#<id> is in <column> already"), which
    changes nothing."""
    return result.ok and " → " in result.message


async def board_page():
    """DevOps Board — Kanban view of work items from local cache."""
    core = await AppCore.get_or_initialize()
    DO = core.tracker_engine
    muted = core.theme.get("muted")  # theme muted-text token

    # Inject once per client — SPA re-visits would stack duplicate <style> blocks.
    if not app.storage.client.get("board_css_injected"):
        app.storage.client["board_css_injected"] = True
        ui.add_head_html(_BOARD_CSS)

    # Shared board inline styles from centralized style config
    COLUMNS_ROW_STYLE = helpers.UI_STYLES.get_inline_style("board", "columns_row") or (
        "padding: 0.5rem; width: 100%;"
    )
    # Sizing only — each column/zone is its own ui.card() (like time_tracking's
    # entity_card_shell), so it gets the app's normal card surface/background for free.
    BOARD_COLUMN_STYLE = (
        "flex: 1 1 272px; min-width: 272px; max-width: 420px;"
        "padding: 0.5rem 0.5rem 0.75rem 0.5rem;"
    )
    DONE_ZONE_STYLE = "flex: 0 0 130px; min-width: 130px; padding: 0.5rem;"

    # ── board settings from config ───────────────────────────────────────────────────
    _bsettings = core.ui_config.get("board_settings", {})
    _pc_raw = _bsettings.get("priority_colors", {})
    PRIORITY_COLORS = {int(k): v for k, v in _pc_raw.items()} if _pc_raw else {1: "red-5", 2: "orange-4", 3: "blue-4", 4: "grey-4"}
    _pl_raw = _bsettings.get("priority_labels", {})
    PRIORITY_LABELS = {int(k): v for k, v in _pl_raw.items()} if _pl_raw else {1: "Critical", 2: "High", 3: "Medium", 4: "Low"}
    DONE_COLUMN_LIMIT = int(_bsettings.get("done_column_limit", board_data.DONE_COLUMN_LIMIT))
    # The combined board's drop targets: its columns, and the Done zone.
    COMBINED_TARGETS = {**COMBINED_COLUMNS, board_data.DONE_COLUMN: COMPLETED}

    # ── per-client mutable state (captured by all inner closures) ──────────────
    drag_state: dict = {"card": None}
    # "board" is the selected tab: a customer, or one of a customer's several
    # tracker projects ("Customer · Project"); "customer"/"project" resolve it.
    filter_state: dict = {
        "board": None,
        "customer": None,
        "project": None,
        "type": board_data.tab_types(DO)[0],
        "search": "",
        "include_done": bool(app.storage.user.get(pref_key(core.user_key, "board_include_done"), False)),
        "combined": bool(app.storage.user.get(pref_key(core.user_key, "board_combined"), False)),
        # The combined board's level chip (its chips are levels, not types).
        "level": app.storage.user.get(pref_key(core.user_key, "board_combined_level"),
                                      WORKING_LEVEL),
    }
    open_kids: set = set()  # (customer, id) of cards whose children are listed
    ui_state: dict = {"loading": False}

    # The tabs (board_data.boards), with each customer's colour and id from
    # its row — read only when there is a tab.
    customer_rows: list = []
    if DO is not None and DO.boards():
        _cdf = await core.query_engine.function_db("get_current_customers")
        customer_rows = _cdf.to_dict("records") if not _cdf.empty else []
    tabs = {tab.key: tab for tab in board_data.boards(DO, customer_rows)}
    board_names = list(tabs)
    if board_names:
        _saved_board = app.storage.user.get(pref_key(core.user_key, "devops_customer"))
        filter_state["board"] = (
            _saved_board if _saved_board in board_names else board_names[0]
        )
        _tab = tabs[filter_state["board"]]
        filter_state["customer"], filter_state["project"] = _tab.customer, _tab.project
        # Preferred level for THIS customer's tracker project (Jira's leaf is
        # Sub-task but its working level is Story; Basic's is Issue).
        filter_state["type"] = _tab.preferred_type

    # Per-customer indicator colours (a dot on the tabs and combined cards).
    cust_colors: dict = {tab.customer: tab.color for tab in tabs.values() if tab.color}

    # Without a tab: whether a customer of the user's has a tracker that is
    # still connecting (TrackerSyncService.state, as Settings' sync card and
    # the API's sync state read it) — read once, when the page is built.
    trackers: dict = {"state": None}
    if not board_names:
        try:
            trackers["state"] = await TrackerSyncService(core).state()
        except Exception as e:
            core.logger.warning(f"Could not read your trackers: {e}")

    # Board and Hierarchy are two lenses on the same work-item data, toggled in
    # the toolbar. The hierarchy is embedded here (its own page was retired); it
    # reads the shared customer selection.
    view_state = {"view": app.storage.user.get(pref_key(core.user_key, "devops_view"), "board")}
    hier = create_hierarchy_view(core, lambda: filter_state["customer"],
                                 lambda: filter_state["project"],
                                 on_add=lambda wtype, parent: _open_add_dialog(
                                     preset_type=wtype, preset_parent=parent))

    def _combined_levels() -> tuple:
        """The combined board's chips: every board's levels, root → leaf
        (TrackerEngine.combined_levels)."""
        return board_data.combined_levels(DO)

    def _level() -> str:
        """The combined board's chosen level — "Working items" where the
        remembered one is no board's any more."""
        level = filter_state["level"]
        return level if level in _combined_levels() else WORKING_LEVEL

    def _engine():
        """The user's tracker engine as it is now — it may have connected
        after this page was built (DO is then None)."""
        return get_tracker_engine(core.user_key) or core.tracker_engine

    def _first_sync_running() -> bool:
        """The user's first tracker sync runs and nothing is cached yet: the
        board says "Syncing…" rather than looking empty or unconfigured."""
        eng = _engine()
        return bool(eng is not None and getattr(eng, "syncing", False) and eng.df is None)

    def _connecting() -> bool:
        """The user's trackers are still connecting: a customer of theirs
        has one, and no engine of theirs is ready yet (none started, or one
        still connecting). The board says so rather than that there is no
        tracker data; once the engine is ready "devops_refreshed" redraws it."""
        return trackers["state"] == CONNECTING and get_tracker_engine(core.user_key) is None

    def _could_not_connect() -> bool:
        """No engine of the user's is ready, a customer of theirs has a
        tracker, and their last start did not connect (spec D17's Q31, Q35):
        within the pause after it (tracker_paused, the API's API_PAUSE:
        NOT_CONNECTED, a timeout or an error, or NO_CUSTOMERS, every tracker
        refused, as an expired token is), or this tab's own last start ended
        NO_CUSTOMERS, after which it does not retry by itself. The board
        says so rather than "Connecting…", which no start is making then."""
        return _connecting() and (tracker_paused(core.user_key, API_PAUSE) > 0
                                  or core.tracker_start_found_no_customers)

    # ── data (src/board_data.py) ───────────────────────────────────────────────
    def _by_state(wtype: str) -> bool:
        """A move on the tab's `wtype` changes the state: the task level, whose
        columns are its states."""
        return wtype in board_data.moves_state(DO, filter_state["customer"],
                                               filter_state["project"])

    def _items(search: bool = True):
        """The board as it stands (board_data): the combined board's on its
        level, else the tab's for its type — None without a tab. Without
        `search`, the Done zone's needs: unsearched."""
        q = (filter_state.get("search") or "") if search else ""
        done = bool(filter_state.get("include_done"))
        if filter_state["combined"]:
            return board_data.combined_items(DO, _level(), q, done, customer_rows,
                                             DONE_COLUMN_LIMIT)
        try:
            return board_data.tab_items(DO, filter_state["board"], filter_state["type"], q,
                                        done, customer_rows, DONE_COLUMN_LIMIT)
        except LookupError:  # no tab (yet), or it went with a reload
            return None

    def _row_of(customer: str, item_id: int, **fields) -> dict:
        """An item's cached row, matched by customer + id — what the move and
        the update dialog read; `fields` (the card's) where the cache no
        longer holds it."""
        row = board_data.cached_row(DO, customer, item_id)
        return row if row is not None else {"customer_name": customer, "id": item_id, **fields}

    def _card_row(item) -> dict:
        return _row_of(item.customer, item.id, type=item.type, title=item.title,
                       state=item.state, board_column=item.column or "",
                       priority=item.priority, project=item.project)

    async def _reload_board_data(show_notify: bool = False, notify_msg: str = ""):
        if DO is None:
            return
        ui_state["loading"] = True
        render_board.refresh()
        await DO.load_df()
        ui_state["loading"] = False
        render_board.refresh()
        render_done_zone.refresh()
        if show_notify and notify_msg:
            ui.notify(notify_msg, type="positive", position="bottom-right")

    # ── moves (src/work_items.py: the tracker first) ───────────────────────────
    async def _move(card_data: dict, source_col: str, column: str | None = None,
                    category: str | None = None):
        """Move a dragged card — to a board column (its state on the task
        level), or on the combined board to `category`'s first state —
        through work_items.move: its own tracker first, the local cache only
        once the tracker accepted (move logs either way). A refused move
        changes nothing, so the redrawn board shows the card back where it
        was, and the warning names the tracker and its message. An accepted
        one always says so ("#id: from → to"): also when WorkTimer's copy
        was not written, where the redrawn card stays put until the next
        sync and the notice says so, so it is not taken for a failure. One
        to where the card is already says nothing."""
        item_id = int(card_data.get("id", 0))
        customer = str(card_data.get("customer_name") or "")
        result = await work_items.move(DO, customer, item_id, column=column, category=category)
        if not result.ok:
            ui.notify(
                f"Couldn't move #{item_id}. {_sentence(result.message)} "
                f"It stays in {source_col or board_data.UNASSIGNED_COLUMN}.",
                type="warning",
                position="bottom-right",
                timeout=6000,
            )
        elif _moved(result):
            ui.notify(result.message, type="info", position="bottom-right",
                      timeout=3000 if result.fields else 6000)
        render_board.refresh()
        render_done_zone.refresh()

    # ── drag handlers ──────────────────────────────────────────────────────────
    def _handle_dragstart(item):
        # The card's cached row, as the move reads it.
        drag_state["card"] = _card_row(item)

    def _handle_dragend():
        drag_state["card"] = None

    async def _handle_drop(target_col: str, col_el):
        col_el.classes(remove="wt-board-col-hover")
        if filter_state["combined"]:
            await _handle_combined_drop(target_col)
            return
        card_data = drag_state.get("card")
        if not card_data:
            return
        by_state = _by_state(str(card_data.get("type")))
        source_col = str(card_data.get("state" if by_state else "board_column") or "")
        drag_state["card"] = None

        if source_col == target_col:
            return
        await _move(card_data, source_col, column=target_col)

    async def _handle_combined_drop(target_col: str):
        """A drop on the combined board: the first state of the column's
        category for the card's type in its own project's process
        (work_items.move, through TrackerEngine.first_state)."""
        card_data = drag_state.get("card")
        drag_state["card"] = None
        category = COMBINED_TARGETS.get(target_col)
        if not card_data or category is None:
            return
        source_col = str(card_data.get("state") or "")
        if combined_column(source_col, category_of(source_col, card_data.get("state_category"))) == target_col:
            return
        await _move(card_data, source_col, category=category)

    # ── click-to-edit dialog (full update form) ──────────────────────────────────
    async def _on_card_click(row: dict):
        """Open the full DevOps update dialog for the clicked card."""
        async def _after():
            await _reload_board_data(show_notify=False)

        await open_work_item_dialog(
            core, row, on_success=_after,
            priority_colors=PRIORITY_COLORS, priority_labels=PRIORITY_LABELS,
        )

    # ── add-item dialog (shared, page-independent — see work_item_forms) ─────────
    async def _open_add_dialog(preset_type: str | None = None,
                               preset_parent: str | None = None,
                               scope: tuple | None = None):
        """Open the shared add form seeded with the board's current customer /
        type. `preset_type`/`preset_parent` come from the hierarchy's ＋ button
        (add a child under the focused node); `scope` (customer, project)
        from a card's ＋ on the combined board."""

        async def _after():
            await _reload_board_data(show_notify=False)
            # When adding from the hierarchy view, redraw its graph so the new
            # node appears immediately.
            if view_state["view"] == "hierarchy":
                await hier.refresh()

        customer, project = scope or (filter_state.get("customer"), filter_state.get("project"))
        await open_add_work_item_dialog(
            core,
            preset_customer=customer,
            preset_project=project,
            preset_type=preset_type or filter_state.get("type", "User Story"),
            preset_parent=preset_parent,
            on_success=_after,
        )

    # ── children under a card ─────────────────────────────────────────────────
    def _toggle_kids(key) -> None:
        open_kids.symmetric_difference_update({key})
        render_board.refresh()

    async def _add_child(item, child_type: str) -> None:
        """＋ on a card: a new child under it — its list opens, so the child
        shows once it's made."""
        open_kids.add((item.customer, item.id))
        row = _card_row(item)
        await _open_add_dialog(
            preset_type=child_type,
            preset_parent=str(row.get("display_name")
                              or f"{item.type}: {item.id} - {item.title}"),
            scope=(item.customer, item.project) if filter_state["combined"] else None,
        )

    def _render_children(item):
        """The count line ("▸ 3 Tasks") and, opened, one row per open child
        (board_data's Card.children)."""
        key = (item.customer, item.id)
        kids = item.children
        is_open_now = key in open_kids
        name, single = item.child_level.name, item.child_level.type
        with ui.row().classes("items-center gap-1 w-full cursor-pointer no-wrap").style(
            "margin-top:4px;"
        ).on("click.stop", lambda e, k=key: _toggle_kids(k)):
            ui.icon("expand_more" if is_open_now else "chevron_right", size="16px").classes(
                f"text-{muted} shrink-0")
            ui.label(f"{len(kids)} {single if len(kids) == 1 else name}").classes(
                f"text-xs text-{muted}")
        if not is_open_now:
            return
        with ui.column().classes("w-full").style("gap: 2px; padding-left: 0.6rem;"):
            for kid in kids:
                async def _open_kid(e, k=kid):
                    await _on_card_click(_row_of(item.customer, k.id, type=k.type,
                                                 title=k.title, state=k.state))

                with ui.row().classes("items-center gap-1 w-full no-wrap cursor-pointer").style(
                    "padding: 1px 2px; border-radius: 4px;"
                ).on("click.stop", _open_kid):
                    ui.label(f"#{kid.id}").classes(f"text-xs text-{muted} shrink-0")
                    ui.label(kid.title).classes("text-xs flex-1").style(
                        "overflow:hidden; text-overflow:ellipsis; white-space:nowrap;")
                    ui.badge(kid.state).props("color=grey-8 rounded").classes(
                        "text-xs shrink-0")

    # ── card renderer ──────────────────────────────────────────────────────────
    def _render_card(item, with_children: bool = False):
        """One card (a board_data Card); `with_children` adds its open
        children's list and its ＋ — left out where cards are only shown (the
        Done popup)."""
        item_id = item.id
        title = item.title or "Untitled"
        priority = item.priority  # None without one: no dot
        assigned = item.assignee or ""
        p_color = PRIORITY_COLORS.get(priority, "grey-4")
        p_label = PRIORITY_LABELS.get(priority, "")
        # Its parent, matched by customer + id (board_data).
        parent = item.parent
        parent_label = (f"{parent.type}: {parent.id} – {parent.title[:30]}"
                        if parent is not None else "")

        # Tint each card's left edge with the customer's indicator colour.
        _ccolor = cust_colors.get(item.customer)
        _card_style = "padding: 0.5rem 0.65rem;"
        if _ccolor:
            _card_style += f" border-left: 3px solid {_ccolor};"
        with (
            ui.card()
            .classes("board-card w-full rounded-md")
            .style(_card_style)
            .props("flat draggable=true")
        ) as card_el:
            card_el.on("dragstart", lambda e, c=item: _handle_dragstart(c))
            card_el.on("dragend", lambda e: _handle_dragend())

            def _make_card_click(c):
                async def handler(e):
                    await _on_card_click(_card_row(c))
                return handler
            card_el.on("click", _make_card_click(item))

            if filter_state["combined"]:
                # Its customer's colour and name — cards of every board meet here.
                with ui.row().classes("items-center gap-1.5 w-full no-wrap"):
                    if _ccolor:
                        ui.element("div").style(
                            f"width:9px; height:9px; border-radius:50%;"
                            f" flex:0 0 auto; background:{_ccolor};"
                        )
                    ui.label(item.board).classes("text-xs font-semibold truncate")
                    ui.space()
                    # Its type — a level's chip holds several (User Story, Issue…).
                    ui.label(item.type).classes(f"text-xs text-{muted} shrink-0")

            with ui.row().classes("items-center gap-1 w-full no-wrap"):
                if priority:
                    ui.icon("circle", size="12px").classes(f"text-{p_color} shrink-0").tooltip(
                        f"Priority: {p_label}"
                    )
                ui.label(f"#{item_id}").classes(f"text-xs text-{muted} shrink-0")
                ui.space()
                # Show a "Done" chip only when the item is in the done sub-state
                if item.done_half:
                    ui.badge("✓ Done").props("color=positive rounded").classes("text-xs shrink-0")
                level = item.child_level if with_children else None
                if level is not None:
                    async def _on_add_child(e, c=item, t=level.type):
                        await _add_child(c, t)

                    ui.button(icon="add").props("flat dense round size=xs color=grey-5").classes(
                        "shrink-0").on("click.stop", _on_add_child).tooltip(f"Add a {level.type} under #{item_id}")

            ui.label(title).classes("text-sm").style(
                "word-break:break-word; white-space:normal; line-height:1.3; margin-top:2px;"
            )
            if parent_label:
                with ui.row().classes("items-center gap-1").style("margin-top:3px;"):
                    ui.icon("account_tree", size="12px").classes(f"text-{muted} shrink-0")
                    ui.label(parent_label).classes(f"text-xs text-{muted}").style(
                        "overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:200px;"
                    )
            if assigned:
                ui.label(f"👤 {assigned}").classes(f"text-xs text-{muted}").style("margin-top:3px;")
            if level is not None and item.children:
                _render_children(item)

    # ── refreshable board ──────────────────────────────────────────────────────
    @ui.refreshable
    def render_board():
        cust = filter_state["customer"]

        if ui_state["loading"]:
            with ui.row().classes("gap-3 items-start flex-nowrap").style(COLUMNS_ROW_STYLE):
                for _ in range(4):
                    with (
                        ui.card()
                        .classes("board-col rounded-md gap-2")
                        .style(BOARD_COLUMN_STYLE)
                        .props("flat")
                    ):
                        ui.skeleton("text", width="70%").classes("mb-2")
                        ui.separator().classes(helpers.UI_STYLES.get_layout_classes("divider_row"))
                        for _ in range(3):
                            ui.skeleton("rect", width="100%", height="72px")
            return

        if _first_sync_running():
            with ui.column().classes("items-center justify-center w-full").style("padding: 4rem;"):
                ui.spinner(size="xl").classes(f"text-{muted}")
                ui.label("Syncing…").classes(f"text-{muted} mt-2")
                ui.label(
                    "Your work items show here once the first sync with your tracker is done."
                ).classes(f"text-xs text-{muted}")
            return

        if not cust:
            with ui.column().classes("items-center justify-center w-full").style("padding: 4rem;"):
                if _could_not_connect():
                    ui.icon("cloud_off", size="xl").classes(f"text-{muted}")
                    ui.label(COULD_NOT_CONNECT).classes(f"text-{muted} mt-2")
                elif _connecting():
                    ui.spinner(size="xl").classes(f"text-{muted}")
                    ui.label("Connecting to your trackers…").classes(f"text-{muted} mt-2")
                    ui.label(
                        "Your work items show here once WorkTimer has connected and the "
                        "first sync is done."
                    ).classes(f"text-xs text-{muted}")
                else:
                    ui.icon("view_kanban", size="xl").classes(f"text-{muted}")
                    ui.label("No customers with tracker data available.").classes(
                        f"text-{muted} mt-2")
            return

        items = _items()
        if items is None or not items.columns:
            with ui.column().classes("items-center justify-center w-full").style("padding: 4rem;"):
                ui.icon("inbox", size="xl").classes(f"text-{muted}")
                ui.label(
                    f"No active {filter_state['type']} items for {filter_state['board'] or cust}."
                ).classes(f"text-{muted} mt-2")
            return

        with ui.row().classes("gap-3 items-start flex-nowrap").style(COLUMNS_ROW_STYLE):
            for column in items.columns:
                col_name, cards = column.name, column.cards
                with (
                    ui.card()
                    .classes("board-col rounded-md gap-2")
                    .style(BOARD_COLUMN_STYLE)
                    .props("flat")
                ) as col_el:
                    # Column header — consistent with the app's card headers
                    # (semibold white title + subtle count, then a themed divider).
                    with ui.row().classes("items-center gap-2 w-full").style("padding: 0.1rem 0.2rem 0.3rem;"):
                        ui.label(col_name).classes("text-base font-semibold text-white flex-1 truncate")
                        ui.badge(str(len(cards))).props("color=grey-8 rounded").classes("text-xs")

                    ui.separator().classes(helpers.UI_STYLES.get_layout_classes("divider_row"))

                    # Drop zone on the column container — every column but
                    # the Unassigned one, which holds the cards without a
                    # column and is no column of the tracker's (work_items'
                    # NOT_A_COLUMN; the new app's takes no drop either). Its
                    # cards still drag out of it.
                    if col_name != board_data.UNASSIGNED_COLUMN:
                        col_el.on("dragover.prevent", lambda e: None)
                        col_el.on("dragenter",
                                  lambda e, c=col_el: c.classes(add="wt-board-col-hover"))
                        col_el.on("dragleave",
                                  lambda e, c=col_el: c.classes(remove="wt-board-col-hover"))

                        def _make_drop_handler(cn, c):
                            async def handler(e):
                                await _handle_drop(cn, c)
                            return handler

                        col_el.on("drop", _make_drop_handler(col_name, col_el))

                    # Cards, with a faint hairline between them for separation.
                    with ui.column().classes("w-full").style("gap: 0.45rem;"):
                        for idx, item in enumerate(cards):
                            if idx:
                                ui.element("div").classes("w-full").style(
                                    "border-top: 1px solid rgba(255, 255, 255, 0.08);"
                                )
                            _render_card(item, with_children=True)

    # ── Done drop-zone (persistent, outside the scrollable column area) ────────
    async def _open_done_popup(items):
        """The popup of the most recently completed items; each card opens its
        update dialog, as on the board."""
        with ui.dialog() as dlg, ui.card().classes("rounded-lg").style(
            "min-width: 320px; max-width: 420px; max-height: 70vh;"
            "overflow-y: auto; padding: 0.75rem;"
        ):
            with ui.row().classes("items-center gap-2 w-full"):
                ui.icon("done_all", size="18px").classes("text-positive shrink-0")
                ui.label("Recently Completed").classes("text-sm font-semibold flex-1")
                ui.button(icon="close", on_click=dlg.close).props("flat dense round color=grey-6")
            ui.label(f"Showing the {DONE_COLUMN_LIMIT} most recently changed items").classes(
                "text-xs text-" + muted + " mb-1"
            )
            ui.separator().classes("opacity-20 mb-2")
            if not items:
                ui.label("No completed items yet.").classes(f"text-{muted} text-sm")
            else:
                with ui.column().classes("w-full").style("gap: 0.45rem;"):
                    for idx, item in enumerate(items):
                        if idx:
                            ui.element("div").classes("w-full").style(
                                "border-top: 1px solid rgba(255, 255, 255, 0.08);"
                            )
                        _render_card(item)
        dlg.open()

    @ui.refreshable
    def render_done_zone():
        # The tab's Done column, the column its done items sit in (board_data);
        # combined: every board's done items, a drop setting the first
        # Completed state.
        items = _items(search=False)
        zone_data = items.done if items is not None else board_data.NO_DONE_ZONE
        target_col, recent, total = zone_data.column, list(zone_data.recent), zone_data.count

        with (
            ui.card()
            .classes("board-col rounded-md gap-1 items-center justify-center")
            .style(DONE_ZONE_STYLE)
            .props("flat")
        ) as zone:
            ui.icon("done_all", size="22px").classes(
                "text-positive" if target_col else f"text-{muted}"
            )
            ui.label("Done").classes(f"text-xs font-semibold text-{muted}")
            ui.badge(str(total)).props(
                f"color={'green-7' if target_col else 'grey-7'} rounded"
            )

            if target_col:
                zone.classes("cursor-pointer")
                zone.tooltip("Drop an item here to mark it Done, or click to view recent ones")
                zone.on("dragover.prevent", lambda e: None)
                zone.on("dragenter", lambda e, z=zone: z.classes(add="wt-board-col-hover"))
                zone.on("dragleave", lambda e, z=zone: z.classes(remove="wt-board-col-hover"))

                async def _on_done_drop(e, tc=target_col):
                    await _handle_drop(tc, zone)

                async def _on_done_click(e, items=recent):
                    await _open_done_popup(items)

                zone.on("drop", _on_done_drop)
                zone.on("click", _on_done_click)
            else:
                zone.tooltip("No Done column found for this board")

    # ── toolbar ────────────────────────────────────────────────────────────────
    async def _on_type_chip_click(t: str):
        filter_state["type"] = t
        render_board.refresh()
        render_done_zone.refresh()
        render_type_chips.refresh()

    async def _on_level_chip_click(level: str):
        filter_state["level"] = level
        app.storage.user[pref_key(core.user_key, "board_combined_level")] = level
        render_board.refresh()
        render_done_zone.refresh()
        render_type_chips.refresh()

    @ui.refreshable
    def render_type_chips():
        if filter_state["combined"]:
            # Levels, not types: one chip shows that level for every customer.
            segmented_chips(core.theme, [(lv, lv) for lv in _combined_levels()], _level(),
                            _on_level_chip_click)
            return
        segmented_chips(
            core.theme,
            [(t, t) for t in board_data.tab_types(DO, filter_state["customer"],
                                                  filter_state["project"])],
            filter_state["type"],
            _on_type_chip_click,
        )

    def _on_search(e):
        filter_state["search"] = (e.value or "").strip()
        render_board.refresh()

    def _on_include_done(e):
        filter_state["include_done"] = bool(e.value)
        app.storage.user[pref_key(core.user_key, "board_include_done")] = filter_state["include_done"]
        render_board.refresh()

    async def _on_refresh():
        await _reload_board_data(
            show_notify=True, notify_msg="Board refreshed from local cache"
        )

    # ── combined board (every customer's and project's items on one board) ──
    combined_ui: dict = {"box": None, "scope": []}  # the checkbox; the tabs / board name

    def _apply_combined_ui():
        """The checkbox shows on the Board view; the customer tabs hide while
        the board is combined (the Hierarchy still picks a customer)."""
        board_view = view_state["view"] == "board"
        if combined_ui["box"] is not None:
            combined_ui["box"].set_visibility(board_view)
        for el in combined_ui["scope"]:
            el.set_visibility(not (board_view and filter_state["combined"]))

    def _on_combined(e):
        # The tab's type stays as it was: the combined board picks a level.
        filter_state["combined"] = bool(e.value)
        app.storage.user[pref_key(core.user_key, "board_combined")] = filter_state["combined"]
        _apply_combined_ui()
        render_view_controls.refresh()  # the chips, and their group's label: Level / Type
        render_board.refresh()
        render_done_zone.refresh()

    def _combined_checkbox():
        combined_ui["box"] = ui.checkbox(
            "Combined", value=filter_state["combined"], on_change=_on_combined,
        ).props("dense").classes("shrink-0").tooltip(
            "Every customer and project on one board, in To do and In progress"
        )

    # ── view toggle (Board / Hierarchy) ────────────────────────────────────────
    def _on_view_change(value):
        if value == view_state["view"]:
            return
        view_state["view"] = value
        app.storage.user[pref_key(core.user_key, "devops_view")] = value
        if value == "hierarchy":
            # The tab's customer and its tracker project: the same tab keeps
            # its tree's focus and open task lists.
            hier.set_customer(filter_state["customer"], filter_state["project"])
        _apply_combined_ui()
        render_view_toggle.refresh()
        render_view_controls.refresh()
        render_view_actions.refresh()
        _apply_view()

    @ui.refreshable
    def render_view_toggle():
        segmented_chips(
            core.theme,
            [("board", "Board"), ("hierarchy", "Hierarchy")],
            view_state["view"],
            _on_view_change,
        )

    @ui.refreshable
    def render_view_controls():
        if view_state["view"] == "board":
            # The combined board's chips are levels (D37), a tab's are types.
            with toolbar_group(core.theme, "Level" if filter_state["combined"] else "Type",
                               divider_after=True):
                render_type_chips()
            with toolbar_group(core.theme, "Search", divider_after=False):
                search_input = ui.input(
                    placeholder="title, #id, assignee, parent…",
                    value=filter_state.get("search", ""),
                    on_change=_on_search,
                ).props("dense outlined clearable debounce=250").classes(
                    "w-60 shrink-0"
                )
                with search_input.add_slot("prepend"):
                    ui.icon("search").classes("text-sm")
                ui.switch(
                    "Incl. done",
                    value=filter_state.get("include_done", False),
                    on_change=_on_include_done,
                ).props("dense").classes("shrink-0").tooltip(
                    "Also search Done / closed items (shown in their columns while "
                    "a search is active)"
                )
        else:
            hier.render_controls()

    async def _open_add_from_hierarchy():
        """＋ in the hierarchy view: when a node is focused, pre-select it as the
        parent and default the new item to the next level down (Epic → Feature,
        Feature → User Story, User Story → Task). Whole-tree or leaf focus opens
        a plain add."""
        focus = hier.get_focus()
        levels = (
            DO.levels(filter_state["customer"], filter_state["project"])
            if DO is not None else [(t,) for t in DEFAULT_TYPE_HIERARCHY]
        )
        child_type = None
        idx = next((i for i, lv in enumerate(levels) if focus and focus["type"] in lv), None)
        if idx is not None and idx + 1 < len(levels):
            child_type = levels[idx + 1][0]
        if focus and child_type:
            await _open_add_dialog(
                preset_type=child_type, preset_parent=focus["display_name"]
            )
        else:
            await _open_add_dialog()

    @ui.refreshable
    def render_view_actions():
        if view_state["view"] == "board":
            async def _open_add_plain():
                # Zero-arg wrapper — a bare _open_add_dialog reference would let
                # NiceGUI pass the click event into preset_type.
                await _open_add_dialog()

            ui.button(icon="refresh", on_click=_on_refresh).props(
                "flat dense color=white"
            ).tooltip("Reload from local DB (no API call)")
            ui.button(icon="add", on_click=_open_add_plain).props(
                "flat dense color=white"
            ).tooltip("Add new work item")
        else:
            hier.render_zoom_controls()
            ui.button(icon="refresh", on_click=hier.refresh).props(
                "flat dense color=white"
            ).tooltip("Reload from local cache")
            ui.button(icon="add", on_click=_open_add_from_hierarchy).props(
                "flat dense color=white"
            ).tooltip(
                "Add work item — created under the focused item when a focus "
                "is selected"
            )

    with toolbar(core.theme):
        with toolbar_group(core.theme, divider_after=True):
            ui.icon("view_kanban", size="md").classes(f"text-{core.theme.get('accent')}")
            ui.label("Board").classes(helpers.UI_STYLES.get_layout_classes("page_title"))

        if len(board_names) > 1:
            with toolbar_group(core.theme, "Board", divider_after=True):
                _combined_checkbox()
                with (
                    ui.tabs(value=filter_state["board"])
                    .props(
                        f'horizontal dense active-color="{core.theme.get("accent")}" '
                        f'indicator-color="{core.theme.get("accent")}"'
                    )
                    .classes(helpers.UI_STYLES.get_layout_classes("tab_label"))
                ) as cust_tabs:
                    for b in board_names:
                        color = tabs[b].color
                        with ui.tab(b, label=""):
                            with ui.row().classes("items-center gap-1.5 no-wrap"):
                                if color:
                                    ui.element("div").style(
                                        f"width:9px; height:9px; border-radius:50%;"
                                        f" flex:0 0 auto; background:{color};"
                                    )
                                ui.label(tabs[b].label)
                combined_ui["scope"].append(cust_tabs)

                async def _on_customer_change(e):
                    filter_state["board"] = e.value
                    customer, project = tabs[e.value].customer, tabs[e.value].project
                    filter_state["customer"], filter_state["project"] = customer, project
                    app.storage.user[pref_key(core.user_key, "devops_customer")] = e.value
                    # Trackers differ in type names (User Story vs Story) — a
                    # stale type from the previous customer would blank the
                    # board, so snap to the new tracker's preferred level.
                    types = board_data.tab_types(DO, customer, project)
                    if filter_state["type"] not in types:
                        filter_state["type"] = (
                            DO.preferred_type(customer, project) if DO is not None else types[0]
                        )
                    render_type_chips.refresh()
                    render_board.refresh()
                    render_done_zone.refresh()
                    hier.set_customer(customer, project)

                cust_tabs.on_value_change(_on_customer_change)
        elif board_names:
            with toolbar_group(core.theme, "Board", divider_after=True):
                _combined_checkbox()
                combined_ui["scope"].append(
                    ui.label(board_names[0]).classes("text-white text-sm shrink-0"))

        with toolbar_group(core.theme, "View", divider_after=True):
            render_view_toggle()

        render_view_controls()

        ui.space()

        render_view_actions()

    _apply_combined_ui()

    # Reload the board when a DevOps sync completes elsewhere (settings page
    # emits "devops_refreshed" after manual syncs; the background tracker
    # init emits it when the connections land and when the first sync ends).
    page_client = context.client
    # Built before the user's items were loaded — no engine yet, or its first
    # sync still running with nothing cached: the tabs come from the items.
    built_without_items = DO is None or DO.df is None or not board_names

    def _on_devops_refreshed(**_):
        # The customer tabs and closures can't be rebuilt by a soft refresh —
        # reload this page once, now that data exists (the automatic version
        # of the manual F5 that used to be needed).
        eng = _engine()
        if built_without_items and eng is not None and eng.df is not None and not eng.df.empty:
            try:
                if board_container.id in page_client.elements:
                    with page_client:
                        ui.navigate.reload()
            except Exception:
                pass  # page gone or client disconnected — nothing to do
            return
        if DO is None:
            # No engine when built — nothing to reload; redraw, so "Syncing…"
            # (or the empty state) shows as things now stand.
            if board_container.id in page_client.elements:
                render_board.refresh()
            return
        asyncio.create_task(_reload_board_data(show_notify=False))

    core.event_bus.register_unique(
        "devops_refreshed", _on_devops_refreshed, key="board_page"
    )

    # ── board area: scrollable columns + persistent Done drop-zone ─────────────
    # No single big wrapping card here — like time_tracking's entity_card_shell
    # cards or add_data's forms, each column (and the Done zone) is its own
    # ui.card sitting directly on the page background.
    # Board content lives in one container, the embedded Hierarchy in another.
    # The view toggle shows one and hides the other (both are position:fixed via
    # wt-page-content, so they occupy the same area). Hierarchy renders lazily on
    # first switch.
    board_container = (
        ui.row()
        .classes("wt-page-content w-full flex-nowrap items-stretch")
        .style("box-sizing: border-box; padding: 0.5rem 1rem; gap: 0.5rem;")
    )
    with board_container:
        with ui.element("div").classes("overflow-x-auto overflow-y-auto flex-1 min-w-0"):
            # Full width lets columns (flex-grow, see BOARD_COLUMN_STYLE) fill the
            # available space when there are few of them; flex-nowrap + overflow-x-auto
            # above still kicks in for natural horizontal scrolling once columns no
            # longer fit.
            with ui.element("div").style("width: 100%;"):
                render_board()

        # Outside the scrollable area so it stays visible regardless of horizontal
        # scroll position — a permanent target for dragging items to Done.
        render_done_zone()

    hier_container = (
        ui.card()
        .props("flat")
        .classes("wt-page-content mx-4 my-2 rounded-md flex flex-col hidden")
        .style("width: calc(100% - 2rem); box-sizing: border-box; overflow-y: hidden;")
    )
    _hier_rendered = {"done": False}

    def _apply_view():
        if view_state["view"] == "board":
            board_container.classes(remove="hidden")
            hier_container.classes(add="hidden")
        else:
            board_container.classes(add="hidden")
            hier_container.classes(remove="hidden")
            if not _hier_rendered["done"]:
                _hier_rendered["done"] = True
                with hier_container:
                    hier.render_content()

    _apply_view()
