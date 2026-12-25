# pandas removed from globals.py -- use local imports where needed
from .tracker_manager import TrackerManager

# Importing a tracker module registers it (see src/trackers/). Imported after
# devops above — the Azure provider subclasses AzureDevOpsClient, so this order
# avoids a circular import.
from .trackers import azure as _azure_tracker  # noqa: F401
from .trackers import jira as _jira_tracker  # noqa: F401
from .trackers.base import DEFAULT_STATE_OPTIONS, DEFAULT_TYPE_HIERARCHY, board_key
from .trackers.process import (AGILE, TASK_LEVEL, WORKING_LEVEL, Level, Process, categories,
                                combined_column, combined_level, combined_levels, first_state,
                                from_types, guess_category, is_open)
from .trackers.registry import available_providers, create_provider_for_row, get_provider_class
from collections import defaultdict
from dataclasses import dataclass
import asyncio
import logging
import os
import datetime
import threading
import time
import weakref
from . import clock
import pandas as pd


# Process-wide data layers. Every browser tab gets its own AppCore/QueryEngine,
# but they share one PgDatabase per user, keyed (DATABASE_URL, user key), all
# on one set of connection pools per DATABASE_URL — row-level security scopes
# each user's. initialize_db() runs once per user and process, not per tab.
_shared_databases: dict = {}
_shared_pools: dict = {}
_shared_pools_lock = threading.Lock()


def _seconds_until_next(hour: int, now: datetime.datetime | None = None) -> float:
    """Seconds from `now` until the next occurrence of `hour`:00.

    Uses today's occurrence if it hasn't passed yet, otherwise tomorrow's — so
    a scheduler started at 00:30 fires at 02:00, not ~25 h later. Takes an
    optional `now` purely so the math is unit-testable.
    """
    now = now or datetime.datetime.now()
    target = now.replace(hour=hour, minute=0, second=0, microsecond=0)
    if target <= now:
        target += datetime.timedelta(days=1)
    return (target - now).total_seconds()


# Tracker syncs across users (v6 Phase 6): at most SYNC_SLOTS run at once —
# scheduled, startup and manual syncs of every user share them — and each
# user's schedule has its own fixed offset, so their hourly syncs spread over
# the hour and their nightly full refreshes over 02:00–04:00.
SYNC_SLOTS = max(1, int(os.getenv("TRACKER_SYNC_CONCURRENCY") or 2))
NIGHTLY_SPREAD = 2 * 3600
_sync_slots: "weakref.WeakKeyDictionary" = weakref.WeakKeyDictionary()  # event loop -> Semaphore


def _sync_slot() -> asyncio.Semaphore:
    """The running loop's cap on tracker syncs in flight."""
    loop = asyncio.get_running_loop()
    if loop not in _sync_slots:
        _sync_slots[loop] = asyncio.Semaphore(SYNC_SLOTS)
    return _sync_slots[loop]


def _stagger(user_key: int, window: float) -> float:
    """The user's fixed offset in [0, window) seconds. Knuth's multiplicative
    hash spreads consecutive keys evenly instead of bunching them."""
    return (user_key * 2654435761) % 2**32 / 2**32 * window


def _seconds_until_offset(offset: float, period: float = 3600, now: float | None = None) -> float:
    """Seconds until the next moment `offset` seconds into a `period` (the
    clock's periods — for an hour, the same minute past every hour)."""
    now = time.time() if now is None else now
    return (offset - now) % period or period


def _default_processes() -> tuple:
    """The levels each tracker assumes before it reads a project: Azure
    DevOps' Agile, then every registered tracker's own hierarchy (Jira's
    Epic, Story, Sub-task) — where a type's name says its level."""
    classes = [get_provider_class(key) for key in available_providers()]
    return (AGILE, *(from_types(cls.type_hierarchy(), cls.preferred_type()) for cls in classes))


# The log of the providers _has_process builds only to look at: TrackerManager
# builds each again, and logs what it finds (an unknown tracker, a malformed
# token) once.
_UNCONNECTED_LOG = logging.getLogger(__name__ + ".unconnected")
_UNCONNECTED_LOG.addHandler(logging.NullHandler())
_UNCONNECTED_LOG.propagate = False


def _has_process(row) -> bool | None:
    """Whether the tracker a customers row uses has a process to read (Azure
    DevOps, the Demo's Webshop) or none (Jira, the Demo's Helpdesk: a
    DemoJiraProvider), told without connecting: its provider as the registry
    and from_customer_row build it for TrackerManager, asked before it
    connects (an unconnected Azure DevOps one answers Agile). None when the
    row builds no provider: no credentials, or an unknown tracker."""
    try:
        provider = create_provider_for_row(row, _UNCONNECTED_LOG)
        return None if provider is None else provider.process() is not None
    except Exception:
        return None


