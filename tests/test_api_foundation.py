"""The new front end's foundation (spec next-ui-build-1, ticket 01): the
WORKTIMER_NEXT_UI switch, /api's sign-in and cross-site guard, GET /api/me,
and /next serving the built front end.

The app is put together as main.py does it (main.install_routes) on a plain
FastAPI app. /api/me's users live on throwaway databases of the dev Postgres;
hosted ones carry simulated Access tokens (tests/_access.py).
"""

import re
from pathlib import Path

import pytest
import yaml
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, CONFIG, OTHER_KEY, token, verifier
from src import api, auth
from src import globals as wt_globals
from src.api import next_static
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.services import update_checker

ROOT = Path(__file__).resolve().parents[1]
INDEX = "<!doctype html><title>WorkTimer</title><script src=/next/assets/index-a1b2.js></script>"
SCRIPT = "console.log('the front end');"


class _App(FastAPI):
    """The app as NiceGUI gives it: FastAPI plus on_startup (the heartbeat's)."""

    def on_startup(self, handler):
        self.startup = handler


def _client(monkeypatch, switch: str | None) -> TestClient:
    """The app as main.py sets it up, with WORKTIMER_NEXT_UI = `switch`."""
    if switch is None:
        monkeypatch.delenv(api.SWITCH, raising=False)
    else:
        monkeypatch.setenv(api.SWITCH, switch)
    app = _App()
    main.install_routes(app)
    return TestClient(app)


@pytest.fixture
def built(tmp_path, monkeypatch) -> Path:
    """A front-end build (`npm run build`'s frontend/dist), in tmp_path."""
    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text(INDEX, encoding="utf-8")
    (dist / "assets" / "index-a1b2.js").write_text(SCRIPT, encoding="utf-8")
    (tmp_path / "secret.txt").write_text("outside the build", encoding="utf-8")
    monkeypatch.setattr(next_static, "DIST", dist)
    return dist


@pytest.fixture
def not_built(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(next_static, "DIST", tmp_path / "dist")


@pytest.fixture
def hosted(monkeypatch):
    """Sign-in through Cloudflare Access, its keys local."""
    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())


# ── The switch ──────────────────────────────────────────────────────────────


@pytest.mark.parametrize("value", [None, "", "0", "true", "yes", "on", "11"])
def test_the_switch_is_off_unless_it_is_1(monkeypatch, value):
    if value is None:
        monkeypatch.delenv(api.SWITCH, raising=False)
    else:
        monkeypatch.setenv(api.SWITCH, value)

    assert api.enabled() is False


def test_the_switch_is_on_with_1(monkeypatch):
    monkeypatch.setenv(api.SWITCH, "1")

    assert api.enabled() is True


@pytest.mark.parametrize("value", [None, "", "0", "true"])
def test_with_the_switch_off_there_is_no_api_and_no_next(monkeypatch, built, value):
    client = _client(monkeypatch, value)

    assert client.get("/api/me").status_code == 404
    assert client.get("/next/time").status_code == 404
    assert client.get("/next/assets/index-a1b2.js").status_code == 404
    paths = {route.path for route in client.app.routes}
    assert not [p for p in paths if p.startswith(("/api", "/next"))]


def test_the_template_ships_the_switch_commented_out_and_compose_passes_it_empty_by_default():
    """Own installs copy the template (spec B19): the switch stays off there
    until a developer uncomments it."""
    template = (ROOT / ".env.template").read_text(encoding="utf-8").splitlines()
    compose = yaml.safe_load((ROOT / "docker-compose.yml").read_text(encoding="utf-8"))

    assert "# WORKTIMER_NEXT_UI=1" in template
    assert not [line for line in template
                if re.match(r"\s*WORKTIMER_NEXT_UI\s*=", line)]  # nothing turns it on
    above = template.index("# WORKTIMER_NEXT_UI=1")
    comment = " ".join(line.lstrip("# ") for line in template[above - 3:above])
    assert re.search(r"Developers uncomment the\s+line below", comment), comment
    assert re.search(r"on a server until\s+7\.0\.0", comment), comment
    assert ("WORKTIMER_NEXT_UI=${WORKTIMER_NEXT_UI:-}"
            in compose["services"]["worktimer-pg"]["environment"])


# ── Sign-in and the cross-site guard ────────────────────────────────────────


def test_a_hosted_request_without_a_sign_in_gets_401_in_json(monkeypatch, hosted):
    client = _client(monkeypatch, "1")

    for headers in ({}, {ACCESS_HEADER: token(sub=ADA, key=OTHER_KEY)}):  # none, forged
        response = client.get("/api/me", headers=headers)
        assert response.status_code == 401
        assert response.json() == {"detail": "Not signed in"}


@pytest.mark.parametrize("headers", [{"Sec-Fetch-Site": "cross-site"},
                                     {"Origin": "https://evil.example"}],
                         ids=["sec-fetch-site", "origin"])
