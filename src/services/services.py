"""
Service Layer

Thin wrappers around engines for UI-triggered operations.
All user feedback goes through the event bus.

Note: the old DatabaseService/TimerService scaffolding was removed — it queried
tables and methods that don't exist and had no callers. The DevOps refreshes no
longer need a worker thread either: TrackerEngine.refresh_tracker_data() runs its
blocking API traffic via asyncio.to_thread internally, so awaiting it on the
main loop keeps the UI responsive.
"""

from ..core.app import AppCore, get_tracker_engine

# What the user's trackers are to a sync (TrackerSyncService.state): no
# customer of theirs uses one, their engine is not ready yet, or it is.
NONE = "none"
CONNECTING = "connecting"
READY = "ready"

NO_TRACKER = "No tracker configured"
NOT_CONNECTED_YET = "Your trackers are not connected yet — try again in a moment"


class BaseService:
    """Base class for all services: holds core, logger, and event bus."""

    def __init__(self, core: AppCore):
        self.core = core
        self.logger = core.logger
        self.event_bus = core.event_bus


class TrackerSyncService(BaseService):
    """Azure DevOps sync operations with user feedback."""

    def engine(self):
        """The user's ready tracker engine, or None: one still connecting, or
        one a restart dropped, is never synced (spec next-ui-build-5 D15 fix
        6). The same engine whichever of their tabs, or the API, started it."""
        return get_tracker_engine(self.core.user_key)

    async def state(self) -> str:
        """READY when the user's engine is ready; else CONNECTING when one of
        their customers has a tracker connection (get_tracker_connections, as
        the engine connects to), NONE when none has. A failed database read
        raises."""
        if self.engine() is not None:
            return READY
        connections = await self.core.query_engine.function_db("get_tracker_connections")
        return CONNECTING if connections is not None and not connections.empty else NONE

    async def _not_ready(self) -> None:
        """Tell why there is no engine to sync: not connected yet, or no tracker."""
        try:
            state = await self.state()
        except Exception as e:
            self.logger.error(f"Could not read the trackers: {e}")
            self.event_bus.notify(f"Could not read your trackers: {e}", type_="negative")
            return
        self.event_bus.notify(NO_TRACKER if state == NONE else NOT_CONNECTED_YET,
                              type_="warning")

    async def refresh_incremental(self):
        """Run an incremental DevOps refresh. Notifies on start and completion."""
        engine = self.engine()
        if engine is None:
            await self._not_ready()
            return
        try:
            self.event_bus.notify("Starting tracker incremental refresh...", type_="info")
            await engine.refresh_tracker_data(incremental=True)
            self.event_bus.notify("Tracker refresh completed successfully!", type_="positive")
            self.event_bus.emit("devops_refreshed")
        except Exception as e:
            self.logger.error(f"DevOps refresh failed: {e}")
            self.event_bus.notify(f"Tracker refresh failed: {e}", type_="negative")

    async def refresh_full(self):
        """Run a full DevOps refresh (can take minutes for large orgs)."""
        engine = self.engine()
        if engine is None:
            await self._not_ready()
            return
        try:
            self.event_bus.notify(
                "Starting FULL tracker refresh (this may take several minutes)...",
                type_="warning",
            )
            await engine.refresh_tracker_data(incremental=False)
            self.event_bus.notify("Full tracker refresh completed successfully!", type_="positive")
            self.event_bus.emit("devops_refreshed")
        except Exception as e:
            self.logger.error(f"Full DevOps refresh failed: {e}")
            self.event_bus.notify(f"Full tracker refresh failed: {e}", type_="negative")
