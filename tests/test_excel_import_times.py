"""Settings → Data → "Import time from Excel": its earlier imports show when
they were made on the user's clock (core.timezone), not the server's (spec
next-ui-build-5, D15 fault 5).

The server runs in New York (TZ, set with time.tzset) and the user lives
elsewhere, so a time on the server's clock would show. The page test runs the
app on a seeded throwaway database as user 1, like the smoke tests
(tests/_smoke.py).
"""

import logging
import os
import time
from datetime import date, datetime, timezone
from decimal import Decimal
from zoneinfo import ZoneInfo

import pandas as pd
import pytest

psycopg = pytest.importorskip("psycopg")
from nicegui.storage import Storage  # noqa: E402
from nicegui.testing import User  # noqa: E402

from _smoke import REAL_STORAGE, app_url, page_built  # noqa: E402, F401
from src import clock, paste_import  # noqa: E402
from src.core import app as core_app  # noqa: E402
from src.pages import excel_import, root  # noqa: E402
from src.pg_connection import PgConfig, Pools  # noqa: E402
from src.pg_database import PgDatabase  # noqa: E402
from src.services import update_checker  # noqa: E402

pytestmark = pytest.mark.skipif(not hasattr(time, "tzset"),
                                reason="sets the server's zone with time.tzset (Unix only)")

# An import made at 20:15 UTC on 23 December: 15:15 that day in New York (the
# server), 09:15 the next morning in Auckland and 05:15 in Tokyo (the users).
IMPORTED_AT = datetime(2026, 12, 23, 20, 15, tzinfo=timezone.utc)


@pytest.fixture
def server_in_new_york():
    """The server's own clock (what a bare .astimezone() reads) in New York,
    and back afterwards."""
    before = os.environ.get("TZ")
    os.environ["TZ"] = "America/New_York"
    time.tzset()
    try:
        assert IMPORTED_AT.astimezone().strftime("%Y-%m-%d %H:%M") == "2026-12-23 15:15"
        yield
    finally:
        if before is None:
            os.environ.pop("TZ", None)
        else:
            os.environ["TZ"] = before
        time.tzset()


def test_an_earlier_import_shows_the_users_time_not_the_servers(server_in_new_york):
    [row] = pd.DataFrame([(IMPORTED_AT,)], columns=["imported_at"]).itertuples()  # get_imports'

    assert excel_import.imported_when(row.imported_at, ZoneInfo("Asia/Tokyo")) == "2026-12-24 05:15"


# ── the card in Settings → Data ─────────────────────────────────────────────


@pytest.fixture
def app_on_pg(app_url, tmp_path_factory, monkeypatch):
    """The app on the seeded database, offline, as user 1, with one earlier
    import made at IMPORTED_AT; afterwards the import is undone and the user's
    zone is back in Stockholm. Listed before `user`, so it runs before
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
    db = PgDatabase(pools, logging.getLogger("excel_import.test"),
                    secrets_dir=str(tmp_path_factory.mktemp("excel_import")))
    db.import_pasted_entries([paste_import.Entry(
        row=2, day=date(2026, 12, 1), customer="Acme", project="Build", hours=Decimal("2"),
        start=None, end=None, comment="")])
    db.execute_query("update time_entries set created_at = %s where import_batch is not null",
                     (IMPORTED_AT,))
    yield db
    for batch in db.get_imports().import_batch:
        db.undo_import(batch)
    db.set_user_timezone(clock.DEFAULT_ZONE)
    pools.close()


@pytest.mark.module_under_test(root)
@pytest.mark.asyncio(loop_scope="module")
@pytest.mark.postgres
async def test_the_card_lists_an_import_on_the_users_clock(app_on_pg, server_in_new_york,
                                                           user: User):
    app_on_pg.set_user_timezone("Pacific/Auckland")

    await user.open("/settings?tab=data")
    await page_built()

    await user.should_see("2026-12-24 09:15 · 1 entry", retries=50)
    await user.should_not_see("2026-12-23 15:15")