def test_a_cross_site_write_to_the_api_is_refused(monkeypatch, headers):
    client = _client(monkeypatch, "1")

    refused = client.post("/api/me", headers=headers)
    assert refused.status_code == 403
    assert refused.json() == {"error": "cross-site request refused"}
    # The same write from the app's own page passes the guard (and finds no POST).
    assert client.post("/api/me", headers={"Sec-Fetch-Site": "same-origin"}).status_code == 405


# ── GET /api/me ─────────────────────────────────────────────────────────────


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


@pytest.mark.postgres
def test_single_user_me_is_user_1_the_owner(monkeypatch, app_db, tmp_path):
    (tmp_path / "settings").mkdir()
    (tmp_path / "settings" / "time_settings.yml").write_text("long_timer_hours: 4.5\n")
    client = _client(monkeypatch, "1")

    response = client.get("/api/me")

    assert response.status_code == 200
    assert response.json() == {"user_key": 1, "is_owner": True, "timezone": "Europe/Stockholm",
                               "long_timer_hours": 4.5,
                               "version": update_checker._current_version(),
                               "accent": "amber"}  # none picked (next-ui-build-5 D6)
    assert update_checker._current_version() == _pyproject_version()


@pytest.mark.postgres
def test_me_uses_the_users_shared_data_layer_and_zone(monkeypatch, app_db):
    client = _client(monkeypatch, "1")
    assert client.get("/api/me").status_code == 200
    shared = wt_globals._shared_databases[(_database_url(), 1)]

    # What a NiceGUI tab of user 1's opens finds the very same data layer.
    assert wt_globals.QueryEngine("unused", None, user_key=1).db is shared
    shared.set_user_timezone("America/New_York")

    assert client.get("/api/me").json()["timezone"] == "America/New_York"


@pytest.mark.postgres
def test_a_hosted_user_is_themselves_and_not_the_owner(monkeypatch, app_db, hosted):
    import psycopg

    client = _client(monkeypatch, "1")

    response = client.get("/api/me", headers={ACCESS_HEADER: token(sub=ADA)})

    assert response.status_code == 200
    with psycopg.connect(app_db) as admin:
        [(ada_key,)] = admin.execute(
            "select key_user from users where bk_user = %s", (ADA,)).fetchall()
    assert ada_key != 1  # a first sign-in made Ada a user of her own
    assert response.json()["user_key"] == ada_key
    assert response.json()["is_owner"] is False
    assert wt_globals._shared_databases[(_database_url(), ada_key)].user_key == ada_key


@pytest.mark.postgres
def test_an_api_validation_error_leaves_out_the_input(monkeypatch, app_db):
    """FastAPI echoes each bad value by default: under /api it does not, so a
    token in a body never comes back in a 422 (spec next-ui-build-3 C3)."""
    secret = "q7m2x9k4c1v8b5n3z6l0p4w7e2r9t5y8u1i3o6a0s4d7f2g5h8j1"
    client = _client(monkeypatch, "1")

    body = client.post("/api/trackers", json={"type": "devops", "token": secret})  # no name
    query = client.get("/api/time", params={"span": secret})
    path = client.get(f"/api/customers/{secret}")

    for response in (body, query, path):
        assert response.status_code == 422
        assert secret not in response.text
        errors = response.json()["detail"]
        assert errors and all({"loc", "msg", "type"} <= set(e) and "input" not in e
                              for e in errors), errors


def test_a_validation_error_outside_the_api_keeps_fastapis_answer(monkeypatch):
    client = _client(monkeypatch, "1")

    @client.app.get("/elsewhere")
    def elsewhere(n: int) -> dict:
        return {"n": n}

    response = client.get("/elsewhere", params={"n": "seven"})

    assert response.status_code == 422
    assert response.json()["detail"][0]["input"] == "seven"


def _database_url() -> str:
    from src.pg_connection import database_url

    return database_url()


def _pyproject_version() -> str:
    import tomllib

    return tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))[
        "project"]["version"]


# ── /next ───────────────────────────────────────────────────────────────────


def test_without_a_build_next_says_how_to_make_one(monkeypatch, not_built):
    client = _client(monkeypatch, "1")

    for path in ("/next", "/next/time", "/next/assets/index-a1b2.js"):
        response = client.get(path)
        assert response.status_code == 503
        assert response.text == "The front end is not built: cd frontend && npm run build"


def test_every_next_path_is_the_front_ends_index(monkeypatch, built):
    client = _client(monkeypatch, "1")

    for path in ("/next", "/next/", "/next/time", "/next/time/settings?span=Week"):
        response = client.get(path)
        assert response.status_code == 200
        assert response.text == INDEX
        assert response.headers["content-type"].startswith("text/html")


def test_the_built_assets_are_served_as_they_are(monkeypatch, built):
    client = _client(monkeypatch, "1")

    response = client.get("/next/assets/index-a1b2.js")
    assert response.status_code == 200
    assert response.text == SCRIPT
    assert "javascript" in response.headers["content-type"]
    assert client.get("/next/assets/missing.js").status_code == 404
    for escape in ("/next/assets/..%2F..%2Fsecret.txt", "/next/assets/..%2Findex.html"):
        assert client.get(escape).status_code == 404
