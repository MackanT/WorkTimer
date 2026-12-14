"""A time zone per user (6.4.0, spec D21, D23): users.timezone read and written
for the signed-in user only, an unknown zone refused, AppCore.timezone loaded
at engine start and changed from Settings, and the shell's notice when the
browser is in another zone — offered when they differ, not when they are the
same, and not again once the user chose "Keep" in that browser zone.

The page tests run the app on a seeded throwaway database as user 1, like the
smoke tests (tests/_smoke.py); the browser's zone is the simulated user's
answer to the shell's JavaScript.
"""

import asyncio
import logging
import re

import pytest

psycopg = pytest.importorskip("psycopg")
from nicegui import background_tasks, ui  # noqa: E402
from nicegui.storage import Storage  # noqa: E402
from nicegui.testing import User  # noqa: E402

from _smoke import REAL_STORAGE, app_url, page_built  # noqa: E402, F401
from src import clock  # noqa: E402
from src.core import app as core_app  # noqa: E402
from src.pages import root  # noqa: E402
from src.pages.root import offer_browser_zone  # noqa: E402
from src.pg_connection import PgConfig, Pools  # noqa: E402
from src.pg_database import PgDatabase  # noqa: E402
from src.services import update_checker  # noqa: E402



def on_postgres(test):
    """A data-layer test: `db` is the Postgres port, as user 1."""
    return pytest.mark.postgres(pytest.mark.backends("postgres")(test))


def on_a_page(test):
    """A page test: the app on a simulated browser (NiceGUI's user fixture)."""
    for mark in (pytest.mark.module_under_test(root), pytest.mark.asyncio(loop_scope="module"),
                 pytest.mark.postgres):
        test = mark(test)
    return test


OFFERED = ["America/New_York", "Europe/Stockholm", "Pacific/Auckland", "UTC"]


def _pid(db):
    df = db.get_data_input_list()
    return int(df.iloc[0].customer_id), int(df.iloc[0].project_id)


# ── the data layer ──────────────────────────────────────────────────────────


@on_postgres
def test_a_user_starts_in_stockholm_and_can_move(db):
    assert db.get_user_timezone() == clock.DEFAULT_ZONE == "Europe/Stockholm"

    assert db.set_user_timezone("Pacific/Auckland") == "Pacific/Auckland"
    assert db.get_user_timezone() == "Pacific/Auckland"


@on_postgres
def test_the_zone_is_the_signed_in_users_own(db, pg_schema_db, tmp_path):
    """Row-level security: each instance reads and writes only its user's row."""
    with psycopg.connect(pg_schema_db) as admin:
        user2 = admin.execute("insert into users (bk_user) values ('second') "
                              "returning key_user").fetchone()[0]
    other = PgDatabase(db.pools, db.log_engine, user_key=user2, secrets_dir=str(tmp_path))

    db.set_user_timezone("America/New_York")
    other.set_user_timezone("Pacific/Auckland")

    assert db.get_user_timezone() == "America/New_York"
    assert other.get_user_timezone() == "Pacific/Auckland"
    with psycopg.connect(pg_schema_db) as admin:
        zones = admin.execute("select key_user, timezone from users order by key_user").fetchall()
    assert zones == [(1, "America/New_York"), (user2, "Pacific/Auckland")]


@on_postgres
@pytest.mark.parametrize("name", ["Mars/Olympus", "US/Eastern", "", None,
                                  "Europe/Stockholm'; drop table users; --"])
def test_an_unknown_zone_is_refused_before_the_database(db, monkeypatch, name):
    def no_database():
        raise AssertionError("the database was reached")

    monkeypatch.setattr(db, "_tx", no_database)
    with pytest.raises(ValueError, match="not a time zone"):
        db.set_user_timezone(name)


@on_postgres
def test_only_zones_postgres_knows_are_offered(db):
    """Python may still list old aliases (Asia/Calcutta) that a newer Debian's
    Postgres no longer has: they are not offered, and refused if sent."""
    offered = db.get_timezone_names()
    assert set(offered) <= set(clock.zone_names())
    assert {"Europe/Stockholm", "America/New_York", "Pacific/Auckland", "UTC"} <= set(offered)
    for name in [n for n in clock.zone_names() if n not in offered][:5]:
        with pytest.raises(ValueError, match="does not know"):
            db.set_user_timezone(name)
    assert db.get_user_timezone() == "Europe/Stockholm"


@on_postgres
def test_changing_the_zone_keeps_existing_entries_dates(db):
    db.insert_customer("Acme", "2026-01-01", 1000)
    db.insert_project("Acme", "Build")
    db.insert_manual_time_row(*_pid(db), "2026-07-01 00:30", "2026-07-01 01:30")

    db.set_user_timezone("America/New_York")  # 00:30 Stockholm is 18:30 the day before there

    assert db.fetch_query("select fk_date from time_entries")["fk_date"].tolist() == [20260701]


# ── the notice's decision ───────────────────────────────────────────────────