@dataclass
class SaveData:
    function: str
    main_action: str
    main_param: str
    secondary_action: str
    button_name: str = "Save"


def _shared_pools_for(url: str):
    """The connection pools for DATABASE_URL, opened once. A single-user
    process refuses a database people have signed in to: without a login it
    would be open to anyone who reaches it (docs/v6_plan.md §2). The one
    exception is the server's test copy (WORKTIMER_TEST_COPY=1, 6.4.2): a copy
    of the hosted data on 127.0.0.1, reached only through SSH, run as user 1
    (the owner). Requests resolve their user in worker threads, so the first
    ones can arrive at once: a lock lets one of them build the pools."""
    with _shared_pools_lock:
        if url not in _shared_pools:
            from .auth import auth_config
            from .pg_connection import ConfigError, PgConfig, Pools

            config = auth_config()
            pools = Pools(PgConfig.from_env())
            signed_in = 0 if config.multi_user else pools.signed_in_users()
            if signed_in and not config.test_copy:
                pools.close()
                raise ConfigError(
                    f"This database has {signed_in} signed-in user(s): run it with "
                    "WORKTIMER_AUTH=cloudflare-access. Single-user mode has no login.")
            if signed_in:
                logging.getLogger(__name__).warning(
                    "Test copy (WORKTIMER_TEST_COPY=1): this database has %d signed-in "
                    "user(s); running single-user, as user 1, without a login", signed_in)
            _shared_pools[url] = pools
        return _shared_pools[url]


def user_key_for(identity) -> int:
    """The user a request acts as: user 1 in single-user mode (no identity),
    else the verified identity's user — created on its first sign-in; the
    owner's first sign-in (WORKTIMER_OWNER_EMAIL) takes over user 1's data.
    DATABASE_URL is always set: start-up refuses to run without it."""
    from .auth import auth_config
    from .pg_connection import LOCAL_USER, database_url

    # A single-user start refuses a database people have signed in to.
    pools = _shared_pools_for(database_url())
    if identity is None:
        return LOCAL_USER
    return pools.sign_in(identity.sub, identity.email, identity.name,
                         claim_local=auth_config().is_owner(identity))


async def request_user_key(request) -> int:
    """The user a plain HTTP request acts as — its verified sign-in, or user
    1 in single-user mode. AuthError when a hosted request has none."""
    from .auth import request_identity

    return await asyncio.to_thread(lambda: user_key_for(request_identity(request)))


async def signed_in_user(request) -> int | None:
    """request_user_key, or None when the request has no valid sign-in —
    for endpoints, which answer 401 then."""
    from .auth import AuthError

    try:
        return await request_user_key(request)
    except AuthError:
        return None


def _open_database(file_name: str, log_engine: logging.Logger, user_key: int):
    """The user's PgDatabase on DATABASE_URL — WorkTimer runs on Postgres only
    (6.4.0; ConfigError without it). file_name's folder, data/, holds the PAT
    key and the backups."""
    from .pg_connection import database_url
    from .pg_database import PgDatabase

    db = PgDatabase(_shared_pools_for(database_url()), log_engine, user_key=user_key,
                    secrets_dir=os.path.dirname(os.path.abspath(file_name)))
    db.initialize_db()
    return db


def close_shared_databases() -> None:
    """Forget every shared data layer and close their pools (tests; shutdown)."""
    _shared_databases.clear()
    for pools in _shared_pools.values():
        pools.close()
    _shared_pools.clear()


class QueryEngine:
    def __init__(self, file_name: str, log_engine: logging.Logger, user_key: int = 1):
        self.file_name = file_name
        self.user_key = user_key
        from .pg_connection import database_url

        key = (database_url(), user_key)  # ConfigError without DATABASE_URL
        if key not in _shared_databases:
            _shared_databases[key] = _open_database(file_name, log_engine, user_key)
        self.db = _shared_databases[key]
        self.df = None
        self.log = log_engine

    async def function_db(self, func_name: str, *args, **kwargs):
        func = getattr(self.db, func_name)
        return await asyncio.to_thread(func, *args, **kwargs)

    async def refresh(self):
        self.df = await self.function_db("get_query_list")


