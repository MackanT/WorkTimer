"""
Application Core - Per-Client Instance Management

Each client gets their own AppCore instance with isolated state.
This enables true multi-client support with no shared state pollution.
"""

import logging
import time
from collections import deque
from typing import Optional, Dict

import asyncio
from zoneinfo import ZoneInfo

from nicegui import app, ui

from .. import clock
from ..auth import AuthError
from ..config import ConfigLoader
from ..pg_connection import LOCAL_USER
from ..ui.elements import NavigationBar
from .events import PageEventBus, attach_console_log, attach_root_log, log_level, user_logger

# Module-level storage for AppCore instances (per-client, by client ID)
_app_cores: Dict[str, "AppCore"] = {}

# One ready tracker engine per user, shared by that user's tabs and the API
# — so a reconnect doesn't re-initialize (and re-sync), and no user is ever
# served another's tracker connections (v6 Phase 6). Keyed by user key.
_tracker_engines: Dict[int, object] = {}
_tracker_init_locks: Dict[int, asyncio.Lock] = {}
# How often each user's engine was dropped by force_tracker_reinit: an engine
# still connecting when that happens is not adopted.
_tracker_resets: Dict[int, int] = {}

# How long connecting a user's trackers may take before it is given up and
# retried on the next navigation. Connecting only: the first sync runs after
# it, in the background, however long it takes.
TRACKER_CONNECT_TIMEOUT = 30.0

# What starting a user's tracker engine came to (start_tracker_engine).
CONNECTED = "connected"
NOT_CONNECTED = "not connected"  # timed out or failed: the next try connects again
NO_CUSTOMERS = "no customers"  # no customer with tracker credentials
REPLACED = "replaced"  # force_tracker_reinit dropped it while it connected

# The pause after a start of a user's engine that did not connect (spec
# next-ui-build-1 B18): when it ended, on time.monotonic(), and how —
# NOT_CONNECTED or NO_CUSTOMERS. For TRACKER_RETRY_PAUSE seconds after a
# NOT_CONNECTED no start runs for that user, from the API or one of their
# tabs; the API holds back after NO_CUSTOMERS too (a tab keeps that in its own
# flag). force_tracker_reinit clears it. Keyed by user key.
_tracker_not_connected: Dict[int, tuple] = {}
TRACKER_RETRY_PAUSE = 60.0
API_PAUSE = (NOT_CONNECTED, NO_CUSTOMERS)  # what holds the API's starts back
# The API's background start of each user's engine (start_tracker_engine_in_background).
_tracker_background_starts: Dict[int, asyncio.Task] = {}


def get_tracker_engine(user_key: int):
    """The user's ready tracker engine (or None), without a client context —
    for plain HTTP endpoints, where AppCore's client-scoped lookup fails."""
    return _tracker_engines.get(user_key)


def tracker_paused(user_key: int, outcomes=(NOT_CONNECTED,)) -> float:
    """The seconds left of the user's pause when their last start ended in
    one of `outcomes` less than TRACKER_RETRY_PAUSE ago, else 0: no start
    runs for them meanwhile. A tab asks about NOT_CONNECTED, the API about
    NO_CUSTOMERS too."""
    ended = _tracker_not_connected.get(user_key)
    if ended is None or ended[1] not in outcomes:
        return 0.0
    return max(0.0, TRACKER_RETRY_PAUSE - (time.monotonic() - ended[0]))


def _tracker_lock(user_key: int) -> asyncio.Lock:
    """The user's tracker start lock: one start at a time per user, whichever
    app asks."""
    return _tracker_init_locks.setdefault(user_key, asyncio.Lock())


