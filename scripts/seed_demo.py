"""Fills an empty WorkTimer database with made-up data, for local work and the
end-to-end tests (spec next-ui-build-1 B9; decision 6: made-up data only).

    uv run scripts/seed_demo.py [--database-url URL] [--data-dir DIR] [--fresh]

What it writes, through the data layer (src/pg_database.py) as user 1, the
single-user install's user, dated around today on that user's calendar: eight
customers (Acme Analytics in EUR; Demo Webshop on the Demo tracker, with both
of its projects, Data Platform as its more tracker projects; Demo Helpdesk on
the Demo tracker's Helpdesk; Norrby Media and Kvarnby Tryck disabled), each
with a colour but Tallbacka Bygg, 2-4 projects each but Demo Helpdesk's one
(Acme Analytics' Training and Granvik Logistik's Fleet pilot disabled), their
hourly rates (Granvik Logistik in three periods, Solberga Energi in two), a
bonus that went up two months ago, and about three months of time entries on
weekdays, but none for Demo Helpdesk, some with a comment and Demo Webshop's
with work items. Besides those, whatever the day: three entries this week on
WEEK_PROJECT, and one on it that crosses midnight (spec next-ui-build-2 C12:
what its forms show). No timer runs. A few notes go into user 1's notes folder
under --data-dir.

Added for build 3 (spec next-ui-build-3 C12: the Trackers drawer, the token
warning and Enable again): SPARE_TRACKERS, two trackers on no customer, so the
app never connects to them, each with a made-up placeholder token and an
expiry counted from the day the seed runs: Company DevOps (an organisation,
its token expiring in 20 days) and Company Jira (a site and an account email,
its token expiring in 5 days). Their addresses are ones no one can register
(spec next-ui-build-3, ticket 14), so even Test connection reaches no one: the
organisation holds a ".", which Azure DevOps refuses in a name (letters,
digits and hyphens only; the app checks no more than that one is given), and
the site is a host under ".invalid" (RFC 2606). The Demo tracker gets no
expiry. The second
disabled customer (Kvarnby Tryck) and the disabled project on a second enabled
customer (Granvik Logistik's Fleet pilot) are the ones named above.

Added for build 7 (spec next-ui-build-7 D1: the Board's cases): Demo Helpdesk,
a made-up customer on the Demo tracker with `tracker_project` Helpdesk, which
makes its connection the Jira-like Demo (src/trackers/demo.py,
DemoJiraProvider). Its item ids repeat Demo Webshop's, and the combined Board
has two customers. It has one project, Support portal, linked to its story
106, and no time entries; its colour is the next free one: Violet, the first
of the customer form's colours (frontend/src/forms/CustomerForm.tsx) that no
other customer here has.

--database-url names the database as the server's admin role, as
DATABASE_URL_ADMIN does (default: the dev stack's wt_e2e). The database is
created when missing and migrated (src/migrator.py); the data layer then logs
in as the same role and acts as the app's role, worktimer_app (libpq's
`options=-c role=...`), so row-level security applies as in the app and no
role's password changes.

--data-dir is the app's data folder (default: the repo's data/, the app's own
when run from source). Every tracker's placeholder token is encrypted with the
token key there, the one the app decrypts it with; without a token the app
would skip the Demo tracker. The Demo tracker itself exists only with
WORKTIMER_DEMO=1 (spec B8); without it the Demo customer is an ordinary one.

Refused: a database that has time entries, users who signed in, or customers.
Nothing of anyone's data is ever changed. --fresh drops and recreates the
end-to-end database first (wt_e2e only, never another): Playwright's setup
(frontend/e2e/global-setup.ts) seeds it anew on every run.
"""

import argparse
import logging
import random
import sys
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:  # `uv run scripts/seed_demo.py` puts scripts/ first
    sys.path.insert(0, str(ROOT))

import psycopg  # noqa: E402
from psycopg import sql  # noqa: E402
from psycopg.conninfo import conninfo_to_dict, make_conninfo  # noqa: E402

from src import clock  # noqa: E402
from src.migrator import MigrationError, ensure_database, migrate  # noqa: E402
from src.pg_connection import LOCAL_USER, PgConfig, Pools  # noqa: E402
from src.pg_database import PgDatabase  # noqa: E402
from src.trackers.demo import DATA_PLATFORM, HELPDESK, WEBSHOP  # noqa: E402
from src.user_paths import user_dir  # noqa: E402

