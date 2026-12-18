"""scripts/seed_demo.py (spec next-ui-build-1 B9): made-up data for local work
and the end-to-end tests, written through the data layer as user 1 into an
empty database, which it creates and migrates; and its refusal of any
database that has time entries, users who signed in or customers.

On throwaway databases of the dev Postgres, as the admin role the script
takes; what it wrote is read back as the app reads it (PgDatabase on
worktimer_app, user 1).
"""

import importlib.util
from datetime import date, timedelta
from zoneinfo import ZoneInfo
from pathlib import Path

import pytest

psycopg = pytest.importorskip("psycopg")
from psycopg.conninfo import make_conninfo  # noqa: E402

from src import clock  # noqa: E402
from src.pat_crypto import decrypt_pat  # noqa: E402

pytestmark = pytest.mark.postgres

_spec = importlib.util.spec_from_file_location(
    "seed_demo", Path(__file__).resolve().parents[1] / "scripts" / "seed_demo.py")
seed_demo = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(seed_demo)


def _layer(conninfo, pg_logins, data_dir, null_logger):
    """The app's data layer on the database, as worktimer_app for user 1,
    with the token key in data_dir."""
    from src.pg_connection import PgConfig, Pools
    from src.pg_database import PgDatabase

    url = make_conninfo(conninfo, user="worktimer_app", password=pg_logins["worktimer_app"])
    return PgDatabase(Pools(PgConfig(url), min_size=1, max_size=2), null_logger,
                      secrets_dir=str(data_dir))


def _count(conninfo, table: str) -> int:
    with psycopg.connect(conninfo) as conn:
        return conn.execute(f"select count(*) from {table}").fetchone()[0]


@pytest.fixture
def seeded(pg_db, pg_logins, tmp_path, null_logger):
    """An empty database (not even the schema) seeded; the app's data layer on it."""
    result = seed_demo.seed(pg_db, tmp_path / "data")
    layer = _layer(pg_db, pg_logins, tmp_path / "data", null_logger)
    yield result, layer
    layer.close()


def test_the_seed_fills_an_empty_database(seeded, pg_db):
    result, layer = seeded

    customers = layer.get_time_tracker_customers()
    assert [c.customer_name for c in customers] == sorted(c.name for c in seed_demo.CUSTOMERS)
    assert {c.customer_name: c.currency for c in customers if c.currency != "SEK"} == {
        "Acme Analytics": "EUR"}
    projects = layer.get_data_input_list()
    per_customer = projects.groupby("customer_name")["project_id"].count()
    assert per_customer.between(2, 4).all() and len(per_customer) == 5
    assert len(projects) == result.projects == 14
    assert result.customers == 5
    # A wage history (two raises) and a bonus that went up.
    assert _count(pg_db, "customer_wages") == 7
    assert _count(pg_db, "bonuses") == 2


def test_about_three_months_of_entries_and_no_timer_running(seeded, pg_db):
    result, layer = seeded
    today = clock.today_local(ZoneInfo(layer.get_user_timezone()))

    first = date.fromisoformat(layer.get_first_entry_date().iloc[0]["min_date"])
    assert timedelta(days=80) <= today - first <= timedelta(days=seed_demo.ENTRY_DAYS)
    assert _count(pg_db, "time_entries") == result.entries > 150
    assert layer.get_running_timers().empty
    with psycopg.connect(pg_db) as conn:
        weekdays, comments, work_items, users = conn.execute(
            "select array_agg(distinct extract(isodow from started_at "
            "at time zone 'Europe/Stockholm')::int), count(comment), count(bk_work_item), "
            "array_agg(distinct fk_user) from time_entries").fetchone()
    assert set(weekdays) <= {1, 2, 3, 4, 5}
    assert 0 < comments < result.entries and 0 < work_items < result.entries
    assert users == [1]


