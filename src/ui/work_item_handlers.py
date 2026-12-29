"""
DevOps Work Item Handlers

Custom handlers and event bindings for DevOps work item forms.
These handle special logic for creating/updating work items and managing the description editor.

The update dialog loads and saves through src/work_items.py (spec
next-ui-build-7 D6), which the API shares: `load` fills the form from the
item's cached row (matched by customer + id) and its tracker's live values,
and `update` gets only what the user changed (LoadedItem): no re-sent board
column, so an item in a split column's Done half stays there, and the
description only when it was edited. An emptied description and a cleared
Assigned To are sent as clears.

The add dialog creates through src/work_item_add.py (spec next-ui-build-8
D6), which the API shares too: the create, then the staged images, the
initial board column and the branch, each step that fails once the item
exists a warning.
"""

import asyncio
from collections import defaultdict
from dataclasses import dataclass, field

from nicegui import ui

from .. import helpers, work_item_add, work_items
from ..trackers.base import board_key

# The update form's fields → work_items.update's keys.
UPDATE_FIELDS = {"state": "state", "board_column": "column", "assigned_to": "assignee",
                 "priority": "priority", "description_editor": "description"}


def chip_tags(value) -> list:
    """The add form's chip group's value ("A, B": DynamicChipGroup joins
    the chosen tags with ", ") as the list of tags work_item_add takes; a
    list stays one."""
    tags = value if isinstance(value, (list, tuple)) else str(value or "").split(",")
    return [str(tag).strip() for tag in tags if str(tag).strip()]


def form_value(key, value):
    """A field's value as the update form compares it: a priority as a
    number (None for none), a description with its line ends as "\\n", any
    other text stripped ("" for none)."""
    if key == "priority":
        try:
            return None if value in (None, "") else int(value)
        except (TypeError, ValueError):
            return None
    if key == "description":
        return str(value or "").replace("\r\n", "\n")
    return str(value or "").strip()


@dataclass
class LoadedItem:
    """The work item an update form shows: the values it loaded, and the
    fields the user changed since. A change is a browser event (as
    work_item_forms._watch_user_edits counts them), so the form's own
    refreshes and prefills never count; and only a field whose value then
    differs from the loaded one is sent."""

    customer: str | None = None
    item_id: int | None = None
    values: dict = field(default_factory=dict)
    """work_items.update's key → the loaded value, as form_value gives it."""
    touched: set = field(default_factory=set)
    """The keys of the fields the user changed."""

    def reset(self) -> None:
        self.customer, self.item_id = None, None
        self.values, self.touched = {}, set()

    def set(self, detail: "work_items.Detail") -> None:
        """What the form now shows: `detail`'s values; nothing changed yet."""
        self.customer, self.item_id, self.touched = detail.customer, detail.id, set()
        self.values = {
            "state": form_value("state", detail.state),
            "column": form_value("column", detail.column),
            "assignee": form_value("assignee", detail.assignee),
            "priority": detail.priority,
            "description": form_value("description", detail.description),
        }

    def watch(self, widgets: dict) -> None:
        """Count the user's changes in the update form's fields."""
        for name, key in UPDATE_FIELDS.items():
            element = getattr(widgets.get(name), "widget", None)
            prop = getattr(element, "VALUE_PROP", None)
            if prop:
                element.on(f"update:{prop}", self._touch(key))

    def _touch(self, key):
        def touched(_e=None):
            self.touched.add(key)
        return touched

    def changes(self, widgets: dict) -> dict:
        """The fields the user changed to something other than what was
        loaded, as work_items.update takes them: "" for a cleared assignee or
        description; a state, column or priority left empty is no change."""
        out = {}
        for name, key in UPDATE_FIELDS.items():
            widget = widgets.get(name)
            if widget is None or key not in self.touched or key not in self.values:
                continue
            value = form_value(key, widget.value)
            if value == self.values[key]:
                continue
            if value is None or (value == "" and key not in ("assignee", "description")):
                continue
            out[key] = value
        return out