E2E_DATABASE = "wt_e2e"
DEFAULT_URL = f"postgresql://postgres:worktimer-dev@127.0.0.1:5432/{E2E_DATABASE}"
APP_ROLE = "worktimer_app"

DEMO_TRACKER = "Demo tracker"
# The app skips a tracker without an address and a token (get_tracker_connections,
# TrackerEngine.setup_manager); the Demo tracker reads neither.
DEMO_ORG_URL = "https://demo.invalid"
DEMO_TOKEN = "made-up placeholder: the Demo tracker needs no token"


@dataclass(frozen=True)
class SpareTracker:
    """A tracker on no customer: listed and warned about, never connected."""

    name: str
    kind: str
    """Its integration_type: devops or jira."""
    address: str
    """The DevOps organisation or the Jira site: one no one can register."""
    token: str
    """A made-up placeholder, stored encrypted (for Jira the API token,
    stored as email:token)."""
    expires_in: int
    """Its token expires this many days after the day the seed runs."""
    email: str | None = None
    """Jira's account email; None for DevOps."""


SPARE_TRACKERS = (
    SpareTracker("Company DevOps", "devops", "worktimer-made-up.invalid",
                 "made-up placeholder: Company DevOps' token", 20),
    SpareTracker("Company Jira", "jira", "worktimer-made-up.atlassian.invalid",
                 "made-up placeholder: Company Jira's token", 5,
                 email="you@example.invalid"),
)


@dataclass(frozen=True)
class DemoCustomer:
    name: str
    currency: str
    rates: tuple[tuple[int, int], ...]
    """(days before today, hourly rate): the first rate, then each raise."""
    projects: tuple[tuple[str, int | None], ...]
    """(project, its default work item or None)."""
    share: int
    """How much of the logged time goes to it, relative to the others."""
    tracker_project: str | None = None
    """Its main project on the Demo tracker. None: on no tracker."""
    extra_tracker_projects: tuple[str, ...] = ()
    """The Demo tracker's other projects it links."""
    color: str | None = None
    """Its colour, #rrggbb: its card's dot. None: no dot."""
    disabled_projects: tuple[str, ...] = ()
    """Projects disabled once added: off the Time Tracker, without entries."""
    enabled: bool = True
    """False: disabled once its projects are added, so off the Time Tracker
    (its share 0: no entries)."""


CUSTOMERS = (
    DemoCustomer("Granvik Logistik", "SEK", ((182, 950), (100, 1000), (40, 1050)),
                 (("Route planning", None), ("Warehouse reports", None), ("Support", None)), 5,
                 color="#38bdf8", disabled_projects=("Fleet pilot",)),
    DemoCustomer("Acme Analytics", "EUR", ((182, 95),),
                 (("Data pipeline", None), ("Workshops", None)), 3,
                 color="#f97316", disabled_projects=("Training",)),
    # Its projects' default items are Demo tracker items (src/trackers/demo.py):
    # story 103 in Webshop, issue 202 in Data Platform.
    DemoCustomer("Demo Webshop", "SEK", ((182, 1100),),
                 (("Checkout", 103), ("Sales reports", 202), ("Misc", None)), 4,
                 tracker_project=WEBSHOP, extra_tracker_projects=(DATA_PLATFORM,),
                 color="#a3e635"),
    # The Jira-like Demo: its project's default item is the Helpdesk's story
    # 106 (Demo Webshop has a 106 of its own); share 0, so no time entries.
    # Violet: the next free colour.
    DemoCustomer("Demo Helpdesk", "SEK", ((182, 1000),), (("Support portal", 106),), 0,
                 tracker_project=HELPDESK, color="#a78bfa"),
    DemoCustomer("Solberga Energi", "SEK", ((182, 900), (75, 980)),
                 (("Meter data", None), ("Dashboards", None), ("Meetings", None),
                  ("Admin", None)), 3, color="#22c55e"),
    DemoCustomer("Tallbacka Bygg", "SEK", ((182, 850),),
                 (("Website", None), ("Intranet", None)), 2),
    DemoCustomer("Norrby Media", "SEK", ((182, 800),),
                 (("Campaign site", None), ("Video edits", None)), 0,
                 color="#e879f9", enabled=False),
    DemoCustomer("Kvarnby Tryck", "SEK", ((182, 780),),
                 (("Catalogue", None), ("Price lists", None)), 0,
                 color="#2dd4bf", enabled=False),
)