def start_tracker_engine_in_background(user_key: int, query_engine) -> bool:
    """Start the user's tracker engine for the API without waiting for it
    (spec next-ui-build-1 B18): a background task runs tracker_engine_for,
    one at a time per user. True when an engine is ready or starting, False
    within the pause after a start that did not connect (API_PAUSE), when
    nothing is started."""
    if user_key in _tracker_engines:
        return True
    if tracker_paused(user_key, API_PAUSE):
        return False
    task = _tracker_background_starts.get(user_key)
    if task is None or task.done():
        _tracker_background_starts[user_key] = asyncio.create_task(
            _start_in_background(user_key, query_engine))
    return True


def reset_tracker_engine(user_key: int, *also) -> None:
    """Drop the user's tracker engine, so the next start makes a new one:
    force_tracker_reinit's resets, which the API shares (spec next-ui-build-2
    C8). It counts a reset, so an engine still connecting is never adopted
    (its start ends REPLACED); ends the user's pause after a start that did
    not connect, so the next start runs at once; and drops their ready
    engine, whose hourly and nightly syncs stop, a first sync still running
    too, as do those of `also` (a tab's own engine)."""
    _tracker_resets[user_key] = _tracker_resets.get(user_key, 0) + 1
    _tracker_not_connected.pop(user_key, None)
    old = [_tracker_engines.pop(user_key, None), *also]
    for engine in {id(e): e for e in old if e is not None}.values():
        engine.stop_scheduled_updates()


def restart_tracker_engine_in_background(user_key: int, query_engine) -> None:
    """The API's restart of the user's tracker connection, after a change to
    their customers' trackers (spec next-ui-build-2 C8): reset_tracker_engine,
    then a new start in the background (start_tracker_engine_in_background),
    never waited for. A start still connecting (the API's or a tab's) ends
    REPLACED, and the new one runs after it, under the user's tracker lock.
    The user's NiceGUI tabs are not told (decision 22): a tab that adopted the
    old engine keeps it until it is reloaded."""
    reset_tracker_engine(user_key)
    # The API's start under way, if any, is replaced: a new one is made.
    _tracker_background_starts.pop(user_key, None)
    start_tracker_engine_in_background(user_key, query_engine)


async def _start_in_background(user_key: int, query_engine):
    """The API's background start: an error is logged and starts the pause,
    as a connect that failed."""
    resets = _tracker_resets.get(user_key, 0)
    try:
        await tracker_engine_for(user_key, query_engine)
    except Exception as e:
        user_logger("AppCore", user_key).warning(f"Starting the trackers failed: {e}")
        _not_connected(user_key, resets, NOT_CONNECTED)


async def tracker_engine_for(user_key: int, query_engine=None, start=None):
    """The user's ready tracker engine, started when there is none — by a
    NiceGUI tab or the API alike (spec next-ui-build-1 B7, decision 23), so a
    user has one engine whichever app started it.

    Starting connects the user's trackers within TRACKER_CONNECT_TIMEOUT and
    adopts the engine for the user; its first sync then runs in the
    background (`engine.syncing`), as start_tracker_engine describes. One
    start at a time per user: a caller that finds a start under way waits for
    it and gets its engine. `start` is a tab's own start (AppCore's: its
    retry cooldown and internet check first), run under the same lock; without
    it a new TrackerEngine over `query_engine` is started.

    None when no engine is ready after the start: none was started, or it
    did not connect (no customer with a tracker, a timeout, an error); the
    next call tries again. Without `start`, nothing is started within the
    pause after a start that did not connect (tracker_paused, API_PAUSE): a
    caller that waited for a start that failed does not try again at once."""
    engine = _tracker_engines.get(user_key)
    if engine is not None:
        return engine
    async with _tracker_lock(user_key):
        if user_key not in _tracker_engines:
            if start is not None:
                await start()
            elif not tracker_paused(user_key, API_PAUSE):
                await _start_new_engine(user_key, query_engine)
        return _tracker_engines.get(user_key)


