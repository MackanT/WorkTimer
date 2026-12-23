"""The general settings (spec next-ui-build-5 D1–D3, D5, D6; ticket 02): the
routes behind the new Settings page's General section.

GET /api/settings/general answers the user's time zone and the zones they can
pick (the data layer's get_timezone_names), their targets and long-timer
limit (src/time_settings.py, as NiceGUI's Reports and its long-timer check
read them) and their accent (src/appearance.py). Each write sets one thing
and answers the general settings as they are after it:

- PUT /api/settings/timezone saves the zone with the data layer's
  set_user_timezone; a name it refuses is a 422 "Unknown time zone". The API
  reads the zone on every request, so the new app's dates follow it at once;
  NiceGUI tabs already open keep the old one until they are reloaded (D5).
- PUT /api/settings/time takes all three time settings, within the mockup's
  bounds (0–24 h, 0–1000 %, 0–24 h; 0 = no target, or no warning), and saves
  them through time_settings.save: merged into the user's time_settings.yml,
  its rounding and currency kept, and the user's loader reloaded, so Reports,
  /api/me and NiceGUI's tabs read them on their next look (D3).
- PUT /api/settings/accent takes one of the seven accents' keys (D6), else a
  422, and saves it in the user's appearance.yml (D2).

A write sets a value, so a repeat changes nothing, and none takes a request
id. Each user's settings are their own: the zone is their users row (row-level
security), and the files are in their own settings folder (ConfigLoader.
USER_FILES). The cross-site guard (src/http_safety.py) refuses the writes from
another site.
"""

import asyncio

from fastapi import APIRouter
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from .. import appearance, time_settings
from .deps import ApiUser, CurrentUser
from .models import ApiError, GeneralSettings, SaveAccent, SaveTimeSettings, SaveTimezone

UNKNOWN_TIMEZONE = "Unknown time zone"
UNREADABLE_TIME_SETTINGS = ("Your time settings file could not be read, so nothing was saved: "
                            "fix or remove it, then save again")

router = APIRouter(tags=["settings"])


async def _general(user: ApiUser) -> GeneralSettings:
    """The user's general settings as they are now."""
    zone = await user.timezone()
    names = await user.call("get_timezone_names")
    times = time_settings.read(user.config_loader)
    return GeneralSettings(
        timezone=zone.key, timezones=names,
        target_hours_per_day=times.target_hours_per_day,
        target_percent=times.target_percent,
        long_timer_hours=times.long_timer_hours,
        accent=appearance.read_accent(user.config_loader))


@router.get("/settings/general", response_model=GeneralSettings)
async def general_settings(user: CurrentUser) -> GeneralSettings:
    """The user's time zone and the zones they can pick, their targets and
    long-timer limit, and their accent."""
    return await _general(user)


@router.put(
    "/settings/timezone",
    response_model=GeneralSettings,
    responses={422: {"description": "A zone the app does not offer: \"Unknown time zone\""}},
)
async def save_timezone(user: CurrentUser, body: SaveTimezone) -> JSONResponse:
    """Make the zone the user's, and answer the general settings. Calendar
    time in the API follows it from the next request."""
    try:
        await user.call("set_user_timezone", body.timezone)
    except ValueError:
        return JSONResponse({"detail": UNKNOWN_TIMEZONE}, status_code=422)
    return JSONResponse(jsonable_encoder(await _general(user)))


@router.put(
    "/settings/time",
    response_model=GeneralSettings,
    responses={
        409: {"model": ApiError,
              "description": "The user's time_settings.yml is not settings WorkTimer can read: "
                             "merging into it would drop what it holds"},
        422: {"description": "A value missing, or outside its bounds"},
    },
)
async def save_time_settings(user: CurrentUser, body: SaveTimeSettings) -> JSONResponse:
    """Save the three time settings into the user's time_settings.yml, its
    other keys kept, and answer the general settings. Reports, /api/me and
    NiceGUI's tabs read them on their next look."""
    try:
        await asyncio.to_thread(time_settings.save, user.config_loader, body.model_dump())
    except ValueError:
        return JSONResponse({"detail": UNREADABLE_TIME_SETTINGS}, status_code=409)
    return JSONResponse(jsonable_encoder(await _general(user)))


@router.put(
    "/settings/accent",
    response_model=GeneralSettings,
    responses={422: {"description": "Not one of the seven accents' keys"}},
)
async def save_accent(user: CurrentUser, body: SaveAccent) -> JSONResponse:
    """Make the accent the user's, and answer the general settings."""
    await asyncio.to_thread(appearance.save_accent, user.config_loader, body.accent)
    return JSONResponse(jsonable_encoder(await _general(user)))
