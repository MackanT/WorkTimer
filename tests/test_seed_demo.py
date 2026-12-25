"""scripts/seed_demo.py (spec next-ui-build-1 B9): made-up data for local work
and the end-to-end tests, written through the data layer as user 1 into an
empty database, which it creates and migrates; what build 2's forms need of
it (spec next-ui-build-2 C12), what build 3's add (spec next-ui-build-3
C12: two trackers on no customer with expiring tokens, a second disabled
customer, a disabled project on a second enabled customer) and build 7's
(spec next-ui-build-7 D1: Demo Helpdesk on the Jira-like Demo); and its
refusal of any database that has time entries, users who signed in or
customers.

On throwaway databases of the dev Postgres, as the admin role the script
takes; what it wrote is read back as the app reads it (PgDatabase on
worktimer_app, user 1).
"""

import importlib.util
import re
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo
from pathlib import Path

import pytest

psycopg = pytest.importorskip("psycopg")
from psycopg.conninfo import make_conninfo  # noqa: E402

from src import clock, helpers  # noqa: E402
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


def _rows(conninfo, query: str) -> list[tuple]:
    """A query's rows, as the admin role (every user's rows)."""
    with psycopg.connect(conninfo) as conn:
        return conn.execute(query).fetchall()


def _project_ids(layer, customer: str, project: str) -> tuple[int, int]:
    df = layer.get_data_input_list()
    row = df[(df.customer_name == customer) & (df.project_name == project)].iloc[0]
    return int(row.customer_id), int(row.project_id)


def _day_key(day: str) -> int:
    return int(day.replace("-", ""))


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
    assert [c.customer_name for c in customers] == sorted(
        c.name for c in seed_demo.CUSTOMERS if c.enabled)
    assert {c.customer_name: c.currency for c in customers if c.currency != "SEK"} == {
        "Acme Analytics": "EUR"}
    projects = layer.get_data_input_list()
    per_customer = projects.groupby("customer_name")["project_id"].count()
    assert len(per_customer) == 8 and per_customer["Demo Helpdesk"] == 1
    assert per_customer.drop("Demo Helpdesk").between(2, 4).all()
    assert len(projects) == result.projects == 21
    assert result.customers == 8
    # A wage history (three raises) and a bonus that went up.
    assert _count(pg_db, "customer_wages") == 11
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


def _connections(layer) -> dict[str, dict]:
    """The tracker connections the app makes, by customer."""
    return {c["customer_name"]: c for c in layer.get_tracker_connections().to_dict("records")}


def test_the_demo_customer_is_on_the_demo_tracker_with_both_projects(seeded, tmp_path):
    """Data Platform is its more tracker projects: the Demo tracker has no
    third project."""
    _, layer = seeded

    [tracker] = [t for t in layer.get_trackers().to_dict("records")
                 if t["integration_type"] == "demo"]
    assert tracker["tracker_name"] == "Demo tracker"
    assert tracker["token_expires"] is None  # never warned about
    # Placeholders the app needs to list the connection; the token readable
    # with the data folder's key, as the app decrypts it.
    connection = _connections(layer)["Demo Webshop"]
    assert (connection["tracker_project"], list(connection["extra_tracker_projects"])) == (
        "Webshop", ["Data Platform"])
    assert connection["org_url"]
    assert decrypt_pat(connection["pat_token"], str(tmp_path / "data" / "postgres"),
                       layer.log_engine) == seed_demo.DEMO_TOKEN


# ── What build 7 adds (spec next-ui-build-7 D1) ─────────────────────────────


def test_demo_helpdesk_is_on_the_demo_trackers_helpdesk(seeded, monkeypatch, null_logger):
    """Its tracker_project makes its connection the Jira-like Demo, with no
    more tracker projects."""
    from src.trackers.demo import DemoJiraProvider
    from src.trackers.registry import create_provider_for_row

    _, layer = seeded

    connections = _connections(layer)
    assert sorted(connections) == ["Demo Helpdesk", "Demo Webshop"]
    helpdesk = connections["Demo Helpdesk"]
    assert (helpdesk["tracker_project"], list(helpdesk["extra_tracker_projects"] or [])) == (
        "Helpdesk", [])
    monkeypatch.setenv("WORKTIMER_DEMO", "1")
    assert type(create_provider_for_row(helpdesk, null_logger)) is DemoJiraProvider


def test_demo_helpdesk_has_one_project_linked_to_a_helpdesk_item_and_no_entries(
        seeded, pg_db):
    _, layer = seeded

    projects = layer.get_data_input_list()
    [project] = projects[projects.customer_name == "Demo Helpdesk"].to_dict("records")
    assert project["project_name"] == "Support portal"
    assert _rows(pg_db, """
        select p.bk_work_item, count(te.key_time_entry) from projects p
        join customers c on c.key_customer = p.fk_customer
        left join time_entries te on te.fk_project = p.key_project
        where c.customer_name = 'Demo Helpdesk' group by p.bk_work_item""") == [(106, 0)]
    assert "Demo Helpdesk" in [c.customer_name for c in layer.get_time_tracker_customers()]