async def _start_new_engine(user_key: int, query_engine) -> str:
    """Start a new engine for the user over their data layer `query_engine`,
    its logs on the user's own loggers (their Log, in either app, shows them:
    stored with no tab open too, spec next-ui-build-5 D8)."""
    from ..globals import TrackerEngine

    engine = TrackerEngine(query_engine=query_engine,
                           log_engine=user_logger("DevOps", user_key))
    return await start_tracker_engine(user_key, engine, user_logger("AppCore", user_key))


async def start_tracker_engine(user_key: int, engine, log: logging.Logger,
                               still_wanted=None, tab: Optional["AppCore"] = None) -> str:
    """Connect the user's trackers on `engine`, then sync them in the
    background; what it came to: CONNECTED, NOT_CONNECTED, NO_CUSTOMERS or
    REPLACED. Run under the user's tracker lock (tracker_engine_for).

    TRACKER_CONNECT_TIMEOUT covers connecting only. With a connection the
    engine is adopted for the user, board columns are preloaded and the
    scheduled syncs start; the first sync then runs as a background task
    the timeout never cancels — a first sync slower than the timeout used
    to be cancelled and retried on every navigation, so it never ended.
    "devops_refreshed" is emitted on the user's tabs (and `tab`, the one
    starting it) once connected and again when the first sync ends.

    The engine is dropped, REPLACED, when force_tracker_reinit drops the
    user's engine meanwhile (a customer was added: the new engine's start
    takes over), or when `still_wanted()` turns False.

    NOT_CONNECTED and NO_CUSTOMERS start the user's pause (tracker_paused),
    unless force_tracker_reinit ran meanwhile: the start it asked for runs.
    """
    resets = _tracker_resets.get(user_key, 0)

    def replaced() -> bool:
        if _tracker_resets.get(user_key, 0) == resets and (still_wanted is None
                                                           or still_wanted()):
            return False
        engine.syncing = False
        return True

    try:
        log.info("Connecting the trackers")
        await asyncio.wait_for(engine.setup_manager(), timeout=TRACKER_CONNECT_TIMEOUT)
    except asyncio.TimeoutError:
        log.warning("Connecting the trackers timed out — will retry on next navigation")
        return _not_connected(user_key, resets, NOT_CONNECTED)
    except Exception as e:
        log.warning(f"DevOps initialization failed: {e}")
        return _not_connected(user_key, resets, NOT_CONNECTED)

    if replaced():
        return REPLACED
    if engine.manager is None or not engine.manager.clients:
        log.warning("No customers with tracker credentials — "
                    "will only retry when a customer is added")
        return _not_connected(user_key, resets, NO_CUSTOMERS)

    engine.syncing = True  # until its first sync ends
    try:
        await engine.load_df()  # what's cached shows while the first sync runs
    except Exception as e:
        log.warning(f"Could not load the cached work items: {e}")
    if replaced():
        return REPLACED
    _tracker_engines[user_key] = engine
    _tracker_not_connected.pop(user_key, None)
    log.info(f"DevOps connected — {len(engine.manager.clients)} customer(s)")

    # Warm the Kanban board's column-order cache now (once per engine) so the
    # board is correct on its very first render instead of only after a user
    # opens a work-item dialog (see src/pages/board.py _column_order fallback).
    from ..ui.work_item_handlers import WorkItemHandlers

    engine.preload_started = True
    try:
        await WorkItemHandlers(engine, log).preload_cached_board_columns()
    except Exception as e:
        log.warning(f"Could not preload the board columns: {e}")
    if replaced():  # the re-init dropped it from _tracker_engines too
        return REPLACED

    def first_sync_done(task: asyncio.Task):
        """The user's first sync ended — not stopped by a re-init: their
        Boards show what it brought."""
        if not task.cancelled():
            _emit_to_user(user_key, "devops_refreshed", tab)

    asyncio.create_task(engine.start_scheduled_updates())
    engine.start_first_sync().add_done_callback(first_sync_done)
    _emit_to_user(user_key, "devops_refreshed", tab)
    return CONNECTED


