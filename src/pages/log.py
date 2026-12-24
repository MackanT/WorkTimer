"""
Log Page

Display application logs with real-time updates via event bus.
Uses per-client AppCore and event-driven updates.

Its lines' times, and its download's name, are on the user's clock
(core.timezone), never the server's (next-ui-build-6 D6), as GET /api/log
answers them.
"""

from collections import Counter
from datetime import datetime, tzinfo

from nicegui import ui
from .. import clock
from ..core.app import AppCore
from ..core.events import get_recent_logs
from ..helpers import UI_STYLES
from ..ui.elements import toolbar, toolbar_group, page_card

TIME_FORMAT = "%Y-%m-%d %H:%M:%S"


def line_time(item: dict, zone: tzinfo) -> str:
    """A log line's time, "YYYY-MM-DD HH:MM:SS" on the clock of `zone` (the
    user's, core.timezone). A line of the user's buffer carries its moment
    (`time`, aware); a line a tab's event bus hands over carries only its
    `timestamp`, the server's clock as text (src/core/events.py), and is read
    on that clock, as settings._fmt_time reads a sync stamp. A text that is
    no time is shown as it is."""
    moment = item.get("time")
    if isinstance(moment, datetime) and moment.tzinfo is not None:
        return moment.astimezone(zone).strftime(TIME_FORMAT)
    text = str(item.get("timestamp") or "")
    try:
        return datetime.strptime(text, TIME_FORMAT).astimezone(zone).strftime(TIME_FORMAT)
    except ValueError:
        return text


def line_text(item: dict, zone: tzinfo) -> str:
    """A log line as the page shows it and the download holds it, its time on
    the clock of `zone` (the user's)."""
    return (f"{line_time(item, zone)} | {item.get('level') or 'INFO':<8} | "
            f"{item.get('logger') or 'App':<9} :: {item.get('message', '')}")


def log_file_name(zone: tzinfo) -> str:
    """The download's name, worktimer_log_<date>_<time>.txt, stamped on the
    clock of `zone` (the user's)."""
    return f"worktimer_log_{clock.now_local(zone).strftime('%Y%m%d_%H%M%S')}.txt"