def test_the_demo_customer_is_on_the_demo_tracker_with_both_projects(seeded, tmp_path):
    _, layer = seeded

    [tracker] = layer.get_trackers().to_dict("records")
    assert (tracker["tracker_name"], tracker["integration_type"]) == ("Demo tracker", "demo")
    # Placeholders the app needs to list the connection; the token readable
    # with the data folder's key, as the app decrypts it.
    [connection] = layer.get_tracker_connections().to_dict("records")
    assert connection["customer_name"] == "Demo Webshop"
    assert (connection["tracker_project"], list(connection["extra_tracker_projects"])) == (
        "Webshop", ["Data Platform"])
    assert connection["org_url"]
    assert decrypt_pat(connection["pat_token"], str(tmp_path / "data" / "postgres"),
                       layer.log_engine) == seed_demo.DEMO_TOKEN


def test_a_few_notes(seeded, tmp_path):
    result, _ = seeded

    notes = sorted(p.name for p in (tmp_path / "data" / "notes").glob("*.md"))
    assert notes == sorted(seed_demo.NOTES) and result.notes == 3


@pytest.fixture
def layer(pg_schema_db, pg_logins, tmp_path, null_logger):
    """The data layer on a migrated, empty database (user 1)."""
    database = _layer(pg_schema_db, pg_logins, tmp_path, null_logger)
    yield database
    database.close()


def _one_entry(layer):
    layer.insert_customer("Someone's customer", "2026-01-01", 1000)
    layer.insert_project("Someone's customer", "Real work")
    row = layer.get_data_input_list().iloc[0]
    layer.insert_manual_time_row(int(row.customer_id), int(row.project_id),
                                 "2026-03-02 09:00", "2026-03-02 11:00")


def test_a_database_with_time_entries_is_refused(layer, pg_schema_db, tmp_path):
    _one_entry(layer)

    with pytest.raises(seed_demo.SeedRefused, match=r"time entries \(1\)"):
        seed_demo.seed(pg_schema_db, tmp_path / "data")

    assert _count(pg_schema_db, "customers") == 1
    assert _count(pg_schema_db, "time_entries") == 1
    assert not (tmp_path / "data").exists()


def test_the_command_says_why_and_fails(layer, pg_schema_db, tmp_path, capsys):
    _one_entry(layer)

    assert seed_demo.main(["--database-url", pg_schema_db,
                           "--data-dir", str(tmp_path / "data")]) == 1
    assert "Refusing to seed" in capsys.readouterr().err
    assert _count(pg_schema_db, "customers") == 1


def test_a_database_someone_signed_in_to_is_refused(layer, pg_schema_db, tmp_path):
    layer.pools.sign_in("idp-subject-1", "someone@example.invalid", "Someone")

    with pytest.raises(seed_demo.SeedRefused, match="signed in"):
        seed_demo.seed(pg_schema_db, tmp_path / "data")

    assert _count(pg_schema_db, "customers") == 0


def test_a_database_with_customers_is_refused(layer, pg_schema_db, tmp_path):
    layer.insert_customer("Someone's customer", "2026-01-01", 1000)

    with pytest.raises(seed_demo.SeedRefused, match="customers"):
        seed_demo.seed(pg_schema_db, tmp_path / "data")

    assert _count(pg_schema_db, "customers") == 1


def test_a_seeded_database_is_refused_the_second_time(seeded, pg_db, tmp_path):
    result, _ = seeded

    with pytest.raises(seed_demo.SeedRefused, match="time entries"):
        seed_demo.seed(pg_db, tmp_path / "data")

    assert _count(pg_db, "time_entries") == result.entries


def test_fresh_drops_only_the_end_to_end_database(tmp_path):
    # Refused before any connection: no server at this address.
    with pytest.raises(seed_demo.SeedRefused, match="wt_e2e"):
        seed_demo.seed("postgresql://postgres@127.0.0.1:1/worktimer", tmp_path, fresh=True)
