"""The new front end's API (Phase B; spec next-ui-build-1 B1, B2).

Off unless WORKTIMER_NEXT_UI is "1": main.py installs it only then, and
without it neither /api nor /next exists, so the app is exactly as before.
On, it adds the typed JSON API at /api, one APIRouter per area, behind the
same sign-in (deps.py) and cross-site guard (src/http_safety.py) as the
pages, and the built front end at /next (next_static.py).
"""

import os

from fastapi import APIRouter
from fastapi.routing import APIRoute

SWITCH = "WORKTIMER_NEXT_UI"
PREFIX = "/api"


def enabled() -> bool:
    """The switch is on: WORKTIMER_NEXT_UI is "1" (as WORKTIMER_TEST_COPY,
    spaces around it aside). "true", "yes" or "0" leave it off."""
    return (os.getenv(SWITCH) or "").strip() == "1"


def _operation_id(route: APIRoute) -> str:
    """A route's operationId is its function's name (`me`), so the front
    end's generated types name operations plainly."""
    return route.name


def api_router() -> APIRouter:
    """Every /api route: each area's router under the one prefix. A request
    without a sign-in gets 401 and an ApiError body (deps.py)."""
    from . import (routes_customers, routes_entries, routes_me, routes_order, routes_projects,
                   routes_shell, routes_time, routes_timers, routes_tracker)
    from .models import ApiError

    router = APIRouter(
        prefix=PREFIX,
        responses={401: {"model": ApiError, "description": "Not signed in"}},
        generate_unique_id_function=_operation_id,
    )
    router.include_router(routes_me.router)
    router.include_router(routes_shell.router)
    router.include_router(routes_time.router)
    router.include_router(routes_projects.router)
    router.include_router(routes_customers.router)
    router.include_router(routes_timers.router)
    router.include_router(routes_entries.router)
    router.include_router(routes_tracker.router)
    router.include_router(routes_order.router)
    return router


def install(app) -> None:
    """Add /api and /next to the app. main.py calls it before ui.run, and
    only when enabled()."""
    from . import next_static, routes_shell

    app.include_router(api_router())
    next_static.install(app)
    # Last: any other /api path answers a JSON 404, not NiceGUI's HTML page.
    app.include_router(routes_shell.unknown)
