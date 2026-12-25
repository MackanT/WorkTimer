"""
Generalized UI Components used throughout the application.
"""

import asyncio
import logging

from nicegui import ui, app
from contextlib import contextmanager
from .. import api
from ..helpers import UI_STYLES


logger = logging.getLogger(__name__)

# The new front end's pages (spec next-ui-build-1, decisions 7 and 21; spec
# next-ui-build-4 D10; spec next-ui-build-5 D10; spec next-ui-build-7 D9): with
# the switch on (WORKTIMER_NEXT_UI=1), the nav gets one more button after each
# page that has moved, to its page in the new front end — another app, so a
# full page load, never a NiceGUI sub page. NiceGUI keeps its own pages until
# 7.0.0.
NEXT_TIME_PATH = "/next/time"
NEXT_TIME_LABEL = "Time Tracker (new)"
NEXT_BOARD_PATH = "/next/board"
NEXT_BOARD_LABEL = "Board (new)"
NEXT_REPORTS_PATH = "/next/reports"
NEXT_REPORTS_LABEL = "Reports (new)"
NEXT_SETTINGS_PATH = "/next/settings"
NEXT_SETTINGS_LABEL = "Settings (new)"
NEXT_ICON = "fiber_new"
# The nav items they follow (config/config_ui.yml's navigation).
TIME_TRACKER_PATH = "/time"
BOARD_PATH = "/board"
REPORTS_PATH = "/reports"
SETTINGS_PATH = "/settings"
# {NiceGUI page: (the new button's label, its page in the new front end)}.
NEXT_PAGES = {
    TIME_TRACKER_PATH: (NEXT_TIME_LABEL, NEXT_TIME_PATH),
    BOARD_PATH: (NEXT_BOARD_LABEL, NEXT_BOARD_PATH),
    REPORTS_PATH: (NEXT_REPORTS_LABEL, NEXT_REPORTS_PATH),
    SETTINGS_PATH: (NEXT_SETTINGS_LABEL, NEXT_SETTINGS_PATH),
}


