"""What the page smoke tests share (tests/test_smoke_pages.py and
tests/test_smoke_pages_pg.py, both on Postgres): the pages, the seed data —
written through the public data-layer API — the fixtures that put the app on a
seeded throwaway database (as its app and read-only roles), a tracker engine
over cached work items, and the wait for a page to finish building.

A module uses the fixtures by importing them:
``from _smoke import app_url, isolated_app, readonly_url``.
"""

import asyncio
import logging
from datetime import datetime, timedelta
from pathlib import Path

import pandas as pd
import pytest
from nicegui import background_tasks
from nicegui.storage import Storage
from psycopg.conninfo import make_conninfo

from src import globals as wt_globals
from src.core import app as core_app
from src.pg_connection import PgConfig, Pools
from src.pg_database import PgDatabase
from src.services import update_checker

REAL_STORAGE = (Path(__file__).resolve().parents[1] / ".nicegui").resolve()

PAGES = {  # path -> text proving the page rendered seeded data (None: build check only)
    "/time": "Acme",
    "/query_editor": "hours by customer",
    "/reports": None,
    "/board": None,
    "/notepad": None,
    "/log": None,
    "/info": None,
    "/settings": None,
}


def seed(db) -> None:
    """Customers (one with a raise, one disabled), projects (one disabled),
    completed entries across two months, a running timer, a bonus, a saved
    query and cached work items."""
    db.insert_bonus("2026-01-01", 10)
    db.insert_customer("Acme", "2026-01-01", 1000, tracker_project="PLAT",
                       expected_work_pct=50, color="#e11d48")
    db.insert_customer("Beta", "2026-01-01", 850, expected_work_pct=30, color="#0ea5e9")
    db.insert_customer("Gamma", "2026-01-01", 700)
    for customer, project in [("Acme", "Build"), ("Acme", "Support"), ("Beta", "Ops"),
                              ("Beta", "Old"), ("Gamma", "Misc")]:
        db.insert_project(customer, project)

    def ids(customer, project):
        df = db.get_data_input_list()
        row = df[(df.customer_name == customer) & (df.project_name == project)
                 & (df.c_current == 1)].iloc[0]
        return int(row.customer_id), int(row.project_id)

    now = datetime.now()
    for days, customer, project, hours, git_id in [
        (40, "Acme", "Build", 3, 101), (33, "Acme", "Support", 1.5, None),
        (25, "Beta", "Ops", 4, 202), (12, "Acme", "Build", 2.5, 101),
        (5, "Beta", "Ops", 2, None), (2, "Gamma", "Misc", 1, None),
    ]:
        start = (now - timedelta(days=days)).replace(hour=9, minute=0, second=0, microsecond=0)
        db.insert_manual_time_row(*ids(customer, project), f"{start:%Y-%m-%d %H:%M}",
                                  f"{start + timedelta(hours=hours):%Y-%m-%d %H:%M}", git_id=git_id)
    db.insert_customer("Acme", f"{now - timedelta(days=10):%Y-%m-%d}", 1150)  # a raise
    db.insert_timer_start_row(*ids("Beta", "Ops"), f"{now - timedelta(hours=1):%Y-%m-%d %H:%M}")
    db.disable_project("Beta", "Old")
    db.disable_customer("Gamma")
    db.insert_saved_query("hours by customer",
                          "select customer_name, sum(total_time) as h from time group by customer_name")
    db.update_devops_data(pd.DataFrame([
        {"customer_name": "Acme", "type": "User Story", "id": 101, "title": "Login flow",
         "state": "Active", "changed_date": "2026-09-01T10:00:00"},
        {"customer_name": "Acme", "type": "Task", "id": 102, "title": "Session timeout",
         "state": "New", "parent_id": 101, "changed_date": "2026-09-20T10:00:00"},
    ]), mode="append")


