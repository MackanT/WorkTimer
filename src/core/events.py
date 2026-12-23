"""
Event System for Cross-Thread Communication

Enables safe UI updates from worker threads using NiceGUI's ui.context.
All UI operations from background threads MUST go through this system.
"""

import asyncio
import itertools
import re
import threading
from typing import Callable, Optional
from nicegui import ui
import logging
from datetime import datetime, timezone
from collections import deque

# ── The user's log (spec next-ui-build-5 D8) ─────────────────────────────────
#
# Each user's recent lines, oldest first, shared by their NiceGUI tabs (the Log
# page's history) and GET /api/log — never another user's (v6 Phase 6). Each
# record enters it once: every per-user logger ("<name>.user<key>") carries one
# UserLogHandler, attached when the logger is first set up (user_logger), by a
# tab or the API alike, so the lines are kept with no tab open, and N tabs do
# not store them N times. In single-user mode the root logger carries one more
# for user 1 (attach_root_log), which skips the records a per-user logger
# passed up to it after storing them. main.py attaches it at startup, with the
# console's (attach_console_log), so module and library lines are kept from the
# start, with no tab open (ticket 22). Each line gets a process-wide rising
# `seq`, which the API's polling asks after, and its time (aware, UTC).

LOG_LINES = 2000
"""The lines kept per user."""

_RECENT_LOGS: dict = {}
_seq = itertools.count(1)
_log_lock = threading.Lock()  # the buffers and the seq
_attach_lock = threading.Lock()  # attaching a buffer's handler: once per logger
_STORED = "worktimer_user_log"  # a record's mark: in a user's buffer already


def get_recent_logs(user_key: int):
    """A copy of the user's recent logs (oldest first)."""
    with _log_lock:
        return list(_RECENT_LOGS.get(user_key, ()))


def log_lines_after(user_key: int, after: int) -> tuple[list[dict], int]:
    """The user's lines with a seq above `after`, oldest first, and the
    newest seq in their buffer (0 while it is empty). An `after` above that
    is a page that polled before the server restarted: nothing is after it."""
    with _log_lock:
        lines = list(_RECENT_LOGS.get(user_key, ()))
    last = lines[-1]["seq"] if lines else 0
    return [line for line in lines if line["seq"] > after], last


def _display_name(logger_name: str) -> str:
    # Per-user loggers are named "<name>.user<key>"; the Log page shows <name>.
    return re.sub(r"\.user\d+$", "", logger_name)


def _log_item(record: logging.LogRecord) -> dict:
    """A record as the Log page shows it: its message, level, the server's
    local time as text (NiceGUI's) and the logger's name without .user<key>."""
    return dict(
        message=record.getMessage(),
        level=record.levelname,
        timestamp=datetime.fromtimestamp(record.created).strftime("%Y-%m-%d %H:%M:%S"),
        logger=_display_name(record.name),
    )


class UserLogHandler(logging.Handler):
    """Stores each record in its user's buffer, with the next seq and its
    time: one per per-user logger, and in single-user mode one on the root
    logger (`root`), which leaves out the records stored already."""

    def __init__(self, user_key: int, root: bool = False):
        super().__init__()
        self.user_key = user_key
        self.root = root

    def emit(self, record: logging.LogRecord):
        if self.root and record.__dict__.get(_STORED):
            return  # a per-user logger's, passed up to the root: stored once
        try:
            item = _log_item(record)
            item["time"] = datetime.fromtimestamp(record.created, tz=timezone.utc)
            with _log_lock:
                item["seq"] = next(_seq)
                _RECENT_LOGS.setdefault(self.user_key, deque(maxlen=LOG_LINES)).append(item)
            record.__dict__[_STORED] = True
        except Exception:
            self.handleError(record)


def user_logger(name: str, user_key: int) -> logging.Logger:
    """The user's logger "<name>.user<key>", with the handler that stores its
    lines in their buffer: attached the first time, so a record enters the
    buffer once, whichever app made the logger and however many tabs carry
    their own EventBusLogHandler on it. A logger without a level of its own
    gets INFO, so its lines are kept before a tab opens (a tab's
    AppCore._setup_logger sets INFO, or DEBUG in debug mode)."""
    logger = logging.getLogger(f"{name}.user{user_key}")
    with _attach_lock:
        if not any(isinstance(h, UserLogHandler) for h in logger.handlers):
            logger.addHandler(UserLogHandler(user_key))
            if logger.level == logging.NOTSET:
                logger.setLevel(logging.INFO)
    return logger


def attach_root_log(user_key: int) -> None:
    """Store the root logger's records in the user's buffer, once per
    process: single-user mode only (the root logger carries every library's
    and every user's records). main.py's start_server_log attaches it at
    startup; AppCore._attach_root_logger_handler asks again, and adds none."""
    root = logging.getLogger()
    with _attach_lock:
        if not any(isinstance(h, UserLogHandler) for h in root.handlers):
            root.addHandler(UserLogHandler(user_key, root=True))