def test_the_notice_is_offered_when_the_browser_is_elsewhere():
    assert offer_browser_zone("Europe/Stockholm", "America/New_York", None, OFFERED)
    assert offer_browser_zone("Europe/Stockholm", "America/New_York", ["Pacific/Auckland"], OFFERED)


def test_no_notice_when_the_zones_are_the_same():
    assert not offer_browser_zone("Europe/Stockholm", "Europe/Stockholm", None, OFFERED)


def test_no_notice_once_kept_for_that_browser_zone():
    assert not offer_browser_zone("Europe/Stockholm", "America/New_York",
                                  ["America/New_York"], OFFERED)


@pytest.mark.parametrize("browser", [None, "", 42, "Asia/Calcutta"])
def test_no_notice_for_a_zone_the_user_could_not_pick(browser):
    assert not offer_browser_zone("Europe/Stockholm", browser, None, OFFERED)


# ── the app: AppCore.timezone, Settings and the shell's notice ──────────────


@pytest.fixture
def app_on_pg(app_url, tmp_path_factory, monkeypatch):
    """The app on the seeded database, offline, as user 1 — whose zone is
    back in Stockholm afterwards. Listed before `user`, so it runs before
    NiceGUI's fixtures reset (and clear) storage."""
    assert Storage.path.resolve() != REAL_STORAGE
    monkeypatch.setenv("DATABASE_URL", app_url)
    monkeypatch.setenv("DB_NAME", str(tmp_path_factory.mktemp("data") / "worktimer.db"))
    monkeypatch.setattr(core_app, "_config_loaders", {})
    monkeypatch.setattr(update_checker, "_fetch_latest_blocking", update_checker._current_version)

    async def offline(self):
        return False

    monkeypatch.setattr(core_app.AppCore, "_check_internet", offline)
    pools = Pools(PgConfig(app_url), max_size=1)
    db = PgDatabase(pools, logging.getLogger("tz.test"),
                    secrets_dir=str(tmp_path_factory.mktemp("tz")))
    yield db
    db.set_user_timezone(clock.DEFAULT_ZONE)
    pools.close()


def _browser_in(user: User, zone) -> None:
    user.javascript_rules[re.compile(r".*resolvedOptions\(\)\.timeZone")] = lambda _: zone


async def _open(user: User, path: str):
    """Open `path` and wait for the page and the shell's zone check."""
    await user.open(path)
    await page_built()
    for _ in range(100):
        pending = [t for t in background_tasks.running_tasks
                   if t.get_name().endswith("_check_browser_zone") and not t.done()]
        if not pending:
            break
        await asyncio.wait(pending, timeout=0.1)
    await asyncio.sleep(0)
    return core_app._app_cores[user.client.id]


@on_a_page
async def test_the_users_zone_is_loaded_at_engine_start(app_on_pg, user: User):
    app_on_pg.set_user_timezone("Pacific/Auckland")
    _browser_in(user, "Pacific/Auckland")

    core = await _open(user, "/time")

    assert core.timezone.key == "Pacific/Auckland"
    await user.should_not_see("Your browser is in")


@on_a_page
async def test_settings_changes_the_zone_at_once(app_on_pg, user: User):
    _browser_in(user, "Europe/Stockholm")
    core = await _open(user, "/settings?tab=data")
    await user.should_see("Changing it doesn't move existing entries")
    select = next(e for e in user.client.elements.values()
                  if isinstance(e, ui.select) and e.props.get("label") == "Time zone")
    assert select.value == "Europe/Stockholm" and "Pacific/Auckland" in select.options

    with user.client:
        select.value = "Pacific/Auckland"
    await user.should_see("Time zone set to Pacific/Auckland", retries=50)

    assert core.timezone.key == "Pacific/Auckland"
    assert app_on_pg.get_user_timezone() == "Pacific/Auckland"


@on_a_page
async def test_the_notice_switches_to_the_browsers_zone(app_on_pg, user: User):
    _browser_in(user, "America/New_York")
    core = await _open(user, "/time")
    await user.should_see("Your browser is in America/New_York, but your dates follow "
                          "Europe/Stockholm.")

    user.find("Use America/New_York").click()
    await user.should_see("Time zone set to America/New_York", retries=50)

    assert core.timezone.key == "America/New_York"
    assert app_on_pg.get_user_timezone() == "America/New_York"


@on_a_page
async def test_keep_is_remembered_for_that_browser_zone(app_on_pg, user: User):
    _browser_in(user, "America/New_York")
    await _open(user, "/time")
    [keep] = user.find("Keep Europe/Stockholm").elements
    notice = next(a for a in keep.ancestors() if isinstance(a, ui.dialog))
    assert notice.value
    user.find("Keep Europe/Stockholm").click()
    assert not notice.value

    core = await _open(user, "/time")  # the same browser, a new tab
    await user.should_not_see("Your browser is in")
    assert core.timezone.key == "Europe/Stockholm"

    _browser_in(user, "Pacific/Auckland")  # somewhere else: asked again
    await _open(user, "/time")
    await user.should_see("Your browser is in Pacific/Auckland")