class NavigationBar:
    """
    Provides a consistent top banner navigation for all pages.
    Manages navigation bar state and rendering
    """

    def __init__(self, theme: dict, navigation_config: dict):
        self.theme = theme
        self.navigation_config = navigation_config
        self.buttons = {}
        self.active_path = None
        self.on_navigate = None
        self._active_timers_row = None
        self._update_badge = None
        # {nav path: [(label, icon, async_handler), …]} — a nav item with an
        # entry here renders as a dropdown menu (opens dialogs) instead of a
        # page link. Set BEFORE render() (e.g. the Data entity menu).
        self.menu_providers: dict = {}

    def render(self) -> None:
        """
        Create the top navigation banner with buttons to all main areas.
        Uses app.storage.client to ensure navigation is only created once per client session.
        """
        try:
            if app.storage.client.get("navigation_created", False):
                return
            app.storage.client["navigation_created"] = True
            
            nav_config = self.navigation_config
            
            nav_items = []
            for row in nav_config.values():
                if row.get("enabled", True):
                    nav_items.append(row)

            nav_text = self.theme.get("muted")
            nav_hover = self.theme.get("toolbar_bg")

            # Create header-like navigation bar using regular elements
            with (
                ui.header()
                .classes("items-center")
                .style(
                    f"background-color: {self.theme.get('dark_page', '#0f172a')} !important;"
                    "overflow: hidden !important;"
                )
                .props("flat")
            ):
                with ui.row().classes("items-center gap-1 flex-nowrap overflow-x-auto w-full wt-nav-scroll py-1").style(
                    "scrollbar-width: none;"  # hide scrollbar (Firefox)
                    "-ms-overflow-style: none;"  # hide scrollbar (IE/Edge)
                ):
                    ui.label("WorkTimer").classes("text-h6 text-white font-bold mr-4 shrink-0")

                    # Navigation buttons
                    for item in nav_items:
                        menu_entries = self.menu_providers.get(item["path"])
                        if menu_entries:
                            # Dropdown item — opens dialogs over the current
                            # page instead of navigating anywhere.
                            button = ui.button(
                                item["label"], icon=item["icon"]
                            ).props("flat")
                            button.classes(
                                f"text-{nav_text} hover:bg-{nav_hover} shrink-0"
                            )
                            with button:
                                with ui.menu().props("auto-close"):
                                    for m_label, m_icon, m_handler in menu_entries:
                                        with ui.menu_item(on_click=m_handler):
                                            with ui.row().classes(
                                                "items-center gap-2 no-wrap"
                                            ):
                                                ui.icon(m_icon, size="xs")
                                                ui.label(m_label)
                            continue

                        def create_click_handler(path):
                            def handler():
                                self.set_active(path, self.theme)
                                if self.on_navigate:
                                    asyncio.create_task(self.on_navigate())
                                ui.navigate.to(path)

                            return handler

                        button = ui.button(
                            item["label"],
                            icon=item["icon"],
                            on_click=create_click_handler(item["path"]),
                        ).props("flat")

                        button.classes(f"text-{nav_text} hover:bg-{nav_hover} shrink-0")

                        # Store button reference
                        self.buttons[item["path"]] = button

                        if item["path"] in NEXT_PAGES and api.enabled():
                            label, next_path = NEXT_PAGES[item["path"]]
                            self._render_next_button(label, next_path, nav_text, nav_hover)

                    # Active timers section — right side of nav bar
                    ui.space()
                    self._active_timers_row = (
                        ui.row().classes("items-center gap-1 mr-2 shrink-0")
                    )

                    # Update available badge (empty = hidden, populated by set_update_available)
                    self._update_badge = (
                        ui.row().classes("items-center gap-1 mr-2 shrink-0")
                    )

            # Set initial active state based on current path
            current_path = app.storage.client.get("current_path", "/time")
            self.set_active(current_path, self.theme)

        except Exception as e:
            logger.exception(f"[Navigation] ERROR creating navigation: {e}")

    def _render_next_button(self, label: str, path: str, nav_text: str, nav_hover: str) -> None:
        """A page of the new front end ("Time Tracker (new)", "Board (new)",
        "Reports (new)", "Settings (new)"). Its click loads `path` in the tab
        (the client's `open`): ui.navigate.to and a plain link would go through
        ui.sub_pages first, which has no such page. Never the active button, so
        not in self.buttons."""
        button = ui.button(
            label,
            icon=NEXT_ICON,
            on_click=lambda e: e.client.open(path),
        ).props("flat")
        button.classes(f"text-{nav_text} hover:bg-{nav_hover} shrink-0")

    # A running timer's pill; a long one (past the user's limit) is red.
    TIMER_PILL_CLASSES = "text-xs border px-2 py-0.5 rounded-full whitespace-nowrap"
    TIMER_PILL_COLOURS = "text-green-300 border-green-600"
    LONG_TIMER_PILL_COLOURS = "text-red-300 border-red-600"

    def set_active_timers(self, names: list[str], long=()) -> None:
        """Update the nav bar active timer pills and the Time button icon/glow.

        Args:
            names: the running timers' labels ("Customer / Project").
            long: the labels of those running past the user's long-timer
                limit — their pills turn red (6.4.0, D25).
        """
        btn = self.buttons.get("/time")
        active = bool(names)
        long = set(long or ()) & set(names or ())

        if btn:
            if active:
                btn.props("icon=timer")
                glow = self.theme.get("negative" if long else "info")
                btn.style(f"box-shadow: 0 0 0 2px {glow}; border-radius: 4px;")
            else:
                btn.props("icon=schedule")
                btn.style("box-shadow: none;")

        if self._active_timers_row is None:
            return
        self._active_timers_row.clear()
        if not active:
            return
        with self._active_timers_row:
            ui.icon("timer", size="xs").classes(
                ("text-red-400" if long else "text-green-400") + " shrink-0")
            for name in names:
                pill = ui.label(name).classes(
                    f"{self.TIMER_PILL_CLASSES} "
                    + (self.LONG_TIMER_PILL_COLOURS if name in long else self.TIMER_PILL_COLOURS)
                )
                if name in long:
                    pill.tooltip("Running longer than your limit (Settings → Data)")

    def set_timer_active(self, active: bool, tooltip_lines: list[str] | None = None):
        """Legacy shim — delegates to set_active_timers."""
        self.set_active_timers(tooltip_lines or [] if active else [])

    def set_update_available(self, version: str | None, on_click=None) -> None:
        """Show or hide the update badge in the nav bar right side.

        Args:
            version: Latest version string to display, or None/empty to hide.
            on_click: optional handler (e.g. a what's-new preview) — makes the
                badge clickable.
        """
        if self._update_badge is None:
            return
        self._update_badge.clear()
        if not version:
            return
        # Tell the user the right update command for HOW they run the app:
        # Docker needs a rebuild (new dependencies!), bare metal just pulls
        # (uv run syncs dependencies automatically).
        import os

        in_docker = bool(os.getenv("WORKTIMER_DOCKER")) or os.path.exists(
            "/.dockerenv"
        )
        update_cmd = (
            "docker compose up -d --build"
            if in_docker
            else "git pull, then restart (uv run syncs dependencies)"
        )
        with self._update_badge:
            ui.icon("upgrade", size="xs").classes("text-amber-400 shrink-0")
            pill = (
                ui.label(f"v{version} available")
                .classes(
                    "text-xs text-amber-300 border border-amber-600"
                    " px-2 py-0.5 rounded-full whitespace-nowrap"
                )
                .tooltip(
                    f"Update with: {update_cmd}"
                    + (" — click to see what's new" if on_click else "")
                )
            )
            if on_click:
                pill.classes("cursor-pointer").on("click", on_click)

    def set_active(self, path: str, theme: dict):
        """Update the active navigation button"""
        self.active_path = path
        nav_active = theme.get("accent")
        nav_text = theme.get("muted")
        nav_hover = theme.get("toolbar_bg")

        for btn_path, btn in self.buttons.items():
            # Remove all potential classes
            btn.classes(
                remove=f"bg-{nav_active} text-white text-{nav_text} hover:bg-{nav_hover}"
            )

            # Apply correct classes
            if btn_path == path:
                btn.classes(add=f"bg-{nav_active} text-white")
            else:
                btn.classes(add=f"text-{nav_text} hover:bg-{nav_hover}")


