"""The B shell's API (spec next-ui-build-1, ticket 04).

GET /api/update is the owner's update badge, as the NiceGUI shell gets it
(src/pages/root.py): the latest version from update_checker's daily check, and
main's changelog sections newer than the running version. A check that could
not tell adds `checked: false`, so Help's About says the check is unavailable
rather than up to date (spec next-ui-build-5 D14, ticket 15). Only user 1 gets
it; for everyone else the check never runs.

`unknown` answers every other /api path with a JSON 404. api.install adds it
after every other route, so it only gets what no /api route takes. It returns
its answer rather than raising: NiceGUI's own 404 handler turns a raised 404
into its HTML error page.
"""

import asyncio
import logging

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from starlette.routing import Match

from .deps import CurrentUser
from .models import UpdateInfo

NOT_FOUND = "Not found"
METHOD_NOT_ALLOWED = "Method Not Allowed"  # FastAPI's own text for a 405
_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]

logger = logging.getLogger(__name__)

router = APIRouter(tags=["shell"])


@router.get("/update", response_model=UpdateInfo, response_model_exclude_none=True)
async def update(user: CurrentUser) -> UpdateInfo:
    """The newer version on main and what's new since the running one, for
    the owner, or that the check could not tell; {"available": false} for
    everyone else."""
    from ..services import update_checker

    if not user.is_owner:
        return UpdateInfo(available=False)
    result = await update_checker.check_for_update()
    if result.get("checked") is False:
        return UpdateInfo(available=False, checked=False)
    if not result.get("available"):
        return UpdateInfo(available=False)
    # The local changelog predates the announced version: main's has it.
    try:
        text = await asyncio.to_thread(update_checker.fetch_remote_changelog_blocking)
        news = update_checker.extract_whats_new(text, result["current"])
    except Exception as e:
        logger.debug(f"No changelog for the update badge: {e!r}")
        news = ""
    return UpdateInfo(available=True, latest=result["latest"], current=result["current"],
                      whats_new=news)


unknown = APIRouter(include_in_schema=False)


@unknown.api_route("/api", methods=_METHODS)
@unknown.api_route("/api/{path:path}", methods=_METHODS)
async def unknown_api_path(request: Request) -> JSONResponse:
    """404 {"detail": "Not found"}; a path an /api route takes with another
    method keeps its 405, as FastAPI answers it."""
    allowed = _methods_elsewhere(request)
    if allowed:
        return JSONResponse({"detail": METHOD_NOT_ALLOWED}, status_code=405,
                            headers={"Allow": ", ".join(sorted(allowed))})
    return JSONResponse({"detail": NOT_FOUND}, status_code=404)


def _methods_elsewhere(request: Request) -> set[str]:
    """The methods other routes take at this request's path. A route with a
    matching path but another method only matches partly, and the router
    prefers this catch-all's full match to it."""
    methods: set[str] = set()
    for route in request.app.router.routes:
        if getattr(route, "endpoint", None) is unknown_api_path:
            continue
        match, _ = route.matches(request.scope)
        if match is Match.PARTIAL:
            methods |= set(getattr(route, "methods", None) or ())
    return methods