# ── What build 2's forms show (spec next-ui-build-2 C12) ────────────────────


def test_disabled_customers_and_disabled_projects_on_enabled_ones(seeded):
    """Two of each (build 3, C12): Enable again offers a choice."""
    _, layer = seeded

    assert layer.get_disabled_customer_names()["customer_name"].tolist() == [
        "Kvarnby Tryck", "Norrby Media"]
    disabled = layer.get_disabled_projects_with_customer()
    assert list(zip(disabled["customer_name"], disabled["project_name"])) == [
        ("Acme Analytics", "Training"), ("Granvik Logistik", "Fleet pilot")]
    enabled = [c.customer_name for c in layer.get_time_tracker_customers()]
    assert {"Acme Analytics", "Granvik Logistik"} <= set(enabled)
    # A disabled customer keeps its projects, as Enable brings it back.
    projects = layer.get_data_input_list()
    for customer, names in (("Norrby Media", ["Campaign site", "Video edits"]),
                            ("Kvarnby Tryck", ["Catalogue", "Price lists"])):
        rows = projects[projects.customer_name == customer]
        assert sorted(rows.project_name) == names
        assert (rows.p_current == 1).all() and (rows.c_current == 0).all()


def test_disabled_projects_have_no_entries(seeded, pg_db):
    rows = _rows(pg_db, """
        select p.project_name, count(te.key_time_entry) from projects p
        left join time_entries te on te.fk_project = p.key_project
        where not p.is_enabled group by p.project_name order by p.project_name""")

    assert rows == [("Fleet pilot", 0), ("Training", 0)]


def test_every_customer_but_one_has_a_colour(seeded, pg_db):
    _, layer = seeded

    colours = dict(_rows(pg_db, "select customer_name, color from customers"))
    assert len(colours) == 8
    assert [name for name, colour in colours.items() if colour is None] == ["Tallbacka Bygg"]
    assert all(re.fullmatch(r"#[0-9a-f]{6}", c) for c in colours.values() if c is not None)
    # Each its own: Demo Helpdesk has the next free one, Violet.
    given = [c for c in colours.values() if c is not None]
    assert len(set(given)) == len(given) == 7
    assert colours["Demo Helpdesk"] == "#a78bfa"
    # The one without is on the Time Tracker, so a card without a dot shows.
    shown = {c.customer_name: c.color for c in layer.get_time_tracker_customers()}
    assert shown["Tallbacka Bygg"] is None
    assert shown["Granvik Logistik"] == colours["Granvik Logistik"]


def test_a_customer_with_three_rate_periods(seeded, pg_db):
    periods = _rows(pg_db, """
        select c.customer_name, count(*) from customer_wages w
        join customers c on c.key_customer = w.fk_customer
        group by c.customer_name having count(*) > 1 order by c.customer_name""")

    assert periods == [("Granvik Logistik", 3), ("Solberga Energi", 2)]


def test_an_entry_crosses_midnight(seeded, pg_db):
    _, layer = seeded

    crossing = _rows(pg_db, """
        select c.customer_name, p.project_name, te.fk_date,
               to_char(te.started_at at time zone 'Europe/Stockholm', 'YYYYMMDD')::int,
               te.ended_at < now()
        from time_entries te join projects p on p.key_project = te.fk_project
        join customers c on c.key_customer = p.fk_customer
        where (te.ended_at at time zone 'Europe/Stockholm')::date
              > (te.started_at at time zone 'Europe/Stockholm')::date""")

    [(customer, project, dated, started, over)] = crossing
    assert (customer, project) == seed_demo.WEEK_PROJECT
    assert dated == started and over  # dated by its start, and finished


def _week_on_the_project(layer, zone) -> list[dict]:
    """WEEK_PROJECT's finished entries in this week on the user's calendar,
    as the Week span's range has it."""
    first, last = helpers.parse_date_range(
        helpers.get_range_for("Week", clock.today_local(zone)))
    customer_id, project_id = _project_ids(layer, *seed_demo.WEEK_PROJECT)
    return layer.get_completed_entries(customer_id, project_id, _day_key(first),
                                       _day_key(last)).to_dict("records")


def test_three_finished_entries_this_week_on_one_project(seeded):
    _, layer = seeded

    week = _week_on_the_project(layer, ZoneInfo(layer.get_user_timezone()))

    assert len(week) >= 3


