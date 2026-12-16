"""The "vX available" badge is user 1's alone (6.4.0, D3): hosted, that is the
owner, whose first sign-in took over user 1; a colleague never gets it, but
still gets the what's-new popup once a new version is deployed. The same goes
for Settings → Data → About (D41): the owner sees "vX available — update
with …", a colleague the version only, and the update check never runs for
them.

Hosted mode on Postgres, as in tests/test_sign_in_pages_pg.py: simulated users
carry Cloudflare Access tokens (tests/_access.py). The update check is faked,
so nothing reaches GitHub and the real checker's process-wide cache is never
filled.
"""

import dataclasses

import pytest

psycopg = pytest.importorskip("psycopg")
from nicegui.testing import User  # noqa: E402
from psycopg.conninfo import make_conninfo  # noqa: E402

from _access import ADA, BOB, CONFIG, token, verifier  # noqa: E402
from _smoke import page_built  # noqa: E402
from src import auth  # noqa: E402
from src import globals as wt_globals  # noqa: E402
from src.auth import ACCESS_HEADER  # noqa: E402
from src.core import app as core_app  # noqa: E402
from src.pages import notepad, root  # noqa: E402
from src.pg_connection import LOCAL_USER  # noqa: E402
from src.services import update_checker  # noqa: E402

pytestmark = [pytest.mark.module_under_test(root), pytest.mark.asyncio(loop_scope="module"),
              pytest.mark.postgres]

OWNER_EMAIL = "ada@example.com"
BADGE = "v99.0.0 available"
ABOUT_NOTICE = "v99.0.0 available — update with"


@pytest.fixture(scope="module")
def app_url(pg_schema_db_module, pg_logins):
    url = make_conninfo(pg_schema_db_module, user="worktimer_app",
                        password=pg_logins["worktimer_app"])
    yield url
    for key in [k for k in wt_globals._shared_databases if isinstance(k, tuple) and k[0] == url]:
        wt_globals._shared_databases.pop(key)
    if url in wt_globals._shared_pools:
        wt_globals._shared_pools.pop(url).close()


def _latest_on_github(monkeypatch, latest: str | None) -> list:
    """Fake the update check: `latest` is the version on GitHub's main
    (None: nothing newer than this install). Returns the list of the checks
    made, which each append to."""
    calls = []

    async def check_for_update(force: bool = False) -> dict:
        calls.append(force)
        current = update_checker._current_version()
        return {"available": latest is not None, "latest": latest or current,
                "current": current}

    monkeypatch.setattr(update_checker, "check_for_update", check_for_update)
    return calls


@pytest.fixture(autouse=True)
def hosted(app_url, tmp_path_factory, monkeypatch):
    monkeypatch.setenv("DATABASE_URL", app_url)
    monkeypatch.setenv("DB_NAME", str(tmp_path_factory.mktemp("data") / "worktimer.db"))
    monkeypatch.setattr(auth, "_config", dataclasses.replace(CONFIG, owner_email=OWNER_EMAIL))
    monkeypatch.setattr(auth, "_verifier", verifier())
    monkeypatch.setattr(notepad, "DATA_DIR", tmp_path_factory.mktemp("notes-data"))
    monkeypatch.setattr(core_app, "_config_loaders", {})
    _latest_on_github(monkeypatch, None)

    async def offline(self):
        return False  # skips tracker initialisation, which would need network

    monkeypatch.setattr(core_app.AppCore, "_check_internet", offline)


def _sign_in(user: User, sub: str, email: str) -> User:
    user.http_client.headers[ACCESS_HEADER] = token(sub=sub, email=email)
    return user


def _user_key(user: User) -> int:
    return core_app._app_cores[user.client.id].user_key


async def test_only_user_1_gets_the_update_badge(create_user, monkeypatch):
    _latest_on_github(monkeypatch, "99.0.0")
    colleague = _sign_in(create_user(), BOB, "bob@example.com")
    await colleague.open("/time")
    await page_built()
    owner = _sign_in(create_user(), ADA, OWNER_EMAIL)
    await owner.open("/time")
    await page_built()

    assert _user_key(owner) == LOCAL_USER
    assert _user_key(colleague) != LOCAL_USER
    await owner.should_see(BADGE)
    # The colleague's shell was built first: a check of theirs would have
    # reached their badge before the owner's did.
    await colleague.should_not_see(BADGE)


@pytest.mark.parametrize("sub, email", [(ADA, OWNER_EMAIL), (BOB, "bob@example.com")],
                         ids=["owner", "colleague"])
async def test_every_user_still_gets_the_whats_new_popup_after_a_deploy(
        create_user, monkeypatch, sub, email):
    browser = _sign_in(create_user(), sub, email)
    monkeypatch.setattr(update_checker, "_current_version", lambda: "6.0.0")
    await browser.open("/time")  # this browser has now seen 6.0.0
    await page_built()

    monkeypatch.setattr(update_checker, "_current_version", lambda: "99.0.0")  # deployed
    monkeypatch.setattr(update_checker, "extract_whats_new",
                        lambda changelog, since: f"Changes since {since}")
    await browser.open("/time")
    await page_built()

    await browser.should_see("WorkTimer updated to v99.0.0")
    await browser.should_see("Changes since 6.0.0")


async def test_about_shows_the_update_to_the_owner_only(create_user, monkeypatch):
    calls = _latest_on_github(monkeypatch, "99.0.0")
    current = update_checker._current_version()
    colleague = _sign_in(create_user(), BOB, "bob@example.com")
    await colleague.open("/settings?tab=data")
    await page_built()
    assert _user_key(colleague) != LOCAL_USER

    await colleague.should_see(f"WorkTimer v{current}")
    # No "vX available — update with …", and no "Update check unavailable".
    await colleague.should_not_see("available")
    await colleague.should_not_see("Up to date")
    assert calls == []  # neither the About card nor the shell checked for them

    owner = _sign_in(create_user(), ADA, OWNER_EMAIL)
    await owner.open("/settings?tab=data")
    await page_built()

    assert _user_key(owner) == LOCAL_USER
    await owner.should_see(f"WorkTimer v{current}")
    await owner.should_see(ABOUT_NOTICE)
    assert calls  # checked for the owner