CONSOLE_FORMAT = "%(asctime)s | %(levelname)-8s | %(name)-12s :: %(message)s"
CONSOLE_DATE_FORMAT = "%Y-%m-%d %H:%M:%S"


def log_level(debug: bool) -> int:
    """The level the root logger and the console run at: DEBUG in debug
    mode, else INFO."""
    return logging.DEBUG if debug else logging.INFO


def attach_console_log(level: int) -> None:
    """Print the root logger's records on the server console, once per
    process: a root logger that has a stream handler already gets none.
    main.py's start_server_log attaches it at startup in both modes; a tab's
    AppCore._attach_root_logger_handler then adds none (tickets 22, 23)."""
    root = logging.getLogger()
    with _attach_lock:
        if not any(
            isinstance(h, logging.StreamHandler)
            and not isinstance(h, EventBusLogHandler)
            for h in root.handlers
        ):
            console = logging.StreamHandler()
            console.setFormatter(logging.Formatter(CONSOLE_FORMAT, datefmt=CONSOLE_DATE_FORMAT))
            console.setLevel(level)
            root.addHandler(console)


class EventBusLogHandler(logging.Handler):
    """
    Custom logging handler that emits log records to the EventBus.

    This bridges standard Python logging to the EventBus so logs appear in the UI:
    one per tab on each of its user's loggers, feeding that tab's own buffer and
    live lines. The user's shared buffer is UserLogHandler's.
    """

    def __init__(self, event_bus: "EventBus", user_key: int = 1):
        super().__init__()
        self.event_bus = event_bus
        self.user_key = user_key

    def emit(self, record: logging.LogRecord):
        """Emit a log record to the event bus"""
        try:
            # Mark record as forwarded so other handlers can skip duplicates
            try:
                record.__dict__["forwarded_to_ui"] = True
            except Exception:
                pass

            log_item = _log_item(record)
            # Store in per-event-bus recent logs buffer for replay
            try:
                self.event_bus._recent_logs.append(log_item)
            except Exception:
                pass

            self.event_bus.emit("log_message", **log_item)
        except Exception:
            self.handleError(record)