def toolbar_divider(theme):
    ui.element("div").classes(f"h-6 w-px shrink-0 bg-{theme.get('divider')}")


TOOLBAR_HEIGHT_PX = 56


@contextmanager
def toolbar(theme):
    """Toolbar component - fixed height, shrinks to its natural size in flex column."""
    with (
        ui.row()
        .classes(
            f"wt-toolbar wt-toolbar-scroll w-full shrink-0 items-center gap-6 px-6 bg-{theme.get('toolbar_bg')} rounded-md flex-nowrap overflow-x-auto"
        )
        .style(
            f"height: {TOOLBAR_HEIGHT_PX}px; min-height: {TOOLBAR_HEIGHT_PX}px; max-height: {TOOLBAR_HEIGHT_PX}px; box-sizing: border-box;"
            " scrollbar-width: none; -ms-overflow-style: none;"
        )
    ):
        yield


@contextmanager
def toolbar_group(theme, label: str | None = None, divider_after: bool = True):
    with ui.element("div").classes("flex shrink-0 items-center gap-2"):
        if label is not None:
            ui.label(label).classes(
                f"text-xs text-{theme.get('accent')} uppercase tracking-wide whitespace-nowrap"
            )
        yield
    if divider_after:
        toolbar_divider(theme)


def datetime_input(label: str | None = None, value: str = "", *, date_only: bool = False,
                   on_change=None) -> ui.input:
    """A date-time field shown the same on every computer — 'YYYY-MM-DD HH:MM',
    24-hour (or 'YYYY-MM-DD') — typed, or picked from a calendar and a clock.
    A native datetime-local field follows each PC's regional settings (AM/PM
    on some). `on_change` fires once the value is complete, not per keystroke."""
    mask = "YYYY-MM-DD" if date_only else "YYYY-MM-DD HH:mm"
    length = len("2026-01-31" if date_only else "2026-01-31 23:59")

    def _changed(e):
        if on_change is not None and len(str(e.value or "")) == length:
            return on_change(e)

    with ui.input(label, value=value, on_change=_changed).props(
        f'mask="{"####-##-##" if date_only else "####-##-## ##:##"}"'
    ) as field:
        with ui.menu().props("no-parent-event") as menu:
            with ui.row().classes("no-wrap gap-0"):
                ui.date(mask=mask).bind_value(field)
                if not date_only:
                    ui.time(mask=mask).props("format24h").bind_value(field)
        with field.add_slot("append"):
            ui.icon("event" if date_only else "schedule").classes("cursor-pointer").on(
                "click", menu.open)
    return field


