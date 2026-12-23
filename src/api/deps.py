"""The signed-in user of an /api request (spec next-ui-build-1 B1).

Every route takes `CurrentUser`: the user key from globals.signed_in_user
(the verified Access sign-in, or user 1 in single-user mode), 401 with a JSON
body without one, and that user's data layer: the shared PgDatabase their
NiceGUI tabs use, called in a worker thread as QueryEngine.function_db does.
Owner = user 1, as `core.user_key == LOCAL_USER` in the pages.
"""

import logging
from dataclasses import dataclass
from typing import TYPE_CHECKING, Annotated
from zoneinfo import ZoneInfo

from fastapi import Depends, HTTPException, Request

from .. import clock, time_settings
from ..config import ConfigLoader
from ..pg_connection import LOCAL_USER

if TYPE_CHECKING:
    from ..globals import QueryEngine

NOT_SIGNED_IN = "Not signed in"

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class ApiUser:
    """A request's user: their key, data layer and settings."""

    key: int
    query_engine: "QueryEngine"
    config_loader: ConfigLoader

    @property
    def is_owner(self) -> bool:
        return self.key == LOCAL_USER

    async def call(self, method: str, *args, **kwargs):
        """A data-layer method of this user's, run in a worker thread."""
        return await self.query_engine.function_db(method, *args, **kwargs)

    async def timezone(self) -> ZoneInfo:
        """The user's zone (users.timezone); the default when Python doesn't
        know it, as AppCore._load_timezone."""
        name = await self.call("get_user_timezone")
        try:
            return ZoneInfo(name)
        except Exception:
            logger.warning(f"Unknown time zone '{name}' — using {clock.DEFAULT_ZONE}")
            return ZoneInfo(clock.DEFAULT_ZONE)

    # The time settings come from the loader's current UI config, through
    # src/time_settings.py as NiceGUI's Reports and its long-timer check read
    # them, so a save in either app is read here at once (next-ui-build-5 D3).

    def long_timer_hours(self) -> float:
        """The user's long-timer limit (time_settings.long_timer_hours): 0 =
        off; the default, 9, when it is missing or unreadable."""
        return time_settings.read(self.config_loader).long_timer_hours

    def target_hours_per_day(self) -> float:
        """The hours of a full workday's target (time_settings.
        target_hours_per_day): 0 = no target (D4); 8 when it is missing or
        unreadable."""
        return time_settings.read(self.config_loader).target_hours_per_day

    def target_percent(self) -> float:
        """The target's percent when no customer has an expected work %
        (time_settings.target_percent): 0 = no target (D4); 100 when it is
        missing or unreadable."""
        return time_settings.read(self.config_loader).target_percent


async def api_user(request: Request) -> ApiUser:
    """The request's user, or 401 {"detail": "Not signed in"}."""
    from ..core import get_config_loader
    from ..core.events import user_logger
    from ..globals import QueryEngine, signed_in_user

    key = await signed_in_user(request)
    if key is None:
        raise HTTPException(status_code=401, detail=NOT_SIGNED_IN)
    # On the event loop, as a NiceGUI tab makes them (AppCore.get_or_initialize):
    # the user's first request in this process loads their settings and opens
    # their data layer, later ones find both. With one thread making them, the
    # API and the user's tabs always share the same ones.
    # The data layer's logger is the user's own, its lines kept in their log
    # (GET /api/log) with no tab open too (spec next-ui-build-5 D8).
    loader = get_config_loader(key)
    engine = QueryEngine(file_name=loader.get("settings").db_path,
                         log_engine=user_logger("Database", key), user_key=key)
    return ApiUser(key, engine, loader)


CurrentUser = Annotated[ApiUser, Depends(api_user)]