WEEK_PROJECT = ("Solberga Energi", "Dashboards")
"""(customer, project) with three finished entries this week, whatever the
day, for Manage entries; the entry that crosses midnight is on it too."""

WEEK_SLOT = (time(6, 0), time(7, 0))
"""This week's entries on WEEK_PROJECT: before WORKDAY, so no other entry
overlaps them."""

WEEK_COMMENTS = ("Sketched the dashboard", "Built the load chart", "Demo of the dashboard")

MIDNIGHT = (time(22, 30), time(0, 45))
"""The entry that crosses midnight: from 22:30 on a weekday to 00:45 the next day."""

BONUSES = ((182, 8), (60, 10))
"""(days before today, percent): the bonus, and its raise."""

ENTRY_DAYS = 91
"""Entries go back this many days: about three months."""

WORKDAY = (time(8, 0), time(17, 30))
"""Entries start at 08:00-08:30 and end by 17:30."""

COMMENTS = (
    "Reviewed the pull request", "Weekly planning", "Fixed the nightly load",
    "Wrote the documentation", "Meeting with the team", "Bug fixes after the release",
    "Workshop preparations", "Answered support questions",
)

NOTES = {
    "meeting-notes.md": "# Meeting notes\n\n"
                        "- Granvik Logistik: show the new route planning on Thursday\n"
                        "- Acme Analytics: agree on the workshop agenda\n"
                        "- Solberga Energi: the meter data arrives a day late\n",
    "to-do.md": "# To do\n\n"
                "- [ ] Send the monthly report to Solberga Energi\n"
                "- [x] Book the Acme Analytics workshop\n"
                "- [ ] Close the finished stories on the Demo tracker\n",
    "ideas.md": "# Ideas\n\n"
                "A dashboard of the warehouse reports for Granvik Logistik, "
                "refreshed every morning.\n",
}

SEED = 6_500  # one RNG seed: the same entries for the same day


class SeedRefused(RuntimeError):
    """The database is not empty: the seed writes nothing."""


@dataclass(frozen=True)
class Seeded:
    """What the seed wrote."""

    customers: int
    projects: int
    entries: int
    notes: int


def _app_url(admin_url: str) -> str:
    """The same login, acting as the app's role from its first statement."""
    return make_conninfo(admin_url, options=f"-c role={APP_ROLE}")


def _recreate(admin_url: str) -> None:
    """Drop the end-to-end database and create it anew; any other is refused."""
    name = conninfo_to_dict(admin_url).get("dbname")
    if name != E2E_DATABASE:
        raise SeedRefused(f"--fresh drops only the end-to-end database {E2E_DATABASE}, "
                          f"not {name}")
    with psycopg.connect(make_conninfo(admin_url, dbname="postgres"), autocommit=True) as conn:
        conn.execute(sql.SQL("drop database if exists {} with (force)").format(
            sql.Identifier(name)))


def refusal(admin_url: str) -> str | None:
    """Why the database can't be seeded, or None when it is empty: time
    entries (anyone's, removed ones too), users who signed in, customers. As
    the admin role, which sees every user's rows; a database without the
    schema yet holds none."""
    with psycopg.connect(admin_url) as conn:
        if conn.execute("select to_regclass('public.time_entries') is null").fetchone()[0]:
            return None
        entries, users, customers = conn.execute(
            "select (select count(*) from time_entries), "
            "(select count(*) from users where bk_user <> 'local'), "
            "(select count(*) from customers)").fetchone()
    if entries:
        return f"it has time entries ({entries})"
    if users:
        return f"users have signed in to it ({users})"
    if customers:
        return f"it has customers ({customers})"
    return None


