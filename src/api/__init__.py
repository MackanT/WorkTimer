"""The new front end's API (Phase B; spec next-ui-build-1 B1, B2).

Off unless WORKTIMER_NEXT_UI is "1": main.py installs it only then, and
without it neither /api nor /next exists, so the app is exactly as before.
On, it adds the typed JSON API at /api, one APIRouter per area, behind the
same sign-in (deps.py) and cross-site guard (src/http_safety.py) as the
pages, and the built front end at /next (next_static.py).

A validation error's 422 under /api leaves out the `input` FastAPI echoes by
default (spec next-ui-build-3 C3): a body's token never comes back in one. No
client reads it; the front end shows each error's `msg`. Other paths keep
FastAPI's answer.
"""

import inspect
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
    from . import (routes_board, routes_bonus, routes_customers, routes_data, routes_entries,
                   routes_exports, routes_help, routes_log, routes_me, routes_order,
                   routes_projects, routes_reports, routes_settings, routes_shell, routes_time,
                   routes_timers, routes_tracker, routes_work_item_add,
                   routes_work_item_images, routes_work_item_settings, routes_work_items)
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
    router.include_router(routes_bonus.router)
    router.include_router(routes_reports.router)
    router.include_router(routes_exports.router)
    router.include_router(routes_settings.router)
    router.include_router(routes_log.router)
    router.include_router(routes_help.router)
    router.include_router(routes_data.router)
    router.include_router(routes_board.router)
    router.include_router(routes_work_items.router)
    router.include_router(routes_work_item_add.router)
    router.include_router(routes_work_item_images.router)
    router.include_router(routes_work_item_settings.router)
    return router


def _is_api(path: str) -> bool:
    return path == PREFIX or path.startswith(PREFIX + "/")


def without_input(errors) -> list[dict]:
    """FastAPI's validation errors without the `input` each one echoes (C3)."""
    return [{key: value for key, value in error.items() if key != "input"}
            for error in errors]


def _validation_handler(app):
    """The app's handler for a request that fails validation: under /api a
    422 {"detail": [...]} without the inputs; elsewhere the handler the app
    had (FastAPI's own)."""
    from fastapi.encoders import jsonable_encoder
    from fastapi.exception_handlers import request_validation_exception_handler
    from fastapi.exceptions import RequestValidationError
    from fastapi.responses import JSONResponse

    other = app.exception_handlers.get(RequestValidationError,
                                       request_validation_exception_handler)

    async def handler(request, exc):
        if _is_api(request.url.path):
            return JSONResponse({"detail": jsonable_encoder(without_input(exc.errors()))},
                                status_code=422)
        answer = other(request, exc)
        return await answer if inspect.isawaitable(answer) else answer

    return handler


def install(app) -> None:
    """Add /api and /next to the app. main.py calls it before ui.run, and
    only when enabled()."""
    from fastapi.exceptions import RequestValidationError

    from . import next_static, routes_shell

    app.add_exception_handler(RequestValidationError, _validation_handler(app))
    app.include_router(api_router())
    next_static.install(app)
    # Last: any other /api path answers a JSON 404, not NiceGUI's HTML page.
    app.include_router(routes_shell.unknown)