@pytest.fixture(scope="module")
def app_url(pg_schema_db_module, pg_logins, tmp_path_factory):
    """The app role's URL for a database seeded once per module; the app's
    shared connection pool is closed when the module is done."""
    url = make_conninfo(pg_schema_db_module, user="worktimer_app",
                        password=pg_logins["worktimer_app"])
    quiet = logging.getLogger("smoke.seed")
    quiet.handlers = [logging.NullHandler()]
    quiet.propagate = False
    pools = Pools(PgConfig(url), max_size=1)
    seed(PgDatabase(pools, quiet, secrets_dir=str(tmp_path_factory.mktemp("seed"))))
    pools.close()
    yield url
    for key in [k for k in wt_globals._shared_databases if isinstance(k, tuple) and k[0] == url]:
        wt_globals._shared_databases.pop(key)
    if url in wt_globals._shared_pools:
        wt_globals._shared_pools.pop(url).close()


@pytest.fixture(scope="module")
def readonly_url(pg_schema_db_module, pg_logins):
    """The read-only role's URL for the same seeded database."""
    return make_conninfo(pg_schema_db_module, user="worktimer_readonly",
                         password=pg_logins["worktimer_readonly"])


@pytest.fixture(autouse=True)
def isolated_app(app_url, readonly_url, tmp_path_factory, monkeypatch):
    """The app on the seeded database, offline, never touching real data.
    Autouse, so it runs before NiceGUI's own fixtures reset — and clear —
    storage."""
    assert Storage.path.resolve() != REAL_STORAGE, (
        "NiceGUI storage points at the real .nicegui/ — its test fixtures would "
        "delete it. The root conftest.py must set NICEGUI_STORAGE_PATH first.")
    monkeypatch.setenv("DATABASE_URL", app_url)
    # Read-only transactions (the query editor runs its query as the page
    # opens, in a task nobody awaits) on the same database, as in production;
    # without it the run logged an ERROR whenever it finished before the test.
    monkeypatch.setenv("DATABASE_URL_READONLY", readonly_url)
    # data/ for the PAT key and backups: a throwaway folder, not the real one.
    monkeypatch.setenv("DB_NAME", str(tmp_path_factory.mktemp("data") / "worktimer.db"))
    monkeypatch.setattr(core_app, "_config_loaders", {})  # re-read DB_NAME
    monkeypatch.setattr(update_checker, "_fetch_latest_blocking", update_checker._current_version)

    async def offline(self):
        return False  # skips tracker initialisation, which would need network

    monkeypatch.setattr(core_app.AppCore, "_check_internet", offline)
    yield
    # The page ran on Postgres: the app opened the data layer for DATABASE_URL.
    assert isinstance(wt_globals._shared_databases.get((app_url, 1)), PgDatabase)


def projects_engine(core, projects: dict, items: list):
    """A TrackerEngine over cached `items` (customer, id, project, title) —
    connections covering `projects` {customer: [main, …]}, none connected
    for real."""
    from collections import defaultdict

    from src.globals import TrackerEngine
    from src.tracker_manager import TrackerManager
    from src.trackers.registry import create_provider_for_row

    log = logging.getLogger("smoke.projects")
    clients = {}
    for customer, names in projects.items():
        client = create_provider_for_row({
            "customer_name": customer, "pat_token": "pat", "org_url": "acme",
            "tracker_project": names[0], "integration_type": "devops"}, log)
        client.projects, client.project_name = list(names), names[0]
        clients[customer] = client
    manager = TrackerManager.__new__(TrackerManager)
    manager.clients, manager.log = clients, log
    engine = TrackerEngine(core.query_engine, log)
    engine.manager, engine.preload_started = manager, True
    engine.columns_cache = defaultdict(dict)
    engine.df = pd.DataFrame([{
        "customer_name": c, "type": "User Story", "id": i, "title": t, "state": "New",
        "parent_id": None, "board_column": "New", "board_column_done": 0, "assigned_to": "",
        "changed_date": "2026-09-01T10:00:00", "priority": 2, "description": "", "project": p,
        "display_name": f"User Story: {i} - {t}"} for c, i, p, t in items])
    return engine


async def page_built():
    """Every page is `async def`, so ui.sub_pages builds it in a background
    task that can outlive user.open(). Wait for it to finish, then yield once
    so NiceGUI's done-callback logs any exception — which the user fixture
    turns into a failure."""
    for _ in range(100):
        pending = [t for t in background_tasks.running_tasks
                   if t.get_name().startswith("building sub_page") and not t.done()]
        if not pending:
            break
        await asyncio.wait(pending, timeout=0.1)
    else:
        raise AssertionError("sub page still building after 10 s")
    await asyncio.sleep(0)