def segmented_chips(theme, options, active_value, on_select) -> None:
    """A row of pill buttons in the shared "chip" style (as on the board's type
    filter): the active option is filled with the accent colour, the rest are
    outlined.

    Args:
        theme: the app theme dict.
        options: list of (value, label) pairs.
        active_value: the currently-selected value (filled).
        on_select: callable(value) fired on click (may be async).
    """
    chip_style = UI_STYLES.get_widget_style("query_chip")
    with ui.row().classes("gap-2 items-center shrink-0 no-wrap"):
        for value, label in options:
            btn = ui.button(label, on_click=lambda e, v=value: on_select(v))
            if value == active_value:
                btn.props(f"unelevated dense no-caps color={theme.get('accent')}")
            else:
                btn.props("outline dense no-caps").classes(
                    chip_style["classes"]
                ).style(chip_style["style"])


@contextmanager
def entity_card_shell(constrain_width: bool = True):
    """Top level card shell for entity cards (customers/projects).

    Fills the available height of its flex-row parent.

    Args:
        constrain_width: If True, applies max-width constraint (for time_tracking cards).
                        If False, uses full width (for task forms in splitter panel).
    """

    base_classes = "w-full mx-auto mb-2 p-4"

    with (
        ui.card()
        .classes(f"{base_classes} rounded-md")
        .style(
            "display:flex; flex-direction:column; height:100%; min-width:280px; box-sizing:border-box;"
        )
        .props("flat")
    ):
        # Apply width constraints only when needed (time_tracking page)
        if constrain_width:
            column_style = UI_STYLES.get_inline_style("time_tracking", "customer_card")
            column_classes = f"{UI_STYLES.get_layout_classes('time_tracking_customer_column')} flex-1 min-h-0"
        else:
            # Full width mode: stretch children to fill available width
            column_style = "width: 100%; align-items: stretch;"
            column_classes = "flex-1 min-h-0 w-full"

        with ui.column().classes(column_classes).style(column_style):
            yield


@contextmanager
def entity_card_header():
    """Header row with left/right slots"""
    with (
        ui.row()
        .classes(UI_STYLES.get_layout_classes("time_tracking_customer_header"))
        .style(UI_STYLES.get_inline_style("time_tracking", "customer_header"))
        .classes("justify-between")
    ):
        yield


@contextmanager
def entity_card_content():
    """Scrollable content area"""
    with (
        ui.element()
        .classes("w-full overflow-auto flex-1 min-h-0")
        .style("padding-right: 1rem; scrollbar-gutter: stable;")
    ):
        yield


@contextmanager
def page_card(scrollable: bool = True):
    """Full-height main page card.

    Fills the remaining vertical space in the page's flex column via the
    .wt-page-content class (defined in main.py global CSS).

    Args:
        scrollable: Whether to enable vertical scrolling (default: True).
                    Non-scrollable cards use an inner flex column so children
                    can in turn use flex-fill to take remaining space.
    """
    overflow_style = "overflow-y: auto;" if scrollable else "overflow-y: hidden;"
    inner_flex = "" if scrollable else "display: flex; flex-direction: column;"

    with (
        ui.card()
        .classes("wt-page-content mx-4 my-2 rounded-md flex flex-col")
        .style(f"width: calc(100% - 2rem); box-sizing: border-box; {overflow_style} {inner_flex}")
        .props("flat")
    ):
        yield
