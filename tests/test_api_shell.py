"""The B shell's API (spec next-ui-build-1, ticket 04): GET /api/update for the
owner's update badge, the JSON 404 every unknown /api path gets, and the new
shell's navigation, which follows config/config_ui.yml's but for Data Input,
Log and Documentation.

The app is put together as main.py does it (main.install_routes) on a plain
FastAPI app that, like NiceGUI's, answers a raised 404 with an HTML page. The
update check's network fetches are faked, and its daily gate reads a dict, so
nothing reaches GitHub or NiceGUI's storage. The users live on throwaway
databases of the dev Postgres; a hosted one carries a simulated Access token
(tests/_access.py).
"""

import re
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml
from fastapi import FastAPI
from fastapi.responses import HTMLResponse
from starlette.testclient import TestClient

import main
from _access import ADA, CONFIG, token, verifier
from src import api, auth
from src import globals as wt_globals
from src.api import next_static
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.services import update_checker

ROOT = Path(__file__).resolve().parents[1]
NICEGUI_404 = "<html><body>404: NiceGUI's page</body></html>"
SAME_ORIGIN = {"Sec-Fetch-Site": "same-origin"}

CHANGELOG = """\
## Changelog
### 99.0.0 (2027-03-01)
- **Features**
  - ad the newest thing

### 7.0.0 (2027-01-10)
- ad the new front end for everyone

### 6.5.0 (2026-12-16)
- ad the new front end behind a switch

### 6.4.3 (2026-12-16)
- up older news
"""


class _App(FastAPI):
    """The app as NiceGUI gives it: FastAPI plus on_startup (the heartbeat's),
    and an HTML page for a raised 404 (NiceGUI's exception_handler(404))."""

    def __init__(self):
        super().__init__()

        @self.exception_handler(404)
        async def _html_404(request, exception):
            return HTMLResponse(NICEGUI_404, status_code=404)

    def on_startup(self, handler):
        self.startup = handler


def _client(monkeypatch, switch: str | None = "1") -> TestClient:
    """The app as main.py sets it up, with WORKTIMER_NEXT_UI = `switch`."""
    if switch is None:
        monkeypatch.delenv(api.SWITCH, raising=False)
    else:
        monkeypatch.setenv(api.SWITCH, switch)
    app = _App()
    main.install_routes(app)
    return TestClient(app)


# ── An unknown /api path ────────────────────────────────────────────────────


@pytest.mark.parametrize("path", ["/api", "/api/", "/api/nowhere", "/api/me/more",
                                  "/api/update/x", "/api/nowhere?span=Day"])
@pytest.mark.parametrize("method", ["GET", "POST", "PUT", "DELETE"])
def test_an_unknown_api_path_answers_a_json_404(monkeypatch, method, path):
    client = _client(monkeypatch)

    response = client.request(method, path, headers=SAME_ORIGIN)

    assert response.status_code == 404
    assert response.headers["content-type"] == "application/json"
    assert response.json() == {"detail": "Not found"}


def test_a_known_api_path_keeps_its_405(monkeypatch):
    client = _client(monkeypatch)

    response = client.post("/api/me", headers=SAME_ORIGIN)

    assert response.status_code == 405
    assert response.json() == {"detail": "Method Not Allowed"}
    assert response.headers["allow"] == "GET"


def test_the_catch_all_is_the_last_route(monkeypatch):
    paths = [getattr(route, "path", None) for route in _client(monkeypatch).app.routes]

    assert paths[-2:] == ["/api/{path:path}", "/api"]
    assert paths.index("/api/me") < paths.index("/api/{path:path}")
    assert paths.index("/api/update") < paths.index("/api/{path:path}")


def test_the_catch_all_takes_nothing_outside_api(monkeypatch, tmp_path):
    monkeypatch.setattr(next_static, "DIST", tmp_path / "dist")  # not built
    client = _client(monkeypatch)

    assert client.get("/apis").text == NICEGUI_404
    assert client.get("/nowhere").text == NICEGUI_404
    assert client.get("/next/time").text == next_static.NOT_BUILT


def test_with_the_switch_off_an_api_path_is_niceguis_404(monkeypatch):
    client = _client(monkeypatch, switch=None)

    response = client.get("/api/nowhere")

    assert response.status_code == 404
    assert response.text == NICEGUI_404


def test_the_catch_all_is_not_in_the_schema():
    from src.api import openapi

    paths = set(openapi.schema()["paths"])

    assert not paths & {"/api", "/api/", "/api/{path}", "/api/{path:path}"}
    assert {"/api/me", "/api/update"} <= paths  # later tickets add routes