def _not_connected(user_key: int, resets: int, outcome: str) -> str:
    """`outcome`, a start that did not connect, after starting the user's
    pause — unless force_tracker_reinit ran since the start began at
    `resets`: it cleared the pause for the start it asked for."""
    if _tracker_resets.get(user_key, 0) == resets:
        _tracker_not_connected[user_key] = (time.monotonic(), outcome)
    return outcome


def _emit_to_user(user_key: int, event_name: str, tab: Optional["AppCore"] = None):
    """Emit on every open tab of the user, and `tab`. The tab that started
    the tracker init may be gone by the time a long first sync ends (a
    reload makes a new client)."""
    cores = {id(c): c for c in (*([tab] if tab is not None else []), *_app_cores.values())
             if c.user_key == user_key and getattr(c, "_client_alive", True)}
    for core in cores.values():
        try:
            core.event_bus.emit(event_name)
        except Exception:
            pass


class AppCore:
    """
    Per-client application core.

    Contains all engines and services for a single client session.
    Stored in module-level dict keyed by client ID for per-client isolation.

    Usage:
        core = await AppCore.get_or_initialize()
        # Use core.event_bus, core.query_engine, etc.
    """

    def __init__(self, config_loader: ConfigLoader, user_key: int = LOCAL_USER):
        self.config_loader = config_loader
        self.user_key = user_key  # who this tab acts as — fixed for its lifetime
        self._load_configs()

        self._background_tasks = {}
        self._init_lock = asyncio.Lock()
        self._root_logger_attached = False
        self._client_alive = True  # Set False on disconnect so background tasks can skip UI updates
        # (logger, handler) pairs owned by THIS client — removed again on disconnect
        # so handlers for dead event buses don't pile up on the process-wide loggers.
        self._log_handlers: list = []

        self.nav_bar = NavigationBar(theme=self.theme, navigation_config=self.ui_config.get("navigation", {}))
        self.event_bus = PageEventBus()
        self.logger = self._setup_logger("AppCore")
        self.logger.info("Initializing new AppCore instance")

        self._setup_log_buffer()

        # Engines — initialized lazily
        self.query_engine = None
        self.tracker_engine = None
        self._initialized = False
        self._tracker_initialized = False
        self._tracker_last_attempt = 0
        self._tracker_no_customers = False

        # The user's time zone (users.timezone) — read at engine start; until
        # then the default. Calendar code gets it passed down (spec D23).
        self.timezone = ZoneInfo(clock.DEFAULT_ZONE)

        self.logger.info("AppCore initialized")

    # ── Config ────────────────────────────────────────────────────────────────

    def _load_configs(self):
        """Load all configuration files."""
        configs = self.config_loader.load_all()
        self.settings = configs["settings"]
        self.ui_config = self.config_loader.get_raw_dict("ui")
        self.query_config = self.config_loader.get_raw_dict("query")
        self.devops_contacts = self.config_loader.get_raw_dict("devops_contacts")
        self.debug = self.settings.debug_mode
        self.theme = self.config_loader.get_raw_dict("theme")
        from ..helpers import UI_STYLES
        # Idempotent by theme content — re-resolves only when the theme changed
        UI_STYLES.configure_theme(self.theme)

    # ── Logging ───────────────────────────────────────────────────────────────

    @property
    def devops_tags_config(self):
        return self.config_loader.configs["devops_tags"]

    # ── Logging ───────────────────────────────────────────────────────────────

    def _setup_log_buffer(self):
        """Set up in-memory log buffer for UI display."""
        self.log_buffer = deque(maxlen=500)

        def handler(
            message: str, level: str = "INFO", timestamp: str = "", logger: str = "App"
        ):
            self.log_buffer.append(
                {
                    "message": message,
                    "level": level,
                    "timestamp": timestamp,
                    "logger": logger,
                    "formatted": f"{timestamp} | {level:<8} | {logger:<9} :: {message}",
                }
            )

        self.event_bus.register("log_message", handler)

    def _setup_logger(self, name: str) -> logging.Logger:
        """Set up the user's named logger with an EventBus handler for THIS client.

        Loggers are per user ("AppCore.user2", "Database.user2", …), so with
        several browser tabs a user's logger carries one EventBusLogHandler per
        live tab of theirs — each of their Log pages sees their logs, and no
        other user's. detach_log_handlers() removes this client's handlers again
        on disconnect. The user's shared buffer has one handler of its own on
        the logger (events.user_logger), however many tabs are open, and keeps
        it after they close (spec next-ui-build-5 D8).
        """
        from .events import EventBusLogHandler

        logger = user_logger(name, self.user_key)

        # Early return if THIS client's handler is already attached (another
        # client's handler on the same logger must not short-circuit ours).
        if any(
            isinstance(h, EventBusLogHandler) and h.event_bus is self.event_bus
            for h in logger.handlers
        ):
            return logger

        level = logging.DEBUG if self.debug else logging.INFO
        logger.setLevel(level)
        logger.propagate = False

        if self.event_bus:
            handler = EventBusLogHandler(self.event_bus, self.user_key)
            handler.setLevel(level)
            logger.addHandler(handler)
            self._log_handlers.append((logger, handler))

        return logger

    def detach_log_handlers(self):
        """Remove this client's EventBus handlers from all process-wide loggers."""
        for logger, handler in self._log_handlers:
            logger.removeHandler(handler)
        self._log_handlers.clear()

    def _attach_root_logger_handler(self):
        """Attach EventBus + console handlers to root logger for global log capture
        (single-user mode: also the user's shared buffer's, once per process).
        main.py attached the console's at startup in both modes, and in single-user
        mode the buffer's too (tickets 22, 23): their checks keep this tab from
        adding them twice."""
        if self._root_logger_attached:
            return

        from .events import EventBusLogHandler

        root = logging.getLogger()
        level = log_level(self.debug)

        # Console handler — once per process, not per client
        attach_console_log(level)

        # EventBus handler for this client (other clients keep theirs), and
        # one handler for the user's shared buffer, once per process (spec
        # next-ui-build-5 D8). The root logger carries every library's and
        # every user's records, so when several people sign in it stays on the
        # server console only.
        from ..auth import auth_config

        if not auth_config().multi_user:
            attach_root_log(self.user_key)
            if not any(
                isinstance(h, EventBusLogHandler) and h.event_bus is self.event_bus
                for h in root.handlers
            ):
                handler = EventBusLogHandler(self.event_bus, self.user_key)
                root.addHandler(handler)
                self._log_handlers.append((root, handler))
        root.setLevel(level)

        self._root_logger_attached = True

    # ── Engine Initialization ─────────────────────────────────────────────────

    async def initialize_local_engines(self):
        """
        Initialize query and data engines.
        Called once per client on first page load.
        """
        if self._initialized:
            self.logger.debug("Engines already initialized, skipping")
            return

        self._attach_root_logger_handler()
        self.logger.info("Initializing engines...")

        try:
            from ..globals import QueryEngine

            db_logger = self._setup_logger("Database")
            self.query_engine = QueryEngine(
                file_name=self.settings.db_path, log_engine=db_logger,
                user_key=self.user_key,
            )
            await self.query_engine.refresh()
            self.logger.info("Query engine initialized")
            self.timezone = await self._load_timezone()

            self._initialized = True
            self.logger.info("Local engines initialized successfully")

        except Exception as e:
            self.logger.error(f"Failed to initialize local engines: {e}")
            self.event_bus.notify(f"Initialization failed: {e}", type_="negative")
            raise

    async def _load_timezone(self) -> ZoneInfo:
        """The user's stored zone; the default when Python doesn't know it."""
        name = await self.query_engine.function_db("get_user_timezone")
        try:
            return ZoneInfo(name)
        except Exception:
            self.logger.warning(f"Unknown time zone '{name}' — using {clock.DEFAULT_ZONE}")
            return ZoneInfo(clock.DEFAULT_ZONE)

    async def set_timezone(self, name: str) -> ZoneInfo:
        """Save `name` as the user's time zone and use it in this tab from now
        on (their other open tabs pick it up on their next load). ValueError
        for a zone the user can't have; nothing changes then."""
        self.timezone = ZoneInfo(await self.query_engine.function_db("set_user_timezone", name))
        self.logger.info(f"Time zone set to {self.timezone.key}")
        return self.timezone

    async def initialize_trackers(self):
        """
        Initialize or re-initialize DevOps engine.
        Safe to call multiple times — skips if already initialized.
        One engine per user: only the first start — by one of the user's
        tabs or by the API — connects and syncs (tracker_engine_for); their
        other tabs reuse it.
        """
        if not self._initialized:
            self.logger.debug("Local engines not ready — skipping DevOps init")
            return
        if self._tracker_initialized:
            return

        # Fast path: this user's engine is ready — just adopt it
        if self._adopt_tracker_engine():
            self.logger.debug("Reusing the user's DevOps engine (already initialized)")
            return

        await tracker_engine_for(self.user_key, start=self._start_trackers)
        # Started here, or by another tab or the API while this one waited
        if not self._tracker_initialized and self._adopt_tracker_engine():
            self.logger.debug("Reusing the user's DevOps engine (initialized while waiting for lock)")

    async def _start_trackers(self):
        """This tab's start of the user's engine, under the user's tracker
        lock: held back while no customer has a tracker, within the user's
        pause after a start that timed out or failed (the API's or a tab's:
        tracker_paused), within a minute of this tab's last try, and without
        internet."""
        # If no customers are configured, skip unless explicitly forced
        if getattr(self, "_tracker_no_customers", False):
            self.logger.debug("No DevOps customers configured — skipping retry")
            return

        # The user's pause, shared with the API and their other tabs (spec B18)
        paused = tracker_paused(self.user_key)
        if paused:
            self.logger.debug(f"Tracker connect pause — {int(paused)}s remaining")
            return

        # Cooldown
        last_attempt = getattr(self, "_tracker_last_attempt", 0)
        if time.time() - last_attempt < 60:
            self.logger.debug(
                f"DevOps retry cooldown — {int(60 - (time.time() - last_attempt))}s remaining"
            )
            return
        self._tracker_last_attempt = time.time()

        # Quick internet check
        self.logger.info("Checking internet connectivity...")
        if not await self._check_internet():
            self.logger.warning("No internet — skipping DevOps init, will retry later")
            return

        self.logger.info("Internet available — proceeding with DevOps initialization")

        if not self.tracker_engine:
            try:
                from ..globals import TrackerEngine

                do_logger = self._setup_logger("DevOps")
                self.tracker_engine = TrackerEngine(
                    query_engine=self.query_engine, log_engine=do_logger
                )
            except Exception as e:
                self.logger.warning(f"Could not create DevOps engine: {e}")
                return

        await self._initialize_trackers_background()

    async def _initialize_trackers_background(self):
        """Connect the user's trackers on this tab's engine, then sync them in
        the background (start_tracker_engine). A timeout or error leaves
        _tracker_initialized False: the next page load retries. An engine a
        re-init dropped meanwhile (force_tracker_reinit) changes nothing: the
        new engine's init takes over."""
        engine = self.tracker_engine
        outcome = await start_tracker_engine(
            self.user_key, engine, self.logger,
            still_wanted=lambda: self.tracker_engine is engine, tab=self)
        if outcome == REPLACED:
            return
        self._tracker_initialized = outcome == CONNECTED
        self._tracker_no_customers = outcome == NO_CUSTOMERS

    @property
    def tracker_start_found_no_customers(self) -> bool:
        """This tab's last start of the user's trackers ended NO_CUSTOMERS: no
        customer's tracker connected (none has one, or every one refused, as
        an expired token is). Read-only: the tab does not retry by itself
        then, until force_tracker_reinit (spec next-ui-build-7 D17's Q35)."""
        return getattr(self, "_tracker_no_customers", False)

    def _adopt_tracker_engine(self) -> bool:
        """Use this user's ready engine, if there is one."""
        engine = _tracker_engines.get(self.user_key)
        if engine is None:
            return False
        self.tracker_engine = engine
        self._tracker_initialized = True
        return True

    def force_tracker_reinit(self):
        """Force DevOps to retry — call this after adding a new DevOps customer.
        The old engine's hourly and nightly syncs, and a first sync still
        running, stop with it, and so does an engine still connecting (the
        API's too). The user's pause after a failed connect ends: the new
        start runs at once. The resets are reset_tracker_engine's, which the
        API's restart shares; this tab then starts the new engine itself."""
        self.logger.info("DevOps re-init forced — resetting state")
        reset_tracker_engine(self.user_key, self.tracker_engine)
        self._tracker_initialized = False
        self._tracker_no_customers = False
        self._tracker_last_attempt = 0
        self.tracker_engine = None
        asyncio.create_task(self.initialize_trackers())

    async def _check_internet(self) -> bool:
        """Quick DNS check to see if internet is available. Returns True/False in ~1s."""
        import socket

        try:
            await asyncio.wait_for(
                asyncio.get_event_loop().run_in_executor(
                    None, lambda: socket.getaddrinfo("dev.azure.com", 443)
                ),
                timeout=3.0,
            )
            return True
        except Exception:
            return False

    # ── Client Management ─────────────────────────────────────────────────────

    @classmethod
    def get_or_create(cls, config_loader: Optional[ConfigLoader] = None,
                      user_key: Optional[int] = None) -> "AppCore":
        """
        Get existing AppCore for this client or create a new one.
        Keyed by NiceGUI client ID for per-client isolation; a new one acts
        as `user_key` (who signed in) for the client's whole life.
        """
        from nicegui import context

        client_id = context.client.id

        if client_id in _app_cores:
            return _app_cores[client_id]
        if user_key is None:
            raise AuthError("a new client needs its user")

        core = cls(config_loader=config_loader or ConfigLoader(), user_key=user_key)
        _app_cores[client_id] = core

        def cleanup():
            core._client_alive = False
            for tasks in core._background_tasks.values():
                for task in tasks:
                    if not task.done():
                        task.cancel()
            core._background_tasks.clear()
            _app_cores.pop(client_id, None)
            core.logger.debug(f"Client {client_id} disconnected, core cleaned up")
            # Last: detach this client's log handlers from the process-wide loggers
            # (after the final debug line above so it still reaches the buffers).
            core.detach_log_handlers()

        context.client.on_disconnect(cleanup)
        return core

    @classmethod
    async def get_or_initialize(cls, config_loader=None) -> "AppCore":
        """This client's core, created on its first page: the page request's
        user is resolved first — the verified sign-in, or user 1 in
        single-user mode. AuthError when a hosted request has no valid one."""
        from nicegui import context

        user_key = None
        if context.client.id not in _app_cores:
            from ..globals import request_user_key

            user_key = await request_user_key(context.client.request)
        core = cls.get_or_create(
            config_loader=config_loader or get_config_loader(user_key or LOCAL_USER),
            user_key=user_key)

        async with core._init_lock:
            if not core._initialized:
                await core.initialize_local_engines()

        if not core._tracker_initialized and not core._adopt_tracker_engine():
            asyncio.create_task(core.initialize_trackers())

        core.apply_theme()

        # Toggle the tracker-only nav item (Board — which now also hosts the
        # Hierarchy view). The nav bar renders ONCE per client and tracker
        # init runs in the background, so live connectivity can't be the
        # criterion (Board would vanish while connections come up): fall back
        # to what's CONFIGURED in the DB whenever the engine isn't ready.
        try:
            has_devops = bool(
                core.tracker_engine
                and getattr(core.tracker_engine, "manager", None)
                and getattr(core.tracker_engine.manager, "clients", None)
            )
            if not has_devops:
                conns = await core.query_engine.function_db(
                    "get_tracker_connections"
                )
                has_devops = conns is not None and not conns.empty
            for _key in ("board",):
                cfg = core.nav_bar.navigation_config.get(_key, {})
                cfg["enabled"] = has_devops
                core.nav_bar.navigation_config[_key] = cfg
        except Exception:
            pass

        if not app.storage.client.get("navigation_created", False):
            # The Data nav item opens entity dialogs over the current page
            # (the dedicated Data Input page is retired) — build its dropdown
            # from the same config the dialogs use. Imported lazily: the
            # pages package imports this module.
            try:
                from ..pages.add_data import entity_sections, open_entity_dialog

                # Menu clicks run in the auto-closing menu's slot — a dialog
                # created there is nested in a closed menu and never renders
                # (it would only appear on the NEXT menu open). Build dialogs
                # in a neutral shell-level host instead, same pattern as the
                # command palette's action_host.
                data_dialog_host = ui.element("div").classes("hidden")

                def _mk_open(entity):
                    async def _open():
                        with data_dialog_host:
                            await open_entity_dialog(core, entity)

                    return _open

                core.nav_bar.menu_providers["/add_data"] = [
                    (
                        sec.get("meta", {}).get("friendly_name", name.capitalize()),
                        sec.get("meta", {}).get("icon", "input"),
                        _mk_open(name),
                    )
                    for name, sec in entity_sections(core).items()
                ]
            except Exception as e:
                self_log = getattr(core, "logger", None)
                if self_log:
                    self_log.error(f"Data menu setup failed: {e}")

            core.nav_bar.render()

            async def on_navigate():
                if not core._tracker_initialized:
                    core.logger.info("Navigation triggered DevOps retry...")
                    await core.initialize_trackers()

            core.nav_bar.on_navigate = on_navigate

        return core

    # ── Background Tasks ──────────────────────────────────────────────────────

    def _setup_page_timers(self, page_name: str, *task_fns):
        """
        Cancel existing background tasks for a page and start new ones.

        Args:
            page_name: Unique identifier for the page (e.g. "time_tracking")
            *task_fns: Async functions to run as background tasks
        """
        for task in self._background_tasks.get(page_name, []):
            task.cancel()

        self._background_tasks[page_name] = [
            asyncio.create_task(fn()) for fn in task_fns
        ]
        self.logger.debug(
            f"Started {len(task_fns)} background task(s) for page '{page_name}'"
        )

    # ── Theme ─────────────────────────────────────────────────────────────────

    def apply_theme(self):
        """Apply Quasar color theme for current page context."""
        if not app.storage.client.get("theme_applied"):
            ui.dark_mode().enable()
            app.storage.client["theme_applied"] = True

        ui.colors(
            primary=self.theme.get("primary"),
            secondary=self.theme.get("secondary"),
            dark=self.theme.get("dark"),
            dark_page=self.theme.get("dark_page"),
            positive=self.theme.get("positive"),
            negative=self.theme.get("negative"),
            info=self.theme.get("info"),
            warning=self.theme.get("warning"),
        )


# ── Module-level config singleton ─────────────────────────────────────────────

_config_loaders: Dict[int, ConfigLoader] = {}


def get_config_loader(user_key: int = LOCAL_USER) -> ConfigLoader:
    """
    Get the shared config loader instance.
    Configs are immutable so sharing across clients is safe.
    """
    if user_key not in _config_loaders:
        loader = ConfigLoader(user_key=user_key)
        loader.load_all()
        _config_loaders[user_key] = loader
    return _config_loaders[user_key]
