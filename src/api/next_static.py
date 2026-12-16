"""The built front end at /next (spec next-ui-build-1 B2).

`npm run build` in frontend/ writes frontend/dist with Vite's base /next/:
index.html, and its files under assets/. /next/assets/<file> is that file as
it is; every other /next path is index.html, whose router shows the page.
Without a build, every /next path answers 503 with how to make one. Locally
the front end usually runs on Vite's dev server instead (port 5173, which
proxies /api to this app).
"""

from pathlib import Path

from fastapi import APIRouter
from fastapi.responses import FileResponse, PlainTextResponse, Response

DIST = Path(__file__).resolve().parents[2] / "frontend" / "dist"
NOT_BUILT = "The front end is not built: cd frontend && npm run build"
ASSETS = "assets/"

router = APIRouter(include_in_schema=False)


@router.get("/next")
@router.get("/next/{path:path}")
def next_page(path: str = "") -> Response:
    """A file under assets/, else index.html; 503 without a build. Read
    from DIST on every request, so a new build is served without a restart."""
    index = DIST / "index.html"
    if not index.is_file():
        return PlainTextResponse(NOT_BUILT, status_code=503)
    if path.startswith(ASSETS):
        return _asset(path.removeprefix(ASSETS))
    # no-cache: the browser asks again, so a new build's index (and through
    # it the new assets) is picked up at once.
    return FileResponse(index, media_type="text/html", headers={"Cache-Control": "no-cache"})


def _asset(name: str) -> Response:
    """A built file, only from inside assets/ ("..", links out: 404)."""
    folder = (DIST / ASSETS).resolve()
    file = (folder / name).resolve()
    if not file.is_relative_to(folder) or not file.is_file():
        return Response(status_code=404)
    return FileResponse(file)


def install(app) -> None:
    """Serve /next from the app."""
    app.include_router(router)