# ── GET /api/update ─────────────────────────────────────────────────────────


@pytest.fixture
def app_db(pg_schema_db, pg_logins, tmp_path, monkeypatch):
    """A fresh database as the app's DATABASE_URL, single-user; the data
    folder and user 1's settings in tmp_path. Yields the admin conninfo."""
    from psycopg.conninfo import make_conninfo

    url = make_conninfo(pg_schema_db, user="worktimer_app", password=pg_logins["worktimer_app"])
    monkeypatch.setenv("DATABASE_URL", url)
    monkeypatch.delenv("DATABASE_URL_READONLY", raising=False)
    monkeypatch.setenv("DB_NAME", str(tmp_path / "data" / "worktimer.db"))
    monkeypatch.setenv("WORKTIMER_SETTINGS_DIR", str(tmp_path / "settings"))
    monkeypatch.setattr(core_app, "_config_loaders", {})
    monkeypatch.setattr(auth, "_config", AuthConfig())
    monkeypatch.setattr(auth, "_verifier", None)
    yield pg_schema_db
    for key in [k for k in wt_globals._shared_databases if k[0] == url]:
        wt_globals._shared_databases.pop(key)
    if url in wt_globals._shared_pools:
        wt_globals._shared_pools.pop(url).close()


@pytest.fixture
def github(monkeypatch) -> SimpleNamespace:
    """main on GitHub, faked: its version (`latest`, None = the running one)
    and its changelog (`changelog`, None = the fetch fails); `reachable` False
    fails every fetch. This install runs 6.5.0. `fetches` lists what was
    fetched. The check's daily gate and process caches start empty."""
    main_branch = SimpleNamespace(latest="99.0.0", changelog=CHANGELOG, reachable=True,
                                  fetches=[])

    def fetch_latest():
        main_branch.fetches.append("pyproject.toml")
        if not main_branch.reachable:
            raise OSError("GitHub is unreachable")
        return main_branch.latest or update_checker._current_version()

    def fetch_changelog():
        main_branch.fetches.append("CHANGELOG.md")
        if main_branch.changelog is None or not main_branch.reachable:
            raise OSError("GitHub is unreachable")
        return main_branch.changelog

    monkeypatch.setattr(update_checker, "_current_version", lambda: "6.5.0")
    monkeypatch.setattr(update_checker, "_fetch_latest_blocking", fetch_latest)
    monkeypatch.setattr(update_checker, "fetch_remote_changelog_blocking", fetch_changelog)
    monkeypatch.setattr(update_checker, "_process_cache", None)
    monkeypatch.setattr(update_checker, "_failed_at", None)
    main_branch.storage = {}
    monkeypatch.setattr(update_checker, "app",
                        SimpleNamespace(storage=SimpleNamespace(general=main_branch.storage)))
    return main_branch


@pytest.mark.postgres
def test_the_owner_gets_the_latest_version_and_whats_new_since_theirs(monkeypatch, app_db,
                                                                      github):
    client = _client(monkeypatch)

    response = client.get("/api/update")

    assert response.status_code == 200
    assert response.json() == {
        "available": True,
        "latest": "99.0.0",
        "current": "6.5.0",
        "whats_new": ("### 99.0.0 (2027-03-01)\n- **Features**\n  - ad the newest thing\n\n"
                      "### 7.0.0 (2027-01-10)\n- ad the new front end for everyone"),
    }
    assert github.fetches == ["pyproject.toml", "CHANGELOG.md"]


@pytest.mark.postgres
def test_the_owner_hears_of_nothing_while_main_is_not_newer(monkeypatch, app_db, github):
    github.latest = None
    client = _client(monkeypatch)

    response = client.get("/api/update")

    assert response.status_code == 200
    assert response.json() == {"available": False}
    assert github.fetches == ["pyproject.toml"]  # no changelog to read


@pytest.mark.postgres
def test_the_badge_still_shows_when_mains_changelog_cannot_be_read(monkeypatch, app_db, github):
    github.changelog = None
    client = _client(monkeypatch)

    response = client.get("/api/update")

    assert response.json() == {"available": True, "latest": "99.0.0", "current": "6.5.0",
                               "whats_new": ""}


@pytest.mark.postgres
def test_the_check_runs_once_a_day_not_once_a_request(monkeypatch, app_db, github):
    client = _client(monkeypatch)

    assert client.get("/api/update").json()["latest"] == "99.0.0"
    assert client.get("/api/update").json()["latest"] == "99.0.0"

    assert github.fetches.count("pyproject.toml") == 1


