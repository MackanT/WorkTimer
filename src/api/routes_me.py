"""GET /api/me: who the signed-in user is (spec next-ui-build-1, ticket 01),
and the accent the shell themes itself with (spec next-ui-build-5 D1, D6)."""

from fastapi import APIRouter

from .. import appearance
from .deps import CurrentUser
from .models import Me

router = APIRouter(tags=["me"])


@router.get("/me", response_model=Me)
async def me(user: CurrentUser) -> Me:
    """The user's key, whether they are the owner, their time zone, their
    long-timer limit, the app's version and their accent colour."""
    from ..services.update_checker import _current_version

    zone = await user.timezone()
    return Me(user_key=user.key, is_owner=user.is_owner, timezone=zone.key,
              long_timer_hours=user.long_timer_hours(), version=_current_version(),
              accent=appearance.read_accent(user.config_loader))
