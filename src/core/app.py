"""
Application Core - Per-Client Instance Management

Each client gets their own AppCore instance with isolated state.
This enables true multi-client support with no shared state pollution.
"""

import logging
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
from .events import PageEventBus

# Module-level storage for AppCore instances (per-client, by client ID)
_app_cores: Dict[str, "AppCore"] = {}

# One ready tracker engine per user, shared by that user's tabs — so a
# reconnect doesn't re-initialize (and re-sync), and no user is ever served
# another's tracker connections (v6 Phase 6). Keyed by user key.
_tracker_engines: Dict[int, object] = {}
_tracker_init_locks: Dict[int, asyncio.Lock] = {}

# How long connecting a user's trackers may take before it is given up and
# retried on the next navigation. Connecting only: the first sync runs after
# it, in the background, however long it takes.
TRACKER_CONNECT_TIMEOUT = 30.0


def get_tracker_engine(user_key: int):
    """The user's ready tracker engine (or None), without a client context —
    for plain HTTP endpoints, where AppCore's client-scoped lookup fails."""
    return _tracker_engines.get(user_key)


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
        on disconnect.
        """
        from .events import EventBusLogHandler

        logger = logging.getLogger(f"{name}.user{self.user_key}")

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
        """Attach EventBus + console handlers to root logger for global log capture."""
        if self._root_logger_attached:
            return

        from .events import EventBusLogHandler

        root = logging.getLogger()
        level = logging.DEBUG if self.debug else logging.INFO

        # Console handler — once per process, not per client
        if not any(
            isinstance(h, logging.StreamHandler)
            and not isinstance(h, EventBusLogHandler)
            for h in root.handlers
        ):
            fmt = logging.Formatter(
                "%(asctime)s | %(levelname)-8s | %(name)-12s :: %(message)s",
                datefmt="%Y-%m-%d %H:%M:%S",
            )
            console = logging.StreamHandler()
            console.setFormatter(fmt)
            console.setLevel(level)
            root.addHandler(console)

        # EventBus handler for this client (other clients keep theirs). The
        # root logger carries every library's and every user's records, so
        # when several people sign in it stays on the server console only.
        from ..auth import auth_config

        if not auth_config().multi_user and not any(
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
        One engine per user: only the user's first connecting tab performs
        the actual initialization and sync; their other tabs reuse it.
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

        # The user's init lock, created inside the event loop
        lock = _tracker_init_locks.setdefault(self.user_key, asyncio.Lock())

        async with lock:
            # Re-check inside the lock — another tab may have just finished init
            if self._adopt_tracker_engine():
                self.logger.debug("Reusing the user's DevOps engine (initialized while waiting for lock)")
                return

            # If no customers are configured, skip unless explicitly forced
            if getattr(self, "_tracker_no_customers", False):
                self.logger.debug("No DevOps customers configured — skipping retry")
                return

            # Cooldown
            import time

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
        """Connect the user's trackers, then sync them in the background.

        TRACKER_CONNECT_TIMEOUT covers connecting only. With a connection the
        engine is adopted for the user, board columns are preloaded and the
        scheduled syncs start; the first sync then runs as a background task
        the timeout never cancels — a first sync slower than the timeout used
        to be cancelled and retried on every navigation, so it never ended.
        "devops_refreshed" is emitted once connected and again when the first
        sync ends. A timeout or error leaves _tracker_initialized False: the
        next page load retries.
        """
        engine = self.tracker_engine
        try:
            self.logger.info("Connecting the trackers")
            await asyncio.wait_for(engine.setup_manager(), timeout=TRACKER_CONNECT_TIMEOUT)
        except asyncio.TimeoutError:
            self._tracker_initialized = False
            self._tracker_no_customers = False
            self.logger.warning(
                "Connecting the trackers timed out — will retry on next navigation"
            )
            return
        except Exception as e:
            self._tracker_initialized = False
            self._tracker_no_customers = False
            self.logger.warning(f"DevOps initialization failed: {e}")
            return

        def replaced() -> bool:
            """force_tracker_reinit() dropped this engine meanwhile (a customer
            was added): the new engine's init takes over."""
            if self.tracker_engine is engine:
                return False
            engine.syncing = False
            return True

        if replaced():
            return
        if engine.manager is None or not engine.manager.clients:
            self._tracker_initialized = False
            self._tracker_no_customers = True
            self.logger.warning(
                "No customers with tracker credentials — "
                "will only retry when a customer is added"
            )
            return

        engine.syncing = True  # until its first sync ends
        try:
            await engine.load_df()  # what's cached shows while the first sync runs
        except Exception as e:
            self.logger.warning(f"Could not load the cached work items: {e}")
        if replaced():
            return
        self._tracker_initialized = True
        self._tracker_no_customers = False
        _tracker_engines[self.user_key] = engine
        self.logger.info(f"DevOps connected — {len(engine.manager.clients)} customer(s)")

        # Warm the Kanban board's column-order cache now (once per engine) so the
        # board is correct on its very first render instead of only after a user
        # opens a work-item dialog (see src/pages/board.py _column_order fallback).
        from ..ui.work_item_handlers import WorkItemHandlers

        engine.preload_started = True
        try:
            await WorkItemHandlers(engine, self.logger).preload_cached_board_columns()
        except Exception as e:
            self.logger.warning(f"Could not preload the board columns: {e}")
        if replaced():
            return

        asyncio.create_task(engine.start_scheduled_updates())
        engine.start_first_sync().add_done_callback(self._first_sync_done)
        self._emit_to_user("devops_refreshed")

    def _first_sync_done(self, task: asyncio.Task):
        """The user's first sync ended — not stopped by a re-init: their
        Boards show what it brought."""
        if not task.cancelled():
            self._emit_to_user("devops_refreshed")

    def _emit_to_user(self, event_name: str):
        """Emit on every open tab of this user. The tab that started the
        tracker init may be gone by the time a long first sync ends (a
        reload makes a new client)."""
        cores = {id(c): c for c in (self, *_app_cores.values())
                 if c.user_key == self.user_key and getattr(c, "_client_alive", True)}
        for core in cores.values():
            try:
                core.event_bus.emit(event_name)
            except Exception:
                pass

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
        running, stop with it."""
        self.logger.info("DevOps re-init forced — resetting state")
        old = [_tracker_engines.pop(self.user_key, None), self.tracker_engine]
        for engine in {id(e): e for e in old if e is not None}.values():
            engine.stop_scheduled_updates()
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