@pytest.mark.postgres
def test_the_owner_hears_the_check_failed_when_github_is_unreachable(monkeypatch, app_db,
                                                                      github):
    github.reachable = False
    client = _client(monkeypatch)

    response = client.get("/api/update")

    assert response.status_code == 200
    assert response.json() == {"available": False, "checked": False}
    assert github.fetches == ["pyproject.toml"]  # no changelog to read


@pytest.mark.postgres
def test_an_unreadable_answer_from_github_is_a_failed_check(monkeypatch, app_db, github):
    def unreadable():
        github.fetches.append("pyproject.toml")
        raise ValueError("main's pyproject.toml names no version: ''")

    monkeypatch.setattr(update_checker, "_fetch_latest_blocking", unreadable)
    client = _client(monkeypatch)

    assert client.get("/api/update").json() == {"available": False, "checked": False}


@pytest.mark.postgres
def test_a_failed_check_is_not_kept_as_up_to_date_for_a_day(monkeypatch, app_db, github):
    github.reachable = False
    client = _client(monkeypatch)
    assert client.get("/api/update").json() == {"available": False, "checked": False}
    github.reachable = True  # GitHub is back

    # Not a day's "up to date": the failure holds a short while, then the
    # next request asks GitHub again.
    assert client.get("/api/update").json() == {"available": False, "checked": False}
    assert "update_last_check" not in github.storage
    monkeypatch.setattr(update_checker, "_failed_at",
                        time.monotonic() - update_checker._RETRY_SECONDS - 1)
    response = client.get("/api/update")

    assert response.json()["available"] is True
    assert "checked" not in response.json()  # existing fields only, as before
    assert github.fetches.count("pyproject.toml") == 2


@pytest.mark.postgres
def test_another_user_never_hears_of_a_failed_check(monkeypatch, app_db, github):
    github.reachable = False
    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())
    client = _client(monkeypatch)

    response = client.get("/api/update", headers={ACCESS_HEADER: token(sub=ADA)})

    assert response.json() == {"available": False}
    assert github.fetches == []


@pytest.mark.postgres
def test_another_user_gets_available_false_and_no_check(monkeypatch, app_db, github):
    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())
    client = _client(monkeypatch)

    response = client.get("/api/update", headers={ACCESS_HEADER: token(sub=ADA)})

    assert response.status_code == 200
    assert response.json() == {"available": False}
    assert github.fetches == []  # the update check never runs for them


def test_update_needs_a_sign_in(monkeypatch):
    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())
    client = _client(monkeypatch)

    response = client.get("/api/update")

    assert response.status_code == 401
    assert response.json() == {"detail": "Not signed in"}


# ── The new shell's navigation (frontend/src/shell/nav.ts) ──────────────────


def _config_ui() -> dict:
    return yaml.safe_load((ROOT / "config" / "config_ui.yml").read_text(encoding="utf-8"))


def _nav_ts() -> str:
    return (ROOT / "frontend" / "src" / "shell" / "nav.ts").read_text(encoding="utf-8")


# The entries only NiceGUI's nav has: the new app covers Data Input on the Time
# Tracker (decision 44 of build 3), and Log and Documentation inside Settings
# (decision 53, spec next-ui-build-5 D10).
NICEGUI_ONLY = ("data_input", "log", "info")


def test_the_new_shells_nav_has_config_uis_entries_but_data_input_log_and_documentation():
    """Decision 7 (both apps show the same navigation), as decision 44 of
    build 3 and decision 53 amend it: config_ui.yml's entries but Data Input,
    Log and Documentation, which NiceGUI keeps (until 7.0.0). The rail no
    longer mirrors NiceGUI's nav one for one."""
    navigation = {key: row for key, row in _config_ui()["navigation"].items()
                  if row.get("enabled", True)}
    for key in NICEGUI_ONLY:
        assert key in navigation  # NiceGUI keeps its own

    entries = re.findall(r'key: "(\w+)",\s*label: "([^"]+)"', _nav_ts())

    assert entries == [(key, row["label"]) for key, row in navigation.items()
                       if key not in NICEGUI_ONLY]
    # The pages that have moved are the new app's routes, at their NiceGUI
    # path under /next (spec next-ui-build-4 D10; build 5 D10; build 7 D9);
    # every other page is NiceGUI's, at its path.
    moved = ("home", "board", "reports", "settings")
    routes = re.findall(r'route\("([^"]+)"\)', _nav_ts())
    assert routes == ["/time", "/board", "/reports", "/settings"] == [
        navigation[key]["path"] for key in moved]
    pages = re.findall(r'page\("([^"]+)"\)', _nav_ts())
    assert pages == [row["path"] for key, row in navigation.items()
                     if key not in (*NICEGUI_ONLY, *moved)]