def seed(admin_url: str, data_dir: Path, fresh: bool = False) -> Seeded:
    """Create the database if needed, migrate it and fill it as user 1.
    SeedRefused, before anything is changed, when it is not empty (or
    --fresh names another database than wt_e2e)."""
    if fresh:
        _recreate(admin_url)
    ensure_database(admin_url)
    # Before migrating: a database that is refused is left exactly as it was.
    reason = refusal(admin_url)
    if reason:
        raise SeedRefused(f"Refusing to seed {conninfo_to_dict(admin_url).get('dbname')}: "
                          f"{reason}. The seed fills an empty database only.")
    migrate(admin_url)
    data_dir = Path(data_dir)
    data_dir.mkdir(parents=True, exist_ok=True)
    log = logging.getLogger("seed_demo")
    db = PgDatabase(Pools(PgConfig(_app_url(admin_url)), min_size=1, max_size=2), log,
                    user_key=LOCAL_USER, secrets_dir=str(data_dir))
    try:
        db.initialize_db()
        zone = ZoneInfo(db.get_user_timezone())
        now = clock.now_in(zone).replace(second=0, microsecond=0)
        projects = _customers(db, now.date())
        entries = _entries(db, projects, now)
        entries += _week_entries(db, projects, now) + _midnight_entry(db, projects, now)
    finally:
        db.close()
    notes = _notes(data_dir)
    written = sum(len(c.projects) + len(c.disabled_projects) for c in CUSTOMERS)
    return Seeded(len(CUSTOMERS), written, entries, notes)


def _day(today: date, days_back: int) -> str:
    return (today - timedelta(days=days_back)).isoformat()


def _trackers(db: PgDatabase, today: date) -> None:
    """The Demo tracker, with no expiry, and SPARE_TRACKERS, each token's
    expiry counted from today. insert_tracker encrypts every token; Jira's
    site, email and API token go in as NiceGUI's tracker form sends them."""
    db.insert_tracker(DEMO_TRACKER, "demo", org_url=DEMO_ORG_URL, pat_token=DEMO_TOKEN)
    for tracker in SPARE_TRACKERS:
        expires = (today + timedelta(days=tracker.expires_in)).isoformat()
        if tracker.kind == "jira":
            db.insert_tracker(tracker.name, "jira", jira_site=tracker.address,
                              jira_email=tracker.email, jira_api_token=tracker.token,
                              token_expires=expires)
        else:
            db.insert_tracker(tracker.name, tracker.kind, org_url=tracker.address,
                              pat_token=tracker.token, token_expires=expires)


def _customers(db: PgDatabase, today: date) -> dict:
    """The bonus, the trackers, the customers with their colours, rates and
    projects, then what is disabled; {(customer, project): (customer id,
    project id, work item)} of the projects entries go to."""
    for days_back, percent in BONUSES:
        db.insert_bonus(_day(today, days_back), percent)
    _trackers(db, today)
    for customer in CUSTOMERS:
        (first_back, first_rate), *raises = customer.rates
        tracker = {"tracker_name": DEMO_TRACKER, "tracker_project": customer.tracker_project} \
            if customer.tracker_project else {}
        db.insert_customer(customer.name, _day(today, first_back), first_rate,
                           currency=customer.currency, color=customer.color, **tracker)
        for days_back, rate in raises:  # a wage change from that day on
            db.insert_customer(customer.name, _day(today, days_back), rate)
        if customer.extra_tracker_projects:  # the Demo tracker's other projects
            db.update_customer(customer.name, customer.name,
                               extra_tracker_projects=list(customer.extra_tracker_projects))
        for project, work_item in customer.projects:
            db.insert_project(customer.name, project, git_id=work_item)
        for project in customer.disabled_projects:
            db.insert_project(customer.name, project)
            db.disable_project(customer.name, project)
        if not customer.enabled:
            db.disable_customer(customer.name)
    rows = db.get_data_input_list()
    items = {(c.name, p): w for c in CUSTOMERS for p, w in c.projects}
    return {(r.customer_name, r.project_name):
            (int(r.customer_id), int(r.project_id), items[(r.customer_name, r.project_name)])
            for r in rows.itertuples() if (r.customer_name, r.project_name) in items}


def _entries(db: PgDatabase, projects: dict, now: datetime) -> int:
    """Two to four entries on each weekday of the last ENTRY_DAYS days,
    within WORKDAY; today's only up to now."""
    rng = random.Random(SEED)
    customers = [c for c in CUSTOMERS for _ in range(c.share)]
    count = 0
    for days_back in range(ENTRY_DAYS, -1, -1):
        day = now.date() - timedelta(days=days_back)
        if day.weekday() >= 5:
            continue
        start = datetime.combine(day, WORKDAY[0]) + timedelta(minutes=rng.choice((0, 15, 30)))
        for _ in range(rng.randint(2, 4)):
            end = start + timedelta(minutes=15 * rng.randint(3, 12))
            if end.time() > WORKDAY[1] or end > now:
                break
            customer = rng.choice(customers)
            project, _ = rng.choice(customer.projects)
            customer_id, project_id, work_item = projects[(customer.name, project)]
            comment = rng.choice(COMMENTS) if rng.random() < 0.35 else None
            db.insert_manual_time_row(customer_id, project_id, f"{start:%Y-%m-%d %H:%M}",
                                      f"{end:%Y-%m-%d %H:%M}", git_id=work_item,
                                      comment=comment)
            count += 1
            start = end + timedelta(minutes=rng.choice((0, 0, 15, 30)))
    return count


