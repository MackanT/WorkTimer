"""The signed-in user of an /api request (spec next-ui-build-1 B1).

Every route takes `CurrentUser`: the user key from globals.signed_in_user
(the verified Access sign-in, or user 1 in single-user mode), 401 with a JSON
body without one, and that user's data layer: the shared PgDatabase their
NiceGUI tabs use, called in a worker thread as QueryEngine.function_db does.
Owner = user 1, as `core.user_key == LOCAL_USER` in the pages.
"""

import logging
import math
from dataclasses import dataclass
from typing import TYPE_CHECKING, Annotated
from zoneinfo import ZoneInfo

from fastapi import Depends, HTTPException, Request

from .. import clock
from ..config import ConfigLoader, long_timer_hours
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

    def _time_settings(self) -> dict | None:
        return self.config_loader.get_raw_dict("ui").get("time_settings")

    def long_timer_hours(self) -> float:
        """The user's long-timer limit (time_settings.long_timer_hours), as
        the shell's running-timer check reads it."""
        return long_timer_hours(self._time_settings())

    def target_hours_per_day(self) -> float:
        """The hours of a full workday's target (time_settings.
        target_hours_per_day), as NiceGUI's Reports reads it: 8 when it is
        missing or 0, and when it is not a number."""
        return _report_setting(self._time_settings(), "target_hours_per_day",
                               TARGET_HOURS_PER_DAY_DEFAULT)

    def target_percent(self) -> float:
        """The target's percent when no customer has an expected work %
        (time_settings.target_percent), as NiceGUI's Reports reads it: 100
        when it is missing or 0, and when it is not a number."""
        return _report_setting(self._time_settings(), "target_percent",
                               TARGET_PERCENT_DEFAULT)


TARGET_HOURS_PER_DAY_DEFAULT = 8.0
TARGET_PERCENT_DEFAULT = 100.0


def _report_setting(time_settings: dict | None, name: str, default: float) -> float:
    """A number of time_settings the way NiceGUI's Reports reads it
    (float(value or default)), with what it cannot read, a value that is
    not a number, taken as the default too."""
    value = (time_settings or {}).get(name)
    if isinstance(value, bool) or not value:
        return default
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    return number if math.isfinite(number) else default


async def api_user(request: Request) -> ApiUser:
    """The request's user, or 401 {"detail": "Not signed in"}."""
    from ..core import get_config_loader
    from ..globals import QueryEngine, signed_in_user

    key = await signed_in_user(request)
    if key is None:
        raise HTTPException(status_code=401, detail=NOT_SIGNED_IN)
    # On the event loop, as a NiceGUI tab makes them (AppCore.get_or_initialize):
    # the user's first request in this process loads their settings and opens
    # their data layer, later ones find both. With one thread making them, the
    # API and the user's tabs always share the same ones.
    loader = get_config_loader(key)
    engine = QueryEngine(file_name=loader.get("settings").db_path,
                         log_engine=logging.getLogger(f"Database.user{key}"), user_key=key)
    return ApiUser(key, engine, loader)


CurrentUser = Annotated[ApiUser, Depends(api_user)]
