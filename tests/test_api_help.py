"""The help API (spec next-ui-build-5 D9, ticket 04): GET /api/help/docs lists
config_ui.yml's info_page as [{key, label}], GET /api/help/docs/{key} answers
one with its Markdown from docs/ as written (404 for an unknown key), and GET
/api/help/about answers the version and the prefilled GitHub links of Report a
bug and Request a feature. Every user gets them, and every route needs a
sign-in.

The app is put together as main.py does it (main.install_routes) on a plain
FastAPI app; its users live on throwaway databases of the dev Postgres, a
hosted one carrying a simulated Access token (tests/_access.py).
"""

from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest
import yaml
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, CONFIG, token, verifier
from src import api, auth
from src import globals as wt_globals
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.services import update_checker

ROOT = Path(__file__).resolve().parents[1]

THE_FIVE = [
    {"key": "info", "label": "Guide"},
    {"key": "excel_import", "label": "Excel import"},
    {"key": "shortcuts", "label": "Shortcuts"},
    {"key": "changelog", "label": "Changelog"},
    {"key": "tracker_contacts", "label": "Tracker Contacts"},
]
FILES = {"info": "guide.md", "excel_import": "excel_import.md", "shortcuts": "shortcuts.md",
         "changelog": "CHANGELOG.md", "tracker_contacts": "DEVOPS_CONTACTS.md"}


class _App(FastAPI):
    """The app as NiceGUI gives it: FastAPI plus on_startup (the heartbeat's)."""

    def on_startup(self, handler):
        self.startup = handler


@pytest.fixture
def client(monkeypatch) -> TestClient:
    """The app as main.py sets it up, with the switch on and no tracker engine."""
    monkeypatch.setenv(api.SWITCH, "1")
    monkeypatch.setattr(core_app, "_tracker_engines", {})
    app = _App()
    main.install_routes(app)
    return TestClient(app)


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
def hosted(monkeypatch):
    """Sign-in through Cloudflare Access, its keys local."""
    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())


# ── The docs ────────────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_the_docs_are_config_uis_five_in_its_order(client, app_db):
    response = client.get("/api/help/docs")

    assert response.status_code == 200
    assert response.json() == THE_FIVE
    info_page = yaml.safe_load((ROOT / "config" / "config_ui.yml").read_text(
        encoding="utf-8"))["info_page"]
    assert [doc["key"] for doc in THE_FIVE] == list(info_page)
    assert {key: section["meta"]["file"] for key, section in info_page.items()} == FILES


@pytest.mark.postgres
@pytest.mark.parametrize("doc", THE_FIVE, ids=[doc["key"] for doc in THE_FIVE])
def test_each_doc_is_its_file_from_docs_as_written(client, app_db, doc):
    response = client.get(f"/api/help/docs/{doc['key']}")

    assert response.status_code == 200
    written = (ROOT / "docs" / FILES[doc["key"]]).read_text(encoding="utf-8")
    assert response.json() == {**doc, "markdown": written}
    assert written.strip()


@pytest.mark.postgres
@pytest.mark.parametrize("key", ["nowhere", "guide", "Info", "info.md", "log"])
def test_an_unknown_doc_is_a_json_404(client, app_db, key):
    response = client.get(f"/api/help/docs/{key}")

    assert response.status_code == 404
    assert response.json() == {"detail": "No such document"}


@pytest.mark.postgres
def test_a_doc_whose_file_is_outside_docs_is_a_404(client, app_db, monkeypatch):
    """config_ui.yml names the files; one leading out of docs/ is never read."""
    loader = core_app.get_config_loader(1)
    page = loader.get_raw_dict("ui")["info_page"]
    monkeypatch.setitem(page, "secret", {"meta": {"friendly_name": "Secret",
                                                  "file": "../pyproject.toml"}})

    assert {"key": "secret", "label": "Secret"} in client.get("/api/help/docs").json()
    response = client.get("/api/help/docs/secret")
    assert (response.status_code, response.json()) == (404, {"detail": "No such document"})


# ── About ───────────────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_about_is_the_version_and_the_github_links(client, app_db, monkeypatch):
    monkeypatch.setattr(update_checker, "_current_version", lambda: "6.9.0")

    response = client.get("/api/help/about")

    assert response.status_code == 200
    about = response.json()
    assert set(about) == {"version", "bug_url", "feature_url"}
    assert about["version"] == "6.9.0"
    assert about["bug_url"] == update_checker.github_issue_url("bug")
    assert about["feature_url"] == update_checker.github_issue_url("feature")
    bug, feature = (parse_qs(urlparse(about[k]).query) for k in ("bug_url", "feature_url"))
    assert (bug["labels"], feature["labels"]) == (["bug"], ["enhancement"])
    assert "WorkTimer v6.9.0" in bug["body"][0] and "WorkTimer v6.9.0" in feature["body"][0]
    assert all(urlparse(about[k]).netloc == "github.com" for k in ("bug_url", "feature_url"))


@pytest.mark.postgres
def test_about_is_the_running_version_for_everyone(client, app_db, hosted):
    response = client.get("/api/help/about", headers={ACCESS_HEADER: token(sub=ADA)})

    assert response.status_code == 200
    assert response.json()["version"] == update_checker._current_version() != "unknown"
    assert client.get("/api/help/docs", headers={ACCESS_HEADER: token(sub=ADA)}).json() == (
        THE_FIVE)


# ── Sign-in and the switch ──────────────────────────────────────────────────


def test_every_help_route_needs_a_sign_in(client, hosted):
    for path in ("/api/help/docs", "/api/help/docs/info", "/api/help/docs/nowhere",
                 "/api/help/about"):
        response = client.get(path)
        assert (response.status_code, response.json()) == (401, {"detail": "Not signed in"})


def test_with_the_switch_off_there_are_no_help_routes(monkeypatch):
    monkeypatch.delenv(api.SWITCH, raising=False)
    app = _App()
    main.install_routes(app)
    off = TestClient(app)

    for path in ("/api/help/docs", "/api/help/docs/info", "/api/help/about"):
        assert off.get(path).status_code == 404