@pytest.mark.parametrize("local", [
    datetime(2026, 3, 2, 0, 30),   # a Monday just after midnight: no weekday morning yet
    datetime(2026, 3, 2, 6, 30),   # Monday's morning not over yet
    datetime(2026, 3, 3, 9, 0),    # Tuesday: two mornings
    datetime(2026, 3, 4, 7, 0),    # Wednesday: three
    datetime(2026, 3, 8, 23, 0),   # Sunday night: the week's last mornings
])
def test_the_weeks_entries_and_the_midnight_one_whatever_the_day(
        pg_db, pg_logins, tmp_path, null_logger, monkeypatch, local):
    """Seeded at that time on the user's clock (Stockholm), the week has
    three finished entries on WEEK_PROJECT, and the entry across midnight is
    over too."""
    zone = ZoneInfo(clock.DEFAULT_ZONE)
    monkeypatch.setattr(
        clock, "now_in",
        lambda tz: local.replace(tzinfo=zone).astimezone(tz).replace(tzinfo=None))
    seed_demo.seed(pg_db, tmp_path / "data")
    layer = _layer(pg_db, pg_logins, tmp_path / "data", null_logger)
    try:
        week = _week_on_the_project(layer, zone)
        customer_id, project_id = _project_ids(layer, *seed_demo.WEEK_PROJECT)
        every = layer.get_completed_entries(customer_id, project_id, 0,
                                            99991231).to_dict("records")
    finally:
        layer.close()

    now = f"{local:%Y-%m-%d %H:%M:%S}"
    assert len(week) >= 3 and all(e["end_time"] <= now for e in week)
    [crossing] = [e for e in every if e["end_time"][:10] != e["start_time"][:10]]
    assert crossing["end_time"] <= now


# ── What build 3 adds (spec next-ui-build-3 C12) ────────────────────────────


def _spare_trackers(layer) -> dict[str, dict]:
    """The seed's trackers but the Demo tracker, by name, as stored."""
    return {t["tracker_name"]: t for t in layer.get_trackers().to_dict("records")
            if t["integration_type"] != "demo"}


def test_two_trackers_on_no_customer_with_placeholder_tokens(seeded, pg_db):
    """Company DevOps (an organisation) and Company Jira (a site and an
    account email): no customer is on them, so the app never connects to
    them; their tokens are the placeholders, encrypted."""
    _, layer = seeded

    trackers = _spare_trackers(layer)
    assert {name: t["integration_type"] for name, t in trackers.items()} == {
        "Company DevOps": "devops", "Company Jira": "jira"}
    devops, jira = seed_demo.SPARE_TRACKERS
    assert layer.get_tracker_credentials("Company DevOps") == (
        "devops", devops.address, devops.token)
    assert layer.get_tracker_credentials("Company Jira") == (
        "jira", jira.address, f"{jira.email}:{jira.token}")
    for spare in seed_demo.SPARE_TRACKERS:  # stored encrypted, never as written
        assert spare.token not in trackers[spare.name]["pat_token"]
    # No customer on them, enabled or not: the app connects only the Demo one.
    assert _rows(pg_db, """
        select t.tracker_name, count(c.key_customer) from trackers t
        left join customers c on c.fk_tracker = t.key_tracker
        group by t.tracker_name order by t.tracker_name""") == [
        ("Company DevOps", 0), ("Company Jira", 0), ("Demo tracker", 2)]
    assert sorted(layer.get_tracker_connections()["customer_name"]) == [
        "Demo Helpdesk", "Demo Webshop"]


def test_the_spare_trackers_addresses_are_ones_no_one_can_register(seeded):
    """Company DevOps' organisation is a name Azure DevOps refuses (letters,
    digits and hyphens only, a letter or digit at each end), Company Jira's
    site a host under .invalid (RFC 2606): a Test connection on them reaches
    no one's tracker."""
    _, layer = seeded
    trackers = _spare_trackers(layer)
    azure_name = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?")

    devops, jira = trackers["Company DevOps"]["org_url"], trackers["Company Jira"]["org_url"]

    assert devops == "worktimer-made-up.invalid"
    assert not azure_name.fullmatch(devops)
    assert jira == "worktimer-made-up.atlassian.invalid"
    assert jira.endswith(".invalid")


def test_the_tokens_expire_in_20_and_5_days_from_the_seed_day(
        pg_db, pg_logins, tmp_path, null_logger, monkeypatch):
    """Counted from the day the seed runs on the user's calendar, so the
    token warning always shows: the Jira tracker's critical, the DevOps
    tracker's a warning (NiceGUI's token_expiry_level, decision 41's
    levels). The Demo tracker is never warned about."""
    zone = ZoneInfo(clock.DEFAULT_ZONE)
    local = datetime(2026, 3, 3, 0, 30)  # the user's March 3, still March 2 in UTC
    monkeypatch.setattr(
        clock, "now_in",
        lambda tz: local.replace(tzinfo=zone).astimezone(tz).replace(tzinfo=None))
    seed_demo.seed(pg_db, tmp_path / "data")
    layer = _layer(pg_db, pg_logins, tmp_path / "data", null_logger)
    try:
        expiries = dict(layer.get_tracker_expiries().itertuples(index=False))
    finally:
        layer.close()

    assert expiries == {"Company DevOps": "2026-03-23", "Company Jira": "2026-03-08"}
    levels = {name: helpers.token_expiry_level(day, local.date())
              for name, day in expiries.items()}
    assert levels == {"Company DevOps": ("warning", 20), "Company Jira": ("critical", 5)}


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