class WorkItemHandlers:
    """Handlers for DevOps work item operations."""

    def __init__(self, DO, LOG, config_folder=None):
        """
        Initialize DevOps handlers.

        Args:
            DO: TrackerEngine instance
            LOG: Logger instance
            config_folder: config dir for the branch-template lookup
                (falls back to ./config when not given)
        """
        self.DO = DO
        self.LOG = LOG
        self.config_folder = config_folder
        # The engine's own cache: one user's customers (v6 Phase 6).
        self.devops_columns_cache = DO.columns_cache if DO is not None else defaultdict(dict)

        if DO is not None and not DO.preload_started:
            DO.preload_started = True
            asyncio.ensure_future(self._background_work())

    async def _background_work(self):
        # A form can be opened before DevOps init finishes — don't crash the
        # preload task on a missing manager; app.py re-runs it after init.
        if not self.DO.manager:
            self.DO.preload_started = False
            return
        await self.preload_cached_board_columns()

    async def preload_cached_board_columns(self):
        """Board columns for every Board tab — a customer, or each of its
        tracker projects — cached by the tab's key."""
        loop = asyncio.get_event_loop()
        boards = [(key, customer, project) for key, customer, project in self.DO.boards()
                  if customer in self.DO.manager.clients]
        boards += [(c, c, None) for c in self.DO.manager.clients
                   if c not in {b[1] for b in boards}]
        tasks = [
            loop.run_in_executor(
                None, self.load_board_columns, customer, board_type, project, key)
            for key, customer, project in boards
            for board_type in self.DO.type_hierarchy(customer, project)
            if self.devops_columns_cache[key].get(board_type) is None
        ]
        if tasks:
            await asyncio.gather(*tasks)

    def load_board_columns(self, customer_name: str, board_type: str,
                           project: str | None = None, key: str | None = None):
        """Loads and caches board columns for a given customer (one of its
        tracker projects, under `key`) and work-item type — the board its
        project's process puts that type on. The main project's are also the
        customer's own — what Settings' defaults offer."""
        if not customer_name or not self.DO.manager:
            return None
        client = self.DO.manager._get_client(customer_name)
        if not client:
            return None
        fetch_columns = getattr(client, "get_board_columns_via_team_autodetect", None)
        if fetch_columns is None:
            return None  # provider has no board-column API — cache stays empty
        process = self.DO.process(customer_name, project)
        board = process.board(board_type) if process else board_type
        if board is None:
            return None  # the task level: no board — its states are the columns
        kwargs = {"project": project} if project else {}
        col_status, columns = fetch_columns(board_type=board, **kwargs)
        if not col_status or not isinstance(columns, list):
            # e.g. "No board 'Stories' found in any team" — cache "none", not
            # the message, which the board drew one column per letter of.
            self.LOG.warning(
                f"No {board_type} board columns for {key or customer_name}: {columns}")
            columns, col_status = [], False
        self.devops_columns_cache[key or customer_name][board_type] = columns
        if project and project == getattr(client, "project_name", None):
            self.devops_columns_cache[customer_name][board_type] = columns
        return columns, col_status

    async def _board_columns(self, customer, board_type, project=None):
        """(columns, ok) of a customer's board — of one of its tracker
        projects when it has several — from the cache, else loaded once;
        (None, False) when they can't be had."""
        multi = bool(project) and len(self.DO.projects(customer)) > 1
        key = board_key(customer, project) if multi else customer
        cached = self.devops_columns_cache[key].get(board_type)
        if cached is not None:
            return cached, True
        result = await asyncio.to_thread(
            self.load_board_columns, customer, board_type,
            project if multi else None, key)
        return result if result is not None else (None, False)

    async def add_work_item(self, widgets):
        """Create the add form's work item through work_item_add.create (spec
        next-ui-build-8 D6), which the API shares: the create on the
        customer's own tracker, then its staged images, its initial board
        column and its branch, each failed step a warning. The chip group's
        "A, B" goes as the list of tags; an empty description sends none.

        Args:
            widgets: Dictionary of form widgets

        Returns:
            work_item_add.AddResult (the new id, its title, the warnings);
            work_item_add.AddRefused when the tracker refused the create or
            the customer is not connected
        """
        wid = helpers.parse_widget_values(widgets)
        parent = wid.get("parent_name")
        values = {
            "type": wid.get("work_item_type"),
            "title": wid.get("work_item_title"),
            "description": wid.get("description_editor") or "",
            "state": wid.get("state"),
            "priority": wid.get("priority"),
            "assignee": wid.get("assigned_to"),
            "parent": helpers.extract_devops_id(parent) if parent else None,
            # One of the customer's tracker projects (the add form shows the
            # choice only when it has several); None: the main one.
            "project": wid.get("tracker_project") or None,
            "tags": chip_tags(wid.get("tags")),
            "column": wid.get("board_column"),
            "branch": bool(wid.get("create_branch")),
            "branch_name": wid.get("branch_name"),
            "branch_source": wid.get("branch_source"),
        }
        return await work_item_add.create(self.DO, wid.get("customer_name"), values,
                                          settings_folder=self.config_folder)

    async def update_work_item(self, widgets, loaded: LoadedItem | None = None):
        """Save what the user changed in the update form: the fields that
        differ from what `loaded` loaded (LoadedItem.changes), through
        work_items.update, which sends only those. A partial save (the fields,
        then a refused column) keeps the saved values as the loaded ones, so
        a second Update sends only the rest.

        Args:
            widgets: Dictionary of form widgets
            loaded: What setup_update_tab_handlers' load filled the form with

        Returns:
            work_items.UpdateResult
        """
        if loaded is None or loaded.item_id is None:
            return work_items.UpdateResult(False, "The work item's details have not loaded")
        changes = loaded.changes(widgets)
        result = await work_items.update(self.DO, loaded.customer, loaded.item_id, changes)
        for key in result.sent:
            loaded.values[key] = changes[key]
        return result

    def setup_update_tab_handlers(self, widgets, loaded: LoadedItem | None = None):
        """Fill the update form from work_items.load when its work item is
        set, recording in `loaded` what it shows and what the user changes
        since; Assigned To gets its clear button (which unassigns)."""
        editor_widget = widgets.get("description_editor")
        work_item_widget = widgets.get("work_item")
        customer_widget = widgets.get("customer_name")
        state_widget = widgets.get("state")
        assigned_to_widget = widgets.get("assigned_to")
        priority_widget = widgets.get("priority")
        board_column_widget = widgets.get("board_column")
        current_column_widget = widgets.get("current_column")
        loaded = loaded if loaded is not None else LoadedItem()
        loaded.watch(widgets)
        if assigned_to_widget is not None:
            assigned_to_widget.widget.props("clearable")

        async def load_work_item_details(e=None):
            c_name = customer_widget.value if customer_widget else None
            work_item_display = work_item_widget.value if work_item_widget else None
            if not c_name or not work_item_display:
                return
            work_item_id = helpers.extract_devops_id(work_item_display)
            loaded.reset()
            # The cached row, matched by customer + id, and the tracker's one
            # call (in a worker thread), its live values written through.
            detail = await work_items.load(self.DO, c_name, work_item_id)
            if detail is None:
                self.LOG.warning(f"#{work_item_id} is not among {c_name}'s cached work items")
                return
            if detail.message:
                self.LOG.warning(f"Work item #{detail.id} ({c_name}): {detail.message}; "
                                 "showing the values from the last sync")
                ui.notify(f"{detail.message}. These are the values from the last sync.",
                          type="warning")

            if editor_widget is not None:
                editor_widget.value = detail.description
            self._set_widget_value_safe(state_widget, detail.state, "string")

            # The assignee options for the customer first, so a refresh the
            # customer started can't clear the value set after it; the
            # current assignee is offered too, so it shows and stays.
            if assigned_to_widget is not None:
                if hasattr(assigned_to_widget, "refresh"):
                    await assigned_to_widget.refresh()
                self._offer(assigned_to_widget, detail.assignee)
                self._set_widget_value_safe(assigned_to_widget, detail.assignee, "assignee")
            self._set_widget_value_safe(priority_widget, detail.priority, "int")
            for widget in (assigned_to_widget, priority_widget):
                if widget is not None and getattr(detail, UPDATE_FIELDS[widget.name]) is None:
                    widget.widget.set_value(None)  # unassigned / no priority

            # Current column — readonly display
            current_col = detail.column or ""
            if current_column_widget:
                self._set_widget_value_safe(current_column_widget, current_col, "string")
                current_column_widget.widget.props("readonly outlined")
            loaded.set(detail)

            # Board column options from preloaded cache (API only called once
            # at startup) — the item's own project's board; a task has none.
            # "Move to Column" starts on the current column and is sent only
            # when the user changes it.
            c_type, item_project = detail.type, detail.project
            if c_type in self.DO.task_types(c_name, item_project):
                return
            columns, col_status = await self._board_columns(c_name, c_type, item_project)
            if columns is None:
                self.LOG.warning(f"Could not load board columns for {c_name}/{c_type}")
                return

            if col_status and board_column_widget:
                board_column_widget.widget.options = columns
                board_column_widget.widget.update()
                if current_col and current_col in columns:
                    board_column_widget.widget.value = current_col
                    board_column_widget.widget.update()
            else:
                self.LOG.warning(f"Could not load board columns: {columns}")

        if work_item_widget:
            work_item_widget.on("update:model-value", load_work_item_details)

        return load_work_item_details

    @staticmethod
    def _offer(widget, value) -> None:
        """Add `value` to a select's options when it isn't one, so setting it
        shows it (a select drops a value outside its options on update)."""
        if not value:
            return
        options = widget.widget.options
        if isinstance(options, list) and value not in options:
            widget.widget.options = [*options, value]
        elif isinstance(options, dict) and value not in options:
            widget.widget.options = {**options, value: value}
        else:
            return
        widget.widget.update()

    def setup_add_tab_handlers(self, widgets):
        """
        Set up special event handlers for the Add tab.

        Handles:
        - Auto-populate Source and Contact fields in description editor
        - Preview synchronization

        Args:
            widgets: Dictionary of form widgets
        """
        editor_widget = widgets.get("description_editor")
        preview_widget = widgets.get("description_preview")
        source_widget = widgets.get("source")
        contact_widget = widgets.get("contact_person")
        customer_widget = widgets.get("customer_name")
        work_item_widget = widgets.get("work_item_type")
        board_column_widget = widgets.get("board_column")
        project_widget = widgets.get("tracker_project")

        load_columns_for_customer = None

        # Load board columns when customer is selected
        if customer_widget and board_column_widget:

            async def load_columns_for_customer(e=None):
                c_name = customer_widget.value if customer_widget else None
                b_type = work_item_widget.value if work_item_widget else None
                project = project_widget.value if project_widget is not None else None
                if b_type in self.DO.task_types(c_name, project):
                    board_column_widget.widget.options = []  # no board on the task level
                    board_column_widget.widget.value = None
                    board_column_widget.widget.update()
                    return
                columns, col_status = await self._board_columns(c_name, b_type, project)
                if columns is None:
                    self.LOG.warning(f"Could not load board columns for {c_name}/{b_type}")
                    return

                if col_status and columns:
                    board_column_widget.widget.options = columns
                    board_column_widget.widget.value = None
                    board_column_widget.widget.update()
                else:
                    self.LOG.warning(
                        f"Could not load board columns for add form: {columns}"
                    )

            customer_widget.on("update:model-value", load_columns_for_customer)
            work_item_widget.on("update:model-value", load_columns_for_customer)
            if project_widget is not None:
                project_widget.on("update:model-value", load_columns_for_customer)

        # Initialize preview
        if editor_widget and preview_widget:
            initial_content = editor_widget.value or ""
            preview_widget.set_content(
                helpers.render_and_sanitize_markdown(initial_content)
            )
            # Note: Preview updates automatically via parent-child binding with polling

        # Source/Contact → description sync lives in
        # helpers.setup_template_handling ({{placeholder}}-aware, with a
        # legacy **Source:**/**Contact:** fallback) — a second hardcoded
        # updater here used to duplicate it.

        return load_columns_for_customer

    def _set_widget_value_safe(self, widget, value, value_type="string"):
        """
        Safely set widget value with type-specific handling.

        Args:
            widget: NiceGUI widget to update
            value: Value to set
            value_type: "string", "assignee", or "int"
        """
        if not widget or value is None:
            return

        try:
            if value_type == "assignee":
                # Extract email/display name if the API returned a user object.
                # Combobox widgets accept values outside their options list.
                if isinstance(value, dict):
                    value = value.get("uniqueName", value.get("displayName", ""))
            elif value_type == "int":
                # Priority/select widgets are normalized to string values.
                value = str(int(value))

            widget.set_value(value)
        except Exception as e:
            self.LOG.warning(f"Failed to set widget value (type={value_type}): {e}")