async def log_page():
    """Log page - displays application logs

    Note: No @ui.page decorator - accessed via SPA sub_pages in root.py
    Direct access to /log is handled by redirect in root.py
    """

    # Get or create AppCore for this client
    core = await AppCore.get_or_initialize()

    log_page_config = core.ui_config.get("log_page", {})
    log_colors = log_page_config.get('log', {}).get('log_colors', {})

    def render_toolbar() -> tuple[ui.select, ui.button, ui.button]:
        """Render control panel - stable across data refreshes."""
        with toolbar(core.theme):
            with toolbar_group(core.theme, divider_after=False):
                ui.icon("terminal", size="md").classes(f"text-{core.theme.get('accent')}")
                ui.label("Application Log").classes(UI_STYLES.get_layout_classes("page_title"))
            ui.space()

            with toolbar_group(core.theme, divider_after=False):
                filter_select = (
                    ui.select(
                        options=["All", "AppCore", "Database", "DevOps", "EventBus"],
                        value="All",
                        label="Filter by Source",
                    )
                    .classes("w-40")
                    .props("dense")
                )

                save_button = (
                    ui.button("Save to File", icon="download").props("flat").classes("h-9")
                )

                clear_button = (
                    ui.button("Clear Log", icon="clear").props("flat").classes("h-9")
                )

        return filter_select, save_button, clear_button

    filter_select, save_button, clear_button = render_toolbar()

    # Filter state
    selected_filter = {"value": "All"}

    with page_card(scrollable=False):
        log_widget = (
            ui.log(max_lines=None)
            .classes(UI_STYLES.get_widget_style("log_textarea")["base"] + " flex-1")
            .style(
                "min-height: 0; overflow-y: auto; overflow-x: auto; width: 100%; min-width: 100%;"
            )
        )

        # How many lines of each (timestamp, logger, message) push_history has
        # shown whose live copy has not come yet: a line logged just before the
        # history was read is in it, and its live push, which the event bus
        # runs later, takes one count and is skipped. Every other live line
        # shows, a repeat in the same second included (the time has whole
        # seconds only), so this counts and is no set (ticket 19).
        from_history: Counter = Counter()

        def push_history(filter_value: str = "All"):
            """Render global + client-local log history (deduped, optionally filtered).

            Shared by the initial load and the filter handler so both show the
            same merged set — the old filter re-render dropped local entries.
            The tab's own buffer holds copies of the user's buffer's lines: its
            n-th line with a key is the user's buffer's n-th, so it shows only
            when the user's buffer has fewer than n. Lines repeated within one
            buffer all show.
            """
            from_history.clear()
            try:
                sources = [get_recent_logs(core.user_key), list(core.log_buffer)]
            except Exception:
                sources = []
            for source in sources:
                copies: Counter = Counter()
                for item in source:
                    if filter_value != "All":
                        if filter_value.lower() not in str(item.get("logger", "")).lower():
                            continue
                    key = (
                        item.get("timestamp"),
                        item.get("logger"),
                        item.get("message"),
                    )
                    copies[key] += 1
                    if copies[key] <= from_history[key]:
                        continue  # shown from the other buffer already
                    from_history[key] += 1
                    formatted = line_text(item, core.timezone)
                    color = log_colors.get(item.get("level", "INFO"), "white")
                    try:
                        log_widget.push(formatted, classes=f"text-{color}")
                    except Exception:
                        log_widget.push(formatted)

        # Load historical logs (no filter applied initially)
        push_history()

        # Register handler for NEW logs (only during this page visit)
        def on_new_log(
            message: str,
            level: str = "INFO",
            timestamp: str = "",
            logger: str = "App",
        ):
            # The event bus runs this in a task of its own, outside every
            # NiceGUI slot, so `context.client` would raise: whether the tab
            # is still there comes from the log widget's own client.
            try:
                client = log_widget.client
                if log_widget.is_deleted or client.id not in client.instances:
                    return  # page left or tab closed, skip silently
            except Exception:
                return  # the client is gone, skip

            # Check filter
            if selected_filter["value"] != "All":
                if selected_filter["value"].lower() not in logger.lower():
                    return  # Skip this log entry

            key = (timestamp, logger, message)
            if from_history[key] > 0:
                from_history[key] -= 1
                return  # the live copy of a line the history has shown

            formatted = line_text(
                {"timestamp": timestamp, "level": level, "logger": logger,
                 "message": message},
                core.timezone,
            )
            color = log_colors.get(level, "white")
            try:
                log_widget.push(formatted, classes=f"text-{color}")
            except Exception:
                # Widget is dead/destroyed, ignore silently
                pass

        # register_unique: SPA navigation re-runs this page function without firing
        # on_disconnect — a plain register() would stack one handler per visit.
        core.event_bus.register_unique("log_message", on_new_log, key="log_page")

        # Re-apply filter handler when filter changes
        def apply_filter():
            try:
                # Update the selected filter value
                selected_filter["value"] = filter_select.value

                log_widget.clear()
                push_history(selected_filter["value"])
                ui.notify(
                    f"Filter applied: {selected_filter['value']}", type="info"
                )
            except Exception as e:
                core.logger.error(f"[Log] Error applying filter: {e}")

        # Bind filter change
        filter_select.on("update:model-value", apply_filter)

        # Clear handler - clears widget only, not the buffer. What the history
        # showed is gone with it, so every live line after the clear shows.
        def clear_log():
            from_history.clear()
            try:
                log_widget.clear()
                log_widget.push("--- Log cleared ---", classes="text-gray-400")
            except Exception:
                pass
            ui.notify("Log display cleared", type="info")

        clear_button.on_click(clear_log)

        # Save to file handler
        def save_log_to_file():
            try:
                logs = get_recent_logs(core.user_key)

                # The lines and the name on the user's clock, as shown
                log_text = "\n".join(line_text(item, core.timezone) for item in logs)
                filename = log_file_name(core.timezone)

                # Trigger download
                ui.download(log_text.encode("utf-8"), filename)
                ui.notify(f"Log saved to {filename}", type="positive")
            except Exception as e:
                ui.notify(f"Error saving log: {e}", type="negative")

        save_button.on_click(save_log_to_file)

        # Cleanup handler when user navigates away or disconnects
        def cleanup():
            core.event_bus.unregister("log_message", on_new_log)
            core.logger.debug("Log page handler unregistered")

        ui.context.client.on_disconnect(cleanup)