def _write(db: PgDatabase, project: tuple, start: datetime, end: datetime,
           comment: str) -> None:
    customer_id, project_id, work_item = project
    db.insert_manual_time_row(customer_id, project_id, f"{start:%Y-%m-%d %H:%M}",
                              f"{end:%Y-%m-%d %H:%M}", git_id=work_item, comment=comment)


def _week_entries(db: PgDatabase, projects: dict, now: datetime) -> int:
    """Three entries on WEEK_PROJECT this week (from Monday 00:00 on the
    user's calendar), over by now, which the weekday entries alone may not
    give (on a Monday morning none has ended): in WEEK_SLOT on the week's
    last three weekdays whose slot is over; when fewer are, the rest from
    Monday 00:00 on, an hour each, or less when the week is younger. Only in a
    week's first three minutes is there no room for them."""
    monday = now.date() - timedelta(days=now.weekday())
    days = [monday + timedelta(days=d) for d in range(5)]
    slots = [(datetime.combine(day, WEEK_SLOT[0]), datetime.combine(day, WEEK_SLOT[1]))
             for day in days if datetime.combine(day, WEEK_SLOT[1]) <= now][-3:]
    missing = 3 - len(slots)
    if missing:
        week_start = datetime.combine(monday, time(0))
        room = min(now, datetime.combine(monday, WEEK_SLOT[0])) - week_start
        minutes = min(60, int(room.total_seconds()) // 60 // missing)
        if minutes:
            length = timedelta(minutes=minutes)
            slots = [(week_start + i * length, week_start + (i + 1) * length)
                     for i in range(missing)] + slots
    for (start, end), comment in zip(slots, WEEK_COMMENTS):
        _write(db, projects[WEEK_PROJECT], start, end, comment)
    return len(slots)


def _midnight_entry(db: PgDatabase, projects: dict, now: datetime) -> int:
    """An entry on WEEK_PROJECT across midnight, MIDNIGHT's times, from the
    latest weekday at least two days before today: over by now, and dated by
    its start, as every entry is."""
    day = now.date() - timedelta(days=2)
    while day.weekday() >= 5:
        day -= timedelta(days=1)
    _write(db, projects[WEEK_PROJECT], datetime.combine(day, MIDNIGHT[0]),
           datetime.combine(day + timedelta(days=1), MIDNIGHT[1]), "Evening release")
    return 1


def _notes(data_dir: Path) -> int:
    """User 1's notes (the Notepad's folder under the data folder); a note of
    the same name already there is left as it is. How many were written."""
    folder = user_dir(data_dir, LOCAL_USER) / "notes"
    folder.mkdir(parents=True, exist_ok=True)
    written = 0
    for name, text in NOTES.items():
        path = folder / name
        if not path.exists():
            path.write_text(text, encoding="utf-8")
            written += 1
    return written


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--database-url", default=DEFAULT_URL,
                        help=f"the database, as the server's admin role (default: {DEFAULT_URL})")
    parser.add_argument("--data-dir", type=Path, default=ROOT / "data",
                        help="the app's data folder: its token key and user 1's notes "
                             "(default: the repo's data/)")
    parser.add_argument("--fresh", action="store_true",
                        help=f"drop and recreate the database first ({E2E_DATABASE} only)")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.WARNING, format="%(levelname)s %(message)s")
    try:
        seeded = seed(args.database_url, args.data_dir, fresh=args.fresh)
    except SeedRefused as e:
        print(e, file=sys.stderr)
        return 1
    except (MigrationError, psycopg.Error) as e:
        print(f"Seeding stopped: {e}", file=sys.stderr)
        return 1
    print(f"Seeded {conninfo_to_dict(args.database_url).get('dbname')}: "
          f"{seeded.customers} customers, {seeded.projects} projects, "
          f"{seeded.entries} time entries, {seeded.notes} new notes")
    return 0


if __name__ == "__main__":
    sys.exit(main())