class TrackerEngine:
    def __init__(self, query_engine: QueryEngine, log_engine: logging.Logger):
        self.manager = None
        self.df = None
        self.query_engine = query_engine
        self.log = log_engine
        self._scheduled_tasks = []
        self._scheduled_started = False
        # Serializes refresh_tracker_data() so a manual sync (settings page) and the
        # hourly scheduled sync can't interleave DB writes.
        self._update_lock = asyncio.Lock()
        self.last_incremental_sync: datetime.datetime | None = None
        self.last_full_sync: datetime.datetime | None = None
        # Board columns per customer and work-item type — this engine's user's
        # customers only (WorkItemHandlers fills it).
        self.columns_cache = defaultdict(dict)
        self.preload_started = False
        # (customer, project) fetched in full by this engine — see _unsynced_customers.
        self._fully_fetched: set = set()
        # True while the first sync after connecting runs (start_first_sync);
        # the Board says "Syncing…" meanwhile when nothing is cached.
        self.syncing = False
        self._first_sync_task: asyncio.Task | None = None
        # refresh_tracker_data() calls under way, waiting for their turn included.
        self._syncs_under_way = 0
        # {customer: its tracker row's name}, read at setup_manager — every
        # enabled customer with a tracker, connected or not.
        self._tracker_names: dict = {}
        # {customer: whether its tracker has a process (_has_process)}, read
        # at setup_manager from the rows TrackerManager connects, before it
        # does: task_types() of a customer that is not connected.
        self._has_process: dict = {}

    @property
    def sync_running(self) -> bool:
        """A sync of this engine is under way, whoever started it: the first
        sync after connecting (`syncing`), the hourly and nightly ones, or a
        manual one (NiceGUI's, the API's Sync now), one waiting for the
        user's lock or a sync slot included. The API's sync status reads it
        (spec next-ui-build-5 D7)."""
        return bool(self.syncing or getattr(self, "_syncs_under_way", 0))

    def _user_key(self) -> int:
        return getattr(self.query_engine, "user_key", 1)

    def next_hourly_wait(self, now: float | None = None) -> float:
        """Seconds until this user's next hourly sync — their own minute."""
        return _seconds_until_offset(_stagger(self._user_key(), 3600), 3600, now)

    def next_nightly_wait(self, now: datetime.datetime | None = None) -> float:
        """Seconds until this user's nightly full refresh, between 02:00 and 04:00."""
        wait = _seconds_until_next(2, now) + _stagger(self._user_key(), NIGHTLY_SPREAD)
        # Past 02:00 but before the user's slot: today's slot is still ahead.
        return wait - 86400 if wait > 86400 else wait

    async def start_scheduled_updates(self):
        """Start background tasks for scheduled DevOps updates.

        One engine per user (see app.py), so the instance flag is sufficient;
        the user's own offsets keep users' syncs apart.
        """
        if self._scheduled_started:
            self.log.info("Scheduled DevOps tasks already running — skipping")
            return
        self._scheduled_started = True
        self.log.info("Starting scheduled DevOps update tasks")

        # Hourly incremental update, at the user's own minute
        async def hourly_incremental():
            while True:
                try:
                    await asyncio.sleep(self.next_hourly_wait())
                    self.log.info("Running scheduled incremental DevOps update")
                    await self.refresh_tracker_data(incremental=True)
                except Exception as e:
                    self.log.error(f"Error in incremental DevOps update: {e}")
                except asyncio.CancelledError:
                    break

        # Daily full refresh, at the user's own time between 2 and 4 AM
        async def daily_full_refresh():
            while True:
                try:
                    await asyncio.sleep(self.next_nightly_wait())
                    self.log.info("Running scheduled daily full refresh")
                    await self.refresh_tracker_data(incremental=False)
                    # Loop back immediately — next iteration recalculates time until 2 AM
                except Exception as e:
                    self.log.error(f"Error in daily full refresh: {e}")
                    await asyncio.sleep(3600)  # Wait 1 hour before retrying
                except asyncio.CancelledError:
                    break

        # Start both tasks
        task1 = asyncio.create_task(hourly_incremental())
        task2 = asyncio.create_task(daily_full_refresh())
        self._scheduled_tasks.extend([task1, task2])

    def stop_scheduled_updates(self):
        """Stop all scheduled update tasks — and the first sync, if it still
        runs: the engine is being replaced, and the new one syncs itself."""
        for task in self._scheduled_tasks:
            task.cancel()
        self._scheduled_tasks.clear()
        self._scheduled_started = False
        if self._first_sync_task is not None and not self._first_sync_task.done():
            self._first_sync_task.cancel()

    def has_customer_connection(self, customer_name: str) -> bool:
        """
        Check if a specific customer has DevOps integration configured.

        Args:
            customer_name: Name of the customer to check

        Returns:
            True if customer has active DevOps connection
        """
        return bool(self.manager and customer_name in self.manager.clients)

    def connected(self, customer_name: str) -> bool:
        """The customer has a live connection to its own tracker — False
        while the trackers connect, when its connection failed, or when it
        has no tracker."""
        return bool(customer_name) and self._client(customer_name) is not None

    def tracker_name(self, customer_name: str) -> str | None:
        """The name of the customer's tracker row ("Granvik DevOps"), which
        refusals and the not-connected banner name — known also when its
        connection failed or its token is missing, from the rows
        setup_manager read. None for a customer without a tracker, or before
        setup_manager ran."""
        return getattr(self, "_tracker_names", {}).get(customer_name)

    def projects(self, customer_name: str) -> list:
        """The customer's tracker projects, main first: its connection's —
        else (not connected) those of its cached work items."""
        if self.manager:
            projects = self.manager.projects(customer_name)
            if projects:
                return projects
        if self.df is not None and "project" in self.df.columns:
            cached = self.df.loc[self.df["customer_name"] == customer_name, "project"]
            return list(dict.fromkeys(cached.dropna()))
        return []

    def project_mask(self, df: pd.DataFrame, customer: str, project: str | None = None):
        """Rows of `customer` — in `project` when given. An item cached
        without a project (before its customer linked several) counts as the
        main project's until a sync records it."""
        mask = df["customer_name"] == customer
        if project and "project" in df.columns:
            in_project = df["project"] == project
            if project == (self.projects(customer) or [None])[0]:
                in_project |= df["project"].isna()
            mask &= in_project
        return mask

    def boards(self) -> list[tuple[str, str, str | None]]:
        """The Board's tabs as (key, customer, project), by customer name: one
        per customer with work items — or, for a customer with several
        tracker projects, one per project (also those without items yet)."""
        customers = set()
        if self.df is not None:
            customers |= set(self.df["customer_name"].dropna())
        if self.manager:
            customers |= {c for c in self.manager.clients if len(self.manager.projects(c)) > 1}
        tabs = []
        for customer in sorted(customers):
            projects = self.projects(customer)
            if len(projects) > 1:
                tabs += [(board_key(customer, p), customer, p) for p in projects]
            else:
                tabs.append((customer, customer, None))
        return tabs

    def get_available_projects(self) -> dict:
        """{customer_name: [project names in their org]} for connected customers,
        or {} when no manager. Feeds the customer form's project picker."""
        return self.manager.get_available_projects() if self.manager else {}

    def upload_attachment(self, customer_name, file_name, content,
                          work_item_id=None, project=None):
        """Upload bytes as a tracker attachment for a customer; returns the URL
        or None. Used to embed pasted/inserted images in work-item
        descriptions. `work_item_id` targets item-scoped stores (Jira) and
        the item's project; `project` names a new item's."""
        return (
            self.manager.upload_attachment(
                customer_name, file_name, content, work_item_id, project=project
            )
            if self.manager
            else None
        )

    @staticmethod
    def open_mask(df: pd.DataFrame) -> pd.Series:
        """The items still to work on — by state category, so any process
        and tracker (process.is_open: not started or in progress, never
        Resolved)."""
        return pd.Series([is_open(s, c) for s, c in zip(df["state"], categories(df))],
                         index=df.index, dtype=bool)

    def combined_columns(self, df: pd.DataFrame) -> pd.Series:
        """Each item's column on the combined Board — To do or In progress by
        the state category its own project's process gave it
        (process.combined_column); None where it is not open."""
        return pd.Series([combined_column(s, c) for s, c in zip(df["state"], categories(df))],
                         index=df.index, dtype=object)

    def level_process(self, customer_name: str | None = None,
                      project: str | None = None) -> Process:
        """The levels the combined Board groups a project's items by: its
        process's — or, for a tracker without one (Jira), one level per type
        of its hierarchy, those below its preferred type the task level
        (process.from_types). A customer with no live client has its own
        cached types' levels (_cached_levels), never another customer's."""
        if customer_name and self._client(customer_name) is None:
            return self._cached_levels(customer_name, project)
        process = self.process(customer_name, project)
        if process is not None:
            return process
        return from_types(self.type_hierarchy(customer_name, project),
                          self.preferred_type(customer_name, project))

    def _cached_levels(self, customer_name: str, project: str | None = None) -> Process:
        """The levels of a customer with no live client, from its own cached
        item types: each on the level the trackers' defaults name it on —
        Agile's (Epics, Features, Tasks), then each tracker's own hierarchy
        (Jira's Sub-tasks) — a type none names a working item. Nothing
        cached: DEFAULT_TYPE_HIERARCHY's levels."""
        df = self.df
        cached = (list(dict.fromkeys(
            df.loc[self.project_mask(df, customer_name, project), "type"].dropna()))
            if df is not None and not df.empty else [])
        if not cached:
            return from_types(DEFAULT_TYPE_HIERARCHY, DEFAULT_TYPE_HIERARCHY[-1])
        known = _default_processes()

        def chip(wtype) -> str:
            process = next((p for p in known if p.level_of(wtype) is not None), None)
            return combined_level(process, wtype) if process is not None else WORKING_LEVEL

        by_chip: dict = {}
        for wtype in cached:
            by_chip.setdefault(chip(wtype), []).append(wtype)
        above = dict.fromkeys(lv.name for p in known for lv in p.portfolio)
        levels = [Level(name, tuple(by_chip[name])) for name in above if name in by_chip]
        # The working level's default first (preferred_type): a type some
        # tracker works at (User Story, Story), whatever the cache's order.
        working = {p.working_type for p in known}
        levels.append(Level(WORKING_LEVEL, tuple(sorted(by_chip.get(WORKING_LEVEL, ()),
                                                        key=lambda t: t not in working))
                            or (DEFAULT_TYPE_HIERARCHY[-1],)))
        if TASK_LEVEL in by_chip:
            levels.append(Level(TASK_LEVEL, tuple(by_chip[TASK_LEVEL]), tasks=True))
        return Process(tuple(levels))

    def combined_levels(self) -> tuple:
        """The combined Board's level chips, root → leaf: every board's levels
        above its working level by name (Epics, Features…), then "Working
        items" and "Tasks" (process.combined_levels)."""
        return combined_levels([self.level_process(customer, project)
                                for _, customer, project in self.boards()])

    def item_levels(self, df: pd.DataFrame) -> pd.Series:
        """Each item's level chip on the combined Board, by its type in its
        own project's levels (process.combined_level) — "Working items" for
        a type none of them lists."""
        memo: dict = {}

        def level(customer, project, wtype) -> str:
            project = project if isinstance(project, str) and project else None
            if (customer, project) not in memo:
                memo[customer, project] = self.level_process(customer, project)
            return combined_level(memo[customer, project], wtype)

        projects = df["project"] if "project" in df.columns else [None] * len(df)
        return pd.Series([level(c, p, t) for c, p, t in
                          zip(df["customer_name"], projects, df["type"])],
                         index=df.index, dtype=object)

    def first_state(self, customer_name: str, project: str | None, wtype: str,
                    category: str) -> str | None:
        """The state a card dropped in `category`'s column of the combined
        Board gets: that category's first for its type in its own project's
        process — by the tracker's state names where there is none (Jira).
        May do one blocking HTTP call (state_options) — call via to_thread
        from async code."""
        process = self.process(customer_name, project)
        options = () if process is not None else self.state_options(customer_name, project, wtype)
        return first_state(process, wtype, category, options)

    def get_work_item_options(self, customer_name: str | None = None,
                              project: str | None = None):
        """Active DevOps work items for the Git-ID picker.

        With ``customer_name``, returns a flat list of ``{"label", "id"}`` for
        that customer. Without it, returns ``{customer_name: [...]}`` for every
        customer. Empty (list/dict respectively) when DevOps data isn't loaded,
        so callers degrade to manual id entry. Uses the same open-items rule
        as the timer dialog's work-item selector (open_mask).
        """
        if self.df is None or self.df.empty:
            return [] if customer_name is not None else {}
        active = self.df[self.open_mask(self.df)]
        if customer_name is not None:
            active = active[self.project_mask(active, customer_name, project)]
        # Newest (highest id) first — most likely related to current work.
        active = active.sort_values("id", ascending=False)

        def _row_option(row):
            if pd.isna(row.get("id")) or pd.isna(row.get("display_name")):
                return None
            return {"label": str(row["display_name"]), "id": int(row["id"])}

        if customer_name is not None:
            return [opt for _, r in active.iterrows() if (opt := _row_option(r))]
        result: dict = {}
        for _, r in active.iterrows():
            opt = _row_option(r)
            if opt:
                result.setdefault(r["customer_name"], []).append(opt)
        return result

    def start_first_sync(self) -> asyncio.Task:
        """Run first_sync() as a background task; `syncing` is True from now
        until it ends. Kept here so stop_scheduled_updates() can stop it."""
        self.syncing = True
        self._first_sync_task = asyncio.create_task(self.first_sync())
        return self._first_sync_task

    async def first_sync(self):
        """The sync after connecting, then the items loaded. It runs after the
        connect timeout (app.py), so it may take as long as the tracker
        needs. A failure is logged and ends it; the hourly sync tries again."""
        self.syncing = True
        try:
            self.log.info("Performing incremental DevOps update on startup.")
            await self.refresh_tracker_data(incremental=True)
            await self.load_df()
            self.log.info("DevOps preload complete.")
        except Exception as e:
            self.log.error(f"Error during the first DevOps sync: {e}")
        finally:
            self.syncing = False

    async def initialize_scheduled_tasks(self):
        """Initialize scheduled tasks after NiceGUI startup (separate from data initialization)."""
        try:
            self.log.info("Initializing DevOps scheduled tasks after app startup")
            await self.start_scheduled_updates()
        except Exception as e:
            self.log.error(f"Error starting DevOps scheduled tasks: {e}")

    async def setup_manager(self):
        # Each customer's tracker name first, for tracker_name(): also those
        # whose token is missing or unreadable, or whose connection fails. A
        # label, so a failed read never stops the trackers connecting.
        try:
            names = await self.query_engine.function_db("get_customer_tracker_names")
            self._tracker_names = dict(names or {})
        except Exception as e:
            self.log.warning(f"Could not read the customers' tracker names: {e}")
        # A customer's connection comes from its linked tracker; the legacy
        # per-customer columns remain the fallback for unlinked customers
        # (pre-migration rows, or an unfinished setup).
        df = await self.query_engine.function_db("get_tracker_connections")
        # PATs are stored encrypted at rest — providers need the real token.
        # An undecryptable value becomes '' (backup restored without its key),
        # so that customer is skipped with a clear log line.
        if not df.empty:
            from .pat_crypto import decrypt_pat

            df["pat_token"] = df["pat_token"].map(
                lambda v: decrypt_pat(v, self.query_engine.file_name, self.log)
            )
            df = df[df["pat_token"] != ""]
        # Which trackers have a process, read before connecting: a customer
        # whose connection then fails, or is still being made, gets its own
        # tracker's task level (task_types).
        self._has_process = {row["customer_name"]: has for _, row in df.iterrows()
                             if (has := _has_process(row)) is not None}
        # TrackerManager.__init__ connects to every org (network I/O) — keep it
        # off the event loop so the UI stays responsive during startup.
        self.manager = await asyncio.to_thread(TrackerManager, df, self.log)

    async def _unsynced_customers(self) -> set:
        """Customers with a tracker project that has nothing cached of one of
        its process' types (tasks, a project on another process — or, without
        a process, nothing at all where a customer has several) — and that
        this engine hasn't fetched in full already."""
        if self.manager is None:
            return set()
        df = self.df
        if df is None:
            df = await self.query_engine.function_db("get_visible_devops_items")
        cached = (set(zip(df["customer_name"], df["project"], df["type"]))
                  if df is not None and not df.empty and "project" in df.columns else set())
        done = getattr(self, "_fully_fetched", set())

        def gap(customer, project, several) -> bool:
            process = self.process(customer, project)
            if process is None:
                return several and not any(c == customer and p == project for c, p, _ in cached)
            return any((customer, project, t) not in cached
                       for t in process.types + process.task_types)

        unsynced = set()
        for customer in self.manager.clients:
            projects = self.manager.projects(customer)
            if any((customer, p) not in done and gap(customer, p, len(projects) > 1)
                   for p in projects):
                unsynced.add(customer)
        return unsynced

    def _remember_projects(self) -> None:
        """Tell each connection with several projects where its cached items
        live — per-item calls then need no lookup."""
        if self.manager is None or self.df is None or "project" not in self.df.columns:
            return
        for customer, client in self.manager.clients.items():
            known = getattr(client, "_project_of", None)
            if known is None or len(getattr(client, "projects", None) or []) <= 1:
                continue
            rows = self.df[(self.df["customer_name"] == customer) & self.df["project"].notna()]
            known.update(zip(rows["id"].astype(int), rows["project"]))

    def provider_label(self, customer_name: str | None = None) -> str:
        """The customer's tracker name for UI labels ('Azure DevOps'/'Jira')."""
        if self.manager and customer_name in (self.manager.clients or {}):
            return self.manager.clients[customer_name].display_name
        return "Tracker"

    def capabilities(self, customer_name: str | None = None):
        """The customer's tracker capabilities; permissive defaults when the
        customer has no connected provider (UI then behaves as before)."""
        from .trackers.base import TrackerCapabilities

        if self.manager and customer_name in (self.manager.clients or {}):
            return self.manager.clients[customer_name].capabilities()
        return TrackerCapabilities()

    def _client(self, customer_name: str | None = None):
        """The customer's connection — any one without a customer; None
        when nothing is connected."""
        clients = (self.manager.clients or {}) if self.manager else {}
        if customer_name in clients:
            return clients[customer_name]
        return None if customer_name else next(iter(clients.values()), None)

    def process(self, customer_name: str | None = None, project: str | None = None):
        """The process (levels, boards, states — trackers/process.py) of the
        customer's tracker project, its main one by default; None for a
        tracker without one (Jira) or when not connected."""
        client = self._client(customer_name)
        return client.process(project) if client is not None else None

    def has_process(self, customer_name: str) -> bool | None:
        """Whether the customer's tracker has a process to read (Azure
        DevOps, the Demo's Webshop) or none (Jira, the Demo's Helpdesk):
        connected, its connection's; not connected, the tracker its customers
        row names, as setup_manager read it before connecting (_has_process).
        None when not known: no tracker, or before the trackers were read."""
        if not customer_name:
            return None
        client = self._client(customer_name)
        if client is not None:
            return client.process() is not None
        return getattr(self, "_has_process", {}).get(customer_name)

    def done_statuses(self, customer_name: str, project: str | None = None):
        """The statuses in the Done category of the customer's tracker (Jira's
        statusCategory "done"), for a tracker whose status is its column
        (TrackerProvider.done_statuses); None when not connected, or when the
        tracker names none or can't read them. May do one blocking HTTP call
        (Jira's statuses, on a cache miss) — call via to_thread from async
        code."""
        client = self._client(customer_name) if customer_name else None
        done = getattr(client, "done_statuses", None)
        if done is None:
            return None
        try:
            statuses = done(project)
        except Exception as e:
            self.log.error(f"Done statuses failed for {customer_name}: {e}")
            return None
        return frozenset(statuses) if statuses is not None else None

    def state_options(self, customer_name: str | None = None, project: str | None = None,
                      wtype: str | None = None) -> list:
        """State names for a customer's tracker — of one type, in one of its
        projects, where its process says (Jira: its project statuses, cached
        on the provider after the first fetch). May do one blocking HTTP
        call on a cache miss — call via to_thread from async code."""
        if self.manager and customer_name in (self.manager.clients or {}):
            try:
                process = self.process(customer_name, project)
                states = (process.state_options(wtype) if process
                          else self.manager.clients[customer_name].state_options())
                if states:
                    return list(states)
            except Exception as e:
                self.log.error(f"State options failed for {customer_name}: {e}")
        return list(DEFAULT_STATE_OPTIONS)

    # preferred_type, type_hierarchy, levels and task_types ask the customer's
    # own connection only (spec next-ui-build-7 D3): a customer that is not
    # connected has its own cached items' levels (_cached_levels), never
    # another customer's tracker's — but no task level where its tracker has
    # no process (Jira), as when it is connected. Without a customer: any
    # connection, as before (the command palette's presets), else the
    # default hierarchy.

    def preferred_type(self, customer_name: str | None = None, project: str | None = None) -> str:
        """The default board level for a customer's tracker project (User
        Story on Agile, Issue on Basic, Story for Jira — its Sub-task leaf is
        auxiliary); not connected: its cached working level's."""
        client = self._client(customer_name)
        if client is None:
            return self._cached_levels(customer_name, project).working_type
        process = client.process(project)
        return process.working_type if process else client.preferred_type()

    def type_hierarchy(self, customer_name: str | None = None, project: str | None = None) -> tuple:
        """Work-item types root → the working level for a customer's tracker
        project — not connected: its cached items' (the default hierarchy
        when none is cached) — the task level apart: task_types(). UI code
        should consume this instead of hard-coding Epic/Feature/User Story."""
        client = self._client(customer_name)
        if client is None:
            return self._cached_levels(customer_name, project).types
        process = client.process(project)
        return process.types if process else client.type_hierarchy()

    def levels(self, customer_name: str | None = None, project: str | None = None) -> list:
        """Each work-item level's types root → leaf, the task level included —
        one type per level for a tracker without a process; not connected:
        its cached items' levels."""
        client = self._client(customer_name)
        if client is None:
            return [level.types for level in self._cached_levels(customer_name, project).levels]
        process = client.process(project)
        if process is None:
            return [(t,) for t in self.type_hierarchy(customer_name)]
        return [level.types for level in process.levels]

    def split_columns(self, customer_name: str, project: str | None, wtype: str) -> set[str]:
        """The split columns (a Doing and a Done half) of the board `wtype`'s
        cards live on, in the customer's `project` — as its tracker read
        them with the columns. Empty when the customer is not connected, on
        the task level (no board), or for a tracker without them (Jira)."""
        client = self._client(customer_name) if customer_name else None
        split = getattr(client, "split_columns", None)
        if split is None:
            return set()
        process = self.process(customer_name, project)
        board = process.board(wtype) if process else wtype
        if not board:
            return set()
        return set(split(board, project) or ())

    def task_types(self, customer_name: str | None = None, project: str | None = None) -> tuple:
        """The types on the level below the working one (Task; Bug where a
        team tracks bugs with tasks) — none for a tracker without a process
        (Jira), connected or not; not connected: its cached items' task
        level (_cached_levels), never another customer's, unless the tracker
        its row names has no process (setup_manager)."""
        if self._client(customer_name) is None:
            if customer_name and getattr(self, "_has_process", {}).get(customer_name) is False:
                return ()
            return self._cached_levels(customer_name, project).task_types
        process = self.process(customer_name, project)
        return process.task_types if process else ()

    def _state_categories(self, df: pd.DataFrame) -> pd.Series:
        """Each item's state category (Proposed, InProgress, Resolved,
        Completed, Removed) from its project's process — guessed from the
        state's name where there is none: a tracker without one (Jira), or a
        customer that is not connected, never from another customer's."""
        def category(row):
            customer = row["customer_name"]
            process = self.process(customer, row.get("project")) if customer else None
            return (process.category(row["type"], row["state"]) if process
                    else guess_category(row["state"]))

        if self._client() is None:  # nothing connected
            return df["state"].map(guess_category)
        return df.apply(category, axis=1)

    async def refresh_tracker_data(self, incremental: bool = False):
        if not self.manager:
            self.log.warning("No DevOps connections available")
            return None

        self._syncs_under_way += 1  # sync_running, until it ends however it ends
        try:
            async with self._update_lock:
                async with _sync_slot():  # shared by every user's syncs
                    await self._update_devops_locked(incremental)
        finally:
            self._syncs_under_way -= 1

    async def _update_devops_locked(self, incremental: bool):
        max_ids = None
        changed_dates = None
        fetching_in_full: set = set()  # (customer, project) — see below
        if incremental:
            self.log.info("Performing incremental update of devops data")
            max_id_df = await self.query_engine.function_db("get_devops_watermarks")
            if not max_id_df.empty:
                max_ids = dict(
                    zip(max_id_df["customer_name"], max_id_df["max_id"].astype(int))
                )
                # Track max changed_date per customer to catch external edits
                changed_dates = {
                    row["customer_name"]: row["max_changed_date"]
                    for _, row in max_id_df.iterrows()
                    if row["max_changed_date"]
                }
                self.log.info(
                    f"Performing incremental refresh with max IDs per customer: {max_ids}",
                )
                # A tracker project linked since (or cached before projects
                # were recorded), or types not synced before (tasks), have
                # older items the watermark would skip: such a customer is
                # fetched in full — recorded once the merge is saved, below.
                unsynced = await self._unsynced_customers()
                for customer in unsynced:
                    max_ids.pop(customer, None)
                    changed_dates.pop(customer, None)
                    fetching_in_full.update(
                        (customer, p) for p in self.manager.projects(customer))
                if unsynced:
                    self.log.info(f"Fetching in full (a project or type not synced yet): {sorted(unsynced)}")
            else:
                self.log.warning(
                    "No existing devops data found, performing full refresh"
                )
                incremental = False
        else:
            self.log.info("Getting latest devops data (full refresh)")

        # Blocking Azure DevOps API traffic — run in a worker thread so the
        # scheduled hourly sync doesn't freeze the UI for all clients.
        status, devops_df, failed = await asyncio.to_thread(
            self.manager.get_epics_feature_df,
            max_ids=max_ids if incremental else None,
            changed_dates=changed_dates if incremental else None,
        )

        if status:
            if failed:
                self.log.warning(
                    f"Work items not fetched for {sorted(failed)}: their cached items "
                    "stay, and the next sync fetches them again")
            if incremental and not devops_df.empty:
                self.log.info(f"Merging {len(devops_df)} devops records (new + edited)")
                await self.query_engine.function_db(
                    "update_devops_data", df=devops_df, mode="merge"
                )
                user_msg = (
                    f"DevOps refresh complete — merged {len(devops_df)} records"
                )
            elif incremental and devops_df.empty:
                self.log.info("No new or changed devops records")
                user_msg = "DevOps refresh complete — no new records"
            else:
                # A full refresh replaces the cache — except when a customer's
                # fetch failed: replacing would drop its cached items as if it
                # had none, so the others' are merged in instead.
                await self.query_engine.function_db(
                    "update_devops_data", df=devops_df, mode="merge" if failed else "replace"
                )
                user_msg = (
                    f"DevOps full refresh complete — loaded {len(devops_df)} records"
                )

            # Only now, with the merge saved, and only the customers whose
            # fetch succeeded (one with no items too): a fetch that failed,
            # raised or was cancelled leaves them unsynced, so the next sync
            # fetches them in full again.
            self._fully_fetched.update(
                (customer, project) for customer, project in fetching_in_full
                if customer not in failed)
            await self.load_df()

            # Record sync timestamps
            if incremental:
                self.last_incremental_sync = clock.now_local()
            else:
                self.last_full_sync = clock.now_local()

            self.log.info(f"DevOps update result: {user_msg}")
        else:
            self.log.error(f"Error when updating the devops data: {devops_df}")

    async def load_df(self):
        # Current customers only — a disabled customer's cached items stay
        # in the table but disappear from the board/pickers until re-enabled.
        df = await self.query_engine.function_db("get_visible_devops_items")
        self.df = df if not df.empty else None
        if self.df is None:
            self.log.warning("DevOps dataframe is empty")
        else:
            self.df["display_name"] = self.df.apply(
                lambda row: f"{row['type']}: {int(row['id'])} - {row['title']}", axis=1
            )
            self.df["state_category"] = self._state_categories(self.df)
            self._remember_projects()
            self.log.info(f"DevOps dataframe loaded with {len(self.df)} rows")