class EventBus:
    """
    Central event bus for cross-thread communication.

    Common patterns:
    - emit(): Fire and forget events
    - register(): Listen for events
    - notify(): Show UI notifications from any thread
    - run_in_ui(): Execute arbitrary code in UI context
    """

    def __init__(self, logger: Optional[logging.Logger] = None):
        self.logger = logger or logging.getLogger("EventBus")
        self._handlers = {}
        self._unique_handlers = {}  # (event_name, key) -> handler, for register_unique()
        self._ui_context = None
        self._recent_logs = deque(maxlen=500)
        # store the main asyncio loop when we capture context so background threads
        # can schedule coroutine execution into the running loop safely
        self._main_loop = None

    def capture_context(self):
        """Capture the current NiceGUI context.

        Safe to call multiple times; if the same client context is already
        captured this is a no-op to avoid repeated logs and duplicate captures.
        Additionally, capture and store the running asyncio loop when available
        so background threads can schedule coroutines into the main loop.
        """
        try:
            client = ui.context.client
            if self._ui_context is client:
                # Already captured the same UI context
                return
            self._ui_context = client
            try:
                # Store the main running loop if we're inside it
                self._main_loop = asyncio.get_running_loop()
            except RuntimeError:
                self._main_loop = None
            self.logger.debug("UI context captured successfully")
        except Exception as e:
            self.logger.error(f"Failed to capture UI context: {e}")

    def register(self, event_name: str, handler: Callable):
        """
        Register an event handler.

        Args:
            event_name: Name of the event to listen for
            handler: Async or sync function to call when event fires

        Returns:
            The handler that was registered (useful for later unregistering)
        """
        if event_name not in self._handlers:
            self._handlers[event_name] = []
        self._handlers[event_name].append(handler)
        self.logger.debug(f"Registered handler for '{event_name}'")
        return handler

    def register_unique(self, event_name: str, handler: Callable, key: str):
        """
        Register a handler, replacing any previous handler registered with the same key.

        Use this from SPA sub-pages: page functions re-run on every navigation, and a
        plain register() there would stack one handler per visit. The key identifies
        the logical subscriber (e.g. "board_page") so re-visits swap the handler
        instead of accumulating.
        """
        prev = self._unique_handlers.get((event_name, key))
        if prev:
            self.unregister(event_name, prev)
        self._unique_handlers[(event_name, key)] = handler
        return self.register(event_name, handler)

    def unregister(self, event_name: str, handler: Callable):
        """Unregister a previously registered handler for an event."""
        handlers = self._handlers.get(event_name, [])
        try:
            handlers.remove(handler)
            self.logger.debug(f"Unregistered handler for '{event_name}'")
        except ValueError:
            self.logger.debug(
                f"Attempted to unregister non-existent handler for '{event_name}'"
            )

    def emit(self, event_name: str, **kwargs):
        """
        Emit an event from any thread.

        Thread-safe and executes handlers in the UI context.

        Args:
            event_name: Name of the event to trigger
            **kwargs: Data to pass to handlers
        """
        if not self._ui_context:
            self.logger.error(f"Cannot emit '{event_name}': No UI context captured")
            return

        handlers = self._handlers.get(event_name, [])
        if not handlers:
            return

        async def execute_handlers():
            """Execute all handlers in the UI context"""
            for handler in handlers:
                try:
                    if asyncio.iscoroutinefunction(handler):
                        await handler(**kwargs)
                    else:
                        handler(**kwargs)
                except Exception as e:
                    self.logger.error(f"Error in handler for '{event_name}': {e}")

        # Execute in UI context — but only when we're already on the UI thread.
        # If called from a background thread, the NiceGUI slot stack is empty and
        # entering _ui_context would corrupt it.  In that case, schedule directly.
        try:
            asyncio.get_running_loop()
            # We're on the UI/async thread — safe to use the context manager.
            with self._ui_context:
                asyncio.create_task(execute_handlers())
        except RuntimeError:
            # Background thread: no running loop here.
            if self._main_loop and self._main_loop.is_running():
                asyncio.run_coroutine_threadsafe(
                    execute_handlers(), self._main_loop
                )
            else:
                try:
                    asyncio.run(execute_handlers())
                except Exception as e:
                    self.logger.error(
                        f"Failed to execute handlers synchronously: {e}"
                    )

    def run_in_ui(self, func: Callable, *args, **kwargs):
        """
        Run any function in the UI context.

        Useful for updating UI elements from background threads.

        Example:
            # From a worker thread:
            event_bus.run_in_ui(lambda: label.set_text("Updated!"))
        """
        if not self._ui_context:
            self.logger.error("Cannot run in UI: No UI context captured")
            return

        async def execute():
            try:
                if asyncio.iscoroutinefunction(func):
                    await func(*args, **kwargs)
                else:
                    func(*args, **kwargs)
            except Exception as e:
                self.logger.error(f"Error running function in UI context: {e}")

        # Same rule as emit(): only enter the NiceGUI slot context on the UI thread.
        # From a background thread, schedule a coroutine that enters it on the loop.
        try:
            asyncio.get_running_loop()
            with self._ui_context:
                asyncio.create_task(execute())
        except RuntimeError:
            if self._main_loop and self._main_loop.is_running():

                async def _execute_in_context():
                    with self._ui_context:
                        await execute()

                asyncio.run_coroutine_threadsafe(_execute_in_context(), self._main_loop)
            else:
                self.logger.error("Cannot run in UI: no running UI loop available")

    def notify(
        self,
        message: str,
        type_: str = "info",
        position: str = "bottom",
        close_button: bool | str = False,
        timeout: float | None = None,
    ):
        """
        Show a notification from any thread.

        This is the primary way to display notifications from worker threads.

        Args:
            message: Notification text
            type_: 'info', 'positive', 'negative', 'warning'
            position: 'top', 'bottom', 'left', 'right', 'center', etc.
            close_button: Whether to show a close button (or its label)
            timeout: Seconds before auto-dismiss; 0 = sticky until closed;
                None = NiceGUI's default

        Example:
            # From a worker thread:
            event_bus.notify("Data loaded successfully!", type_="positive")
        """
        if not self._ui_context:
            self.logger.error("Cannot show notification: No UI context captured")
            return

        def show_notification():
            kwargs = {} if timeout is None else {"timeout": timeout}
            ui.notify(
                message, type=type_, position=position,
                close_button=close_button, **kwargs,
            )

        # Same rule as emit(): entering the slot context from a background thread
        # corrupts the NiceGUI slot stack — schedule onto the main loop instead.
        try:
            asyncio.get_running_loop()
            with self._ui_context:
                show_notification()
        except RuntimeError:
            if self._main_loop and self._main_loop.is_running():

                def _notify_in_context():
                    with self._ui_context:
                        show_notification()

                self._main_loop.call_soon_threadsafe(_notify_in_context)
            else:
                self.logger.error("Cannot show notification: no running UI loop available")

    def clear_handlers(self, event_name: Optional[str] = None):
        """
        Clear event handlers.

        Args:
            event_name: If provided, clear only this event's handlers.
                       If None, clear all handlers.
        """
        if event_name:
            self._handlers.pop(event_name, None)
            self.logger.debug(f"Cleared handlers for '{event_name}'")
        else:
            self._handlers.clear()
            self.logger.debug("Cleared all event handlers")

    def get_recent_logs(self):
        """Return a list of recent logs (oldest first)."""
        return list(self._recent_logs)


class PageEventBus(EventBus):
    """
    Per-page event bus that auto-captures context on initialization.

    Use this when you want a separate event bus per page/client.
    """

    def __init__(self, logger: Optional[logging.Logger] = None):
        super().__init__(logger)
        # Auto-capture context when created inside a page
        try:
            self.capture_context()
        except Exception:
            pass  # Context will be captured manually if needed
