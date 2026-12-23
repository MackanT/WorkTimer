"""The Excel paste import through the API (spec next-ui-build-6 D4; ticket 04):
POST /api/data/paste/check, POST /api/data/paste/import, GET
/api/data/paste/imports and POST /api/data/paste/imports/{batch}/undo.

It is stateless: every request carries the pasted text, and the server reads
it again (src/paste_import.py) and never takes entries from the page. The
check guesses the header and the columns where they are null, and answers
the first 5 rows, the first 15 problems and the customers (new, here or here
and disabled; Active when new with time in the last 90 days) with the counts
to import, already here and without time; nothing is written. The import
adds only the ticked customers' entries, refused with 409 while the paste has
problems or nothing is left to import. Earlier imports list their customers,
made in the user's zone; an undo answers how many entries it removed, 409 the
second time, 404 for a batch that is not one of the user's. More than 20 000
rows, more than 100 columns, or a cell over csv's field limit (an unclosed
quote) get 422 with read_table's message, never a 500; a text over 5 000 000
characters, or lists longer than the paste can name, the validation's 422
(ticket 18). The writes share the restore's one-at-a-time lock, every route
needs a sign-in, the POSTs refuse a cross-site request, and with the switch
off none exists.

The app is put together as main.py does it (main.install_routes) on a plain
FastAPI app; its users live on throwaway databases of the dev Postgres, a
hosted one carrying a simulated Access token (tests/_access.py).
"""

import logging
import typing
import uuid
from datetime import date, datetime, time
from decimal import Decimal
from pathlib import Path
from zoneinfo import ZoneInfo

import psycopg
import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, BOB, CONFIG, token, verifier
from src import api, auth, clock, paste_import
from src import globals as wt_globals
from src.api import routes_data
from src.api.models import MAX_PASTE_CHARS, MAX_PASTE_CUSTOMERS, PasteColumn
from src.auth import ACCESS_HEADER, AuthConfig
from src.paste_import import Entry

CHECK = "/api/data/paste/check"
IMPORT = "/api/data/paste/import"
IMPORTS = "/api/data/paste/imports"
BUSY = {"detail": "An import or restore is already running"}
NO_IMPORT = {"detail": "No such import"}
UNDONE = {"detail": "This import is already undone"}
NOTHING = {"detail": "Nothing to import: tick a customer with time that is not here yet"}
HAS_PROBLEMS = ("The paste can't be imported: fix its rows in Excel, then copy and paste "
                "again")
TOO_MANY = {"detail": "More than 20 000 rows — import them in parts"}
TOO_WIDE = {"detail": "More than 100 columns — paste only the time report's columns"}
TOO_LONG_CELL = {"detail": 'A cell is too long — check for a stray " in the paste'}
REFUSED = {"error": "cross-site request refused"}
TODAY = date(2026, 4, 1)  # a new customer with time since 2026-01-01 starts Active
NOON = datetime.combine(TODAY, time(12))
STOCKHOLM = ZoneInfo("Europe/Stockholm")

HEADER = ["Datum", "Kund", "Projekt", "Timmar", "Kommentar"]
ROWS = [["2026-03-02", "acme ", "Build", "2", "Review"],  # already here
        ["2026-03-03", "Acme", "Ops", "1,5", ""],
        ["2026-03-04", "Beta AB", "General", "3", "Kick-off"],
        ["2026-03-05", "Beta AB", "Ops", "0", ""],  # without time
        ["2025-11-03", "Old Corp", "", "4", ""],  # long ago: starts disabled
        ["2026-03-06", "Delta", "Support", "1", ""]]  # here, disabled


def _text(*rows: list[str]) -> str:
    """Rows as Excel copies them: tab-separated, one per line."""
    return "\r\n".join("\t".join(row) for row in rows)


PASTE = _text(HEADER, *ROWS)


class _App(FastAPI):
    """The app as NiceGUI gives it: FastAPI plus on_startup (the heartbeat's)."""

    def on_startup(self, handler):
        self.startup = handler


@pytest.fixture
def client(monkeypatch) -> TestClient:
    """The app as main.py sets it up, with the switch on and no import or
    restore running; today is TODAY on every user's calendar."""
    monkeypatch.setenv(api.SWITCH, "1")
    monkeypatch.setattr(routes_data, "_replacing", set())
    monkeypatch.setattr(clock, "now_in", lambda tz: NOON)
    app = _App()
    main.install_routes(app)
    return TestClient(app)


@pytest.fixture
def app_db(pg_schema_db, pg_logins, tmp_path, monkeypatch):
    """A fresh database as the app's DATABASE_URL, single-user; the data
    folder and user 1's settings in tmp_path. Yields the admin conninfo."""
    from psycopg.conninfo import make_conninfo

    from src.core import app as core_app

    url = make_conninfo(pg_schema_db, user="worktimer_app", password=pg_logins["worktimer_app"])
    monkeypatch.setenv("DATABASE_URL", url)
    monkeypatch.delenv("DATABASE_URL_READONLY", raising=False)
    monkeypatch.setenv("DB_NAME", str(_db_file(tmp_path)))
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


def _db_file(tmp_path) -> Path:
    """The settings' db_path: it names the data folder."""
    return tmp_path / "data" / "worktimer.db"


def _data_layer(user_key: int, tmp_path):
    """The user's shared data layer, the one the API and their tabs use."""
    return wt_globals.QueryEngine(str(_db_file(tmp_path)), logging.getLogger("worktimer.tests"),
                                  user_key=user_key).db


def _user_key(app_db, sub: str) -> int:
    with psycopg.connect(app_db) as admin:
        [(key,)] = admin.execute("select key_user from users where bk_user = %s",
                                 (sub,)).fetchall()
    return key


def _pasted(*rows) -> list[Entry]:
    """Entries as paste_import.parse makes them: (day, customer, project,
    hours[, comment])."""
    return [Entry(n, date.fromisoformat(day), customer, project, Decimal(str(hours)), None, None,
                  rest[0] if rest else "")
            for n, (day, customer, project, hours, *rest) in enumerate(rows, start=2)]


def _seed(db) -> str:
    """Acme with Build, Delta disabled, and Acme's review of 2026-03-02
    imported before; that import's batch."""
    db.insert_customer("Acme", "2026-01-01", 1000)
    db.insert_project("Acme", "Build")
    db.insert_customer("Delta", "2026-01-01", 500)
    db.disable_customer("Delta")
    return db.import_pasted_entries(_pasted(("2026-03-02", "Acme", "Build", 2, "Review")))[
        "import_batch"]


def _entries(db) -> list[tuple]:
    """The time entries still here: customer, project, day, hours, comment,
    wage."""
    return [tuple(row) for row in db.fetch_query(
        """
        select c.customer_name, p.project_name, te.fk_date, te.duration_hours,
               coalesce(te.comment, ''), te.wage_snapshot
        from time_entries te
        join projects p on p.key_project = te.fk_project
        join customers c on c.key_customer = p.fk_customer
        where te.deleted_at is null
        order by te.key_time_entry
        """).itertuples(index=False)]


def _customers(db) -> list[tuple]:
    """Every customer: name and whether it is enabled, in name order."""
    return [tuple(row) for row in db.fetch_query(
        "select customer_name, is_enabled from customers order by customer_name"
    ).itertuples(index=False)]


def _import(client, customers: list[str], text: str = PASTE, headers=None, **fields):
    """Import the paste's ticked customers; the header and columns guessed
    unless `fields` gives them."""
    return client.post(IMPORT, json={"text": text, "customers": customers, **fields},
                       headers=headers)


def _undo(client, batch: str, **kwargs):
    return client.post(f"{IMPORTS}/{batch}/undo", **kwargs)


def test_the_columns_are_paste_imports_fields_and_ignore():
    assert typing.get_args(PasteColumn) == paste_import.FIELDS + (paste_import.IGNORE,)


# ── The check ───────────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_a_check_guesses_the_columns_and_answers_each_customer(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    held = _entries(db)

    response = client.post(CHECK, json={"text": PASTE, "header": None, "columns": None})

    assert response.status_code == 200
    assert response.json() == {
        "header": True,
        "columns": ["date", "customer", "project", "hours", "comment"],
        "preview": {"header_row": HEADER,
                    "rows": [[cell.strip() for cell in row] for row in ROWS[:5]], "more": 1},
        "problems": [], "problems_total": 0,
        "customers": [
            {"name": "Acme", "status": "here", "entries": 2, "hours": 3.5,
             "first": "2026-03-02", "last": "2026-03-03",
             "projects": [{"name": "Build", "new": False}, {"name": "Ops", "new": True}],
             "already_here": 1, "needs_rate": False, "active": True},
            {"name": "Beta AB", "status": "new", "entries": 1, "hours": 3.0,
             "first": "2026-03-04", "last": "2026-03-04",
             "projects": [{"name": "General", "new": True}],
             "already_here": 0, "needs_rate": True, "active": True},
            {"name": "Old Corp", "status": "new", "entries": 1, "hours": 4.0,
             "first": "2025-11-03", "last": "2025-11-03",
             "projects": [{"name": "General", "new": True}],
             "already_here": 0, "needs_rate": True, "active": False},
            {"name": "Delta", "status": "here_disabled", "entries": 1, "hours": 1.0,
             "first": "2026-03-06", "last": "2026-03-06",
             "projects": [{"name": "Support", "new": True}],
             "already_here": 0, "needs_rate": False, "active": False},
        ],
        "to_import": 4, "already_here": 1, "without_time": 1,
    }
    assert _entries(db) == held  # nothing is written
    assert _customers(db) == [("Acme", True), ("Delta", False)]


@pytest.mark.postgres
def test_a_check_reads_the_paste_with_the_columns_it_is_given(client, app_db, tmp_path):
    _seed(_data_layer(1, tmp_path))
    body = _text(*ROWS[:3])  # no header row
    rows = [[cell.strip() for cell in row] for row in ROWS[:3]]
    columns = ["date", "customer", "project", "hours", "ignore"]

    guessed = client.post(CHECK, json={"text": body, "header": None, "columns": None}).json()
    given = client.post(CHECK, json={"text": body, "header": False, "columns": columns}).json()
    as_header = client.post(CHECK, json={"text": body, "header": True}).json()

    # Guessed as paste_import guesses it: no header in a paste starting with a date.
    assert (guessed["header"], guessed["columns"]) == (
        False, paste_import.guess_columns(rows)[1])
    assert guessed["preview"] == {"header_row": None, "rows": rows, "more": 0}
    # The columns as given: the comment left out, so the review is no longer here.
    assert (given["header"], given["columns"]) == (False, columns)
    assert [(c["name"], c["projects"], c["already_here"]) for c in given["customers"]] == [
        ("Acme", [{"name": "Build", "new": False}, {"name": "Ops", "new": True}], 0),
        ("Beta AB", [{"name": "General", "new": True}], 0)]
    assert (given["to_import"], given["already_here"]) == (3, 0)
    # The header as given, the columns guessed: the first row is the header.
    assert as_header["header"] is True
    assert as_header["preview"] == {"header_row": rows[0], "rows": rows[1:], "more": 0}
    assert [(c["name"], c["entries"]) for c in as_header["customers"]] == [
        ("Acme", 1), ("Beta AB", 1)]


@pytest.mark.postgres
def test_a_check_with_columns_that_do_not_fit_the_paste_gets_422(client, app_db, tmp_path):
    _data_layer(1, tmp_path)

    short = client.post(CHECK, json={"text": PASTE, "columns": ["date", "customer", "hours"]})
    twice = client.post(CHECK, json={"text": PASTE, "columns": [
        "date", "customer", "date", "hours", "comment"]})
    unknown = client.post(CHECK, json={"text": PASTE, "columns": [
        "date", "customer", "project", "minutes", "comment"]})

    assert short.status_code == 422
    assert short.json() == {"detail": "Choose one field per column: the paste has 5 columns"}
    assert twice.status_code == 422
    assert "Choose each field for one column only: date" in twice.text
    assert unknown.status_code == 422


@pytest.mark.postgres
def test_an_empty_paste_is_checked_as_nothing(client, app_db, tmp_path):
    _data_layer(1, tmp_path)

    response = client.post(CHECK, json={"text": " \r\n\t\n"})
    as_header = client.post(CHECK, json={"text": "", "header": True, "columns": ["date"]})

    assert response.status_code == 200
    assert response.json() == {
        "header": False, "columns": [], "preview": {"header_row": None, "rows": [], "more": 0},
        "problems": [], "problems_total": 0, "customers": [], "to_import": 0,
        "already_here": 0, "without_time": 0}
    assert as_header.status_code == 200
    assert as_header.json() == {**response.json(), "header": True}
    assert _import(client, ["Acme"], text="").json() == NOTHING


@pytest.mark.postgres
def test_more_than_20000_rows_are_refused_as_paste_import_does(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    rows = [HEADER] + [["2026-03-02", "Acme", "Build", "1", str(n)]
                       for n in range(paste_import.MAX_ROWS + 1)]

    check = client.post(CHECK, json={"text": _text(*rows)})
    imported = _import(client, ["Acme"], text=_text(*rows))
    just = client.post(CHECK, json={"text": _text(*rows[:-1])})

    assert (check.status_code, check.json()) == (422, TOO_MANY)
    assert (imported.status_code, imported.json()) == (422, TOO_MANY)
    assert _entries(db) == []
    assert just.status_code == 200 and just.json()["to_import"] == paste_import.MAX_ROWS


@pytest.mark.postgres
def test_an_unclosed_quote_over_csvs_field_limit_gets_422_not_500(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    # The stray quote takes the rest of the paste into one cell: past csv's 131 072 characters.
    rest = [["2026-03-03", "Acme", "Build", "1", f"Review {n}"] for n in range(10_000)]
    text = _text(HEADER, ["2026-03-02", "Acme", "Build", "1", '"Stray'], *rest)

    check = client.post(CHECK, json={"text": text})
    imported = _import(client, ["Acme"], text=text)

    assert (check.status_code, check.json()) == (422, TOO_LONG_CELL)
    assert (imported.status_code, imported.json()) == (422, TOO_LONG_CELL)
    assert _entries(db) == []


@pytest.mark.postgres
def test_more_than_100_columns_get_422(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    extras = [f"Extra {n}" for n in range(paste_import.MAX_COLUMNS - len(HEADER) + 1)]
    wide = _text(HEADER + extras, ROWS[1] + ["x"] * len(extras))  # 101 columns
    just = _text(HEADER + extras[:-1], ROWS[1] + ["x"] * (len(extras) - 1))

    check = client.post(CHECK, json={"text": wide})
    imported = _import(client, ["Acme"], text=wide)
    hundred = client.post(CHECK, json={"text": just})

    assert (check.status_code, check.json()) == (422, TOO_WIDE)
    assert (imported.status_code, imported.json()) == (422, TOO_WIDE)
    assert _entries(db) == []
    assert hundred.status_code == 200
    assert len(hundred.json()["columns"]) == paste_import.MAX_COLUMNS


def _invalid(response) -> list[tuple]:
    """A validation 422's errors: (type, where), each without the input."""
    assert response.status_code == 422
    assert all("input" not in error for error in response.json()["detail"])
    return [(error["type"], error["loc"]) for error in response.json()["detail"]]


@pytest.mark.postgres
def test_an_over_long_text_or_list_gets_the_validations_422(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    too_long = "x" * (MAX_PASTE_CHARS + 1)
    many = [f"Customer {n}" for n in range(MAX_PASTE_CUSTOMERS + 1)]

    assert _invalid(client.post(CHECK, json={"text": too_long})) == [
        ("string_too_long", ["body", "text"])]
    assert _invalid(_import(client, ["Acme"], text=too_long)) == [
        ("string_too_long", ["body", "text"])]
    assert _invalid(client.post(CHECK, json={"text": PASTE, "columns": ["ignore"] * 101})) == [
        ("too_long", ["body", "columns"])]
    assert _invalid(_import(client, many)) == [("too_long", ["body", "customers"])]
    assert _invalid(_import(client, ["Acme"], inactive=many)) == [
        ("too_long", ["body", "inactive"])]
    assert _invalid(_import(client, ["Acme"], rates=dict.fromkeys(many, 100))) == [
        ("too_long", ["body", "rates"])]
    assert _entries(db) == []

    # At the limit the paste is read: trailing line breaks are dropped as before.
    at_limit = PASTE + "\n" * (MAX_PASTE_CHARS - len(PASTE))
    assert len(at_limit) == MAX_PASTE_CHARS
    read = client.post(CHECK, json={"text": at_limit})
    assert read.status_code == 200
    assert read.json() == client.post(CHECK, json={"text": PASTE}).json()


@pytest.mark.postgres
def test_a_quoted_multi_line_cell_still_reads_as_one_cell(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    text = _text(HEADER, ["2026-03-04", "Beta AB", "General", "3", '"Kick-off\nand ""plan"""'])

    check = client.post(CHECK, json={"text": text})
    imported = _import(client, ["Beta AB"], text=text, rates={"Beta AB": 950})

    assert check.status_code == 200
    assert check.json()["preview"]["rows"] == [
        ["2026-03-04", "Beta AB", "General", "3", 'Kick-off\nand "plan"']]
    assert (check.json()["problems_total"], check.json()["to_import"]) == (0, 1)
    assert imported.status_code == 200
    assert _entries(db) == [("Beta AB", "General", 20260304, 3.0, 'Kick-off\nand "plan"', 950)]


# ── Problems ────────────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_problems_block_the_import(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    held = _entries(db)
    bad = [[f"2026-03-{day:02}", "Acme", "Build", "25", ""] for day in range(1, 16)]
    text = _text(HEADER, ["32/13/2026", "Acme", "Build", "1", ""], *ROWS,
                 ["2026-03-07", "", "Build", "1", ""], *bad)

    check = client.post(CHECK, json={"text": text}).json()
    refused = _import(client, ["Acme", "Beta AB"], text=text)

    first = [{"row": 2, "message": "“32/13/2026” is not a date"},
             {"row": 9, "message": "No customer"}]
    assert check["problems_total"] == 17
    assert check["problems"][:2] == first and len(check["problems"]) == 15
    assert check["problems"][2] == {"row": 10, "message": "25 hours is more than a day"}
    assert [c["name"] for c in check["customers"]] == ["Acme", "Beta AB", "Old Corp", "Delta"]
    assert refused.status_code == 409
    assert refused.json() == {"detail": HAS_PROBLEMS, "problems": check["problems"],
                              "problems_total": 17}
    assert _entries(db) == held
    assert _customers(db) == [("Acme", True), ("Delta", False)]


@pytest.mark.postgres
def test_a_field_no_column_is_chosen_for_is_a_problem_of_the_whole_paste(client, app_db,
                                                                         tmp_path):
    _data_layer(1, tmp_path)
    columns = ["date", "ignore", "project", "hours", "comment"]

    check = client.post(CHECK, json={"text": PASTE, "header": True, "columns": columns}).json()
    refused = _import(client, ["Acme"], columns=columns, header=True)

    assert check["problems"] == [{"row": 0, "message": "No column chosen for: customer"}]
    assert (check["customers"], check["to_import"]) == ([], 0)
    assert refused.status_code == 409 and refused.json()["problems"] == check["problems"]


# ── The import ──────────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_an_import_adds_only_the_ticked_customers_entries(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    seeded = _seed(db)

    response = _import(client, ["ACME", " old  corp ", "Nobody"],
                       rates={"Old Corp": 800, "Beta AB": 950}, inactive=["Old Corp"])

    assert response.status_code == 200
    body = response.json()
    batch = body.pop("batch")
    assert body == {"imported": 2, "already_here": 1, "without_time": 1,
                    "customers": ["Old Corp"]}
    assert str(uuid.UUID(batch)) == batch and batch != seeded
    assert _entries(db) == [("Acme", "Build", 20260302, 2.0, "Review", 1000),
                            ("Acme", "Ops", 20260303, 1.5, "", 1000),
                            ("Old Corp", "General", 20251103, 4.0, "", 800)]
    # Beta AB and Delta were not ticked; Old Corp is created disabled.
    assert _customers(db) == [("Acme", True), ("Delta", False), ("Old Corp", False)]
    assert db.get_imports().import_batch.tolist() == [batch, seeded]

    # Again: the ticked customers' time is all here now.
    again = _import(client, ["Acme", "Old Corp"])
    assert again.status_code == 409 and again.json() == NOTHING
    assert len(_entries(db)) == 3


@pytest.mark.postgres
def test_an_import_with_no_customer_ticked_is_refused(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    held = _entries(db)

    for ticked in ([], ["Nobody"]):
        refused = _import(client, ticked)
        assert refused.status_code == 409 and refused.json() == NOTHING
    assert _entries(db) == held


@pytest.mark.postgres
def test_an_import_or_undo_during_another_import_or_restore_gets_409(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    batch = _seed(db)
    held = _entries(db)

    with routes_data.one_replace(1):
        imported = _import(client, ["Acme", "Beta AB"])
        undone = _undo(client, batch)

    assert (imported.status_code, imported.json()) == (409, BUSY)
    assert (undone.status_code, undone.json()) == (409, BUSY)
    assert _entries(db) == held
    assert _import(client, ["Beta AB"]).json()["imported"] == 1


@pytest.mark.postgres
def test_an_import_that_fails_writes_nothing(client, app_db, tmp_path, monkeypatch):
    from src.pg_database import PgDatabase

    db = _data_layer(1, tmp_path)
    _seed(db)
    held = _entries(db)

    def broken(self, entries, rates=None, inactive=()):
        raise RuntimeError("the disk is full")

    monkeypatch.setattr(PgDatabase, "import_pasted_entries", broken)
    failed = _import(client, ["Beta AB"])

    assert failed.status_code == 500
    assert failed.json() == {"detail": "Import failed: the disk is full"}
    assert _entries(db) == held


# ── Earlier imports and Undo ────────────────────────────────────────────────


@pytest.mark.postgres
def test_the_earlier_imports_list_their_customers_newest_first(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    seeded = _seed(db)
    batch = _import(client, ["Acme", "Beta AB", "Old Corp"]).json()["batch"]
    stamps = dict(zip(db.get_imports().import_batch, db.get_imports().imported_at))

    response = client.get(IMPORTS)

    assert response.status_code == 200
    listed = response.json()
    made = [datetime.fromisoformat(row.pop("imported")) for row in listed]
    assert listed == [
        {"batch": batch, "entries": 3, "first": "2025-11-03", "last": "2026-03-04",
         "customers": 3, "undone": False},
        {"batch": seeded, "entries": 1, "first": "2026-03-02", "last": "2026-03-02",
         "customers": 1, "undone": False}]
    # When each was made, on the user's clock (Stockholm), not the server's.
    for when, key in zip(made, (batch, seeded)):
        assert when == stamps[key].to_pydatetime()
        assert when.utcoffset() == STOCKHOLM.utcoffset(when.replace(tzinfo=None))


@pytest.mark.postgres
def test_the_earlier_imports_follow_the_users_zone(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    _seed(db)
    db.set_user_timezone("America/New_York")

    [listed] = client.get(IMPORTS).json()

    made = datetime.fromisoformat(listed["imported"])
    assert made.utcoffset() == ZoneInfo("America/New_York").utcoffset(made.replace(tzinfo=None))


@pytest.mark.postgres
def test_no_imports_yet_is_an_empty_list(client, app_db, tmp_path):
    _data_layer(1, tmp_path)

    assert client.get(IMPORTS).json() == []


@pytest.mark.postgres
def test_an_undo_removes_the_imports_entries_and_a_second_one_gets_409(client, app_db,
                                                                         tmp_path):
    db = _data_layer(1, tmp_path)
    seeded = _seed(db)
    batch = _import(client, ["Acme", "Beta AB"]).json()["batch"]

    undone = _undo(client, batch)

    assert undone.status_code == 200 and undone.json() == {"removed": 2}
    assert _entries(db) == [("Acme", "Build", 20260302, 2.0, "Review", 1000)]  # the seed's
    # Its customers and projects stay; the list shows it undone.
    assert ("Beta AB", True) in _customers(db)
    [first, second] = client.get(IMPORTS).json()
    assert (first["batch"], first["entries"], first["customers"], first["undone"]) == (
        batch, 0, 2, True)
    assert (second["batch"], second["undone"]) == (seeded, False)

    again = _undo(client, batch)

    assert again.status_code == 409 and again.json() == UNDONE
    assert len(_entries(db)) == 1


@pytest.mark.postgres
def test_an_unknown_batch_gets_404(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    batch = _seed(db)

    for name in (str(uuid.uuid4()), "not-a-batch", batch.upper(), "1 or 1=1"):
        response = _undo(client, name)
        assert response.status_code == 404 and response.json() == NO_IMPORT, name
    assert len(_entries(db)) == 1


# ── Each user's own, sign-in, the cross-site guard and the switch ───────────


@pytest.mark.postgres
def test_another_users_imports_are_never_listed_or_undone(client, app_db, hosted, tmp_path):
    ada, bob = {ACCESS_HEADER: token(sub=ADA)}, {ACCESS_HEADER: token(sub=BOB)}
    owner = _data_layer(1, tmp_path)
    owners = _seed(owner)
    batch = client.post(IMPORT, json={"text": PASTE, "customers": ["Acme", "Beta AB"]},
                        headers=ada).json()["batch"]
    adas = _data_layer(_user_key(app_db, ADA), tmp_path)

    # Bob sees none of Ada's (or the owner's) imports and can undo neither.
    assert client.get(IMPORTS, headers=bob).json() == []
    for theirs in (batch, owners):
        response = _undo(client, theirs, headers=bob)
        assert response.status_code == 404 and response.json() == NO_IMPORT
    # His check knows only his own customers: Ada's Acme is new to him.
    check = client.post(CHECK, json={"text": PASTE}, headers=bob).json()
    assert [(c["name"], c["status"]) for c in check["customers"]] == [
        ("acme", "new"), ("Beta AB", "new"), ("Old Corp", "new"), ("Delta", "new")]

    assert [row["batch"] for row in client.get(IMPORTS, headers=ada).json()] == [batch]
    assert len(_entries(adas)) == 3  # Acme's three (none here before) and Beta AB's
    assert _entries(owner) == [("Acme", "Build", 20260302, 2.0, "Review", 1000)]
    assert _data_layer(_user_key(app_db, BOB), tmp_path).get_imports().empty


@pytest.mark.postgres
def test_cross_site_paste_writes_are_refused(client, app_db, tmp_path):
    db = _data_layer(1, tmp_path)
    batch = _seed(db)
    held = _entries(db)

    for site in ({"Sec-Fetch-Site": "cross-site"}, {"Origin": "https://evil.example"}):
        responses = (client.post(CHECK, json={"text": PASTE}, headers=site),
                     client.post(IMPORT, json={"text": PASTE, "customers": ["Beta AB"]},
                                 headers=site),
                     _undo(client, batch, headers=site))
        assert [r.status_code for r in responses] == [403, 403, 403]
        assert all(r.json() == REFUSED for r in responses)

    assert _entries(db) == held
    assert [row["undone"] for row in client.get(IMPORTS).json()] == [False]


def test_the_paste_routes_need_a_sign_in(client, hosted):
    responses = (client.post(CHECK, json={"text": PASTE}),
                 client.post(IMPORT, json={"text": PASTE, "customers": ["Acme"]}),
                 client.get(IMPORTS),
                 _undo(client, str(uuid.uuid4())))

    for response in responses:
        assert response.status_code == 401
        assert response.json() == {"detail": "Not signed in"}


def test_with_the_switch_off_there_are_no_paste_routes(monkeypatch):
    monkeypatch.delenv(api.SWITCH, raising=False)
    app = _App()
    main.install_routes(app)
    off = TestClient(app)

    assert off.post(CHECK, json={"text": PASTE}).status_code == 404
    assert off.post(IMPORT, json={"text": PASTE, "customers": ["Acme"]}).status_code == 404
    assert off.get(IMPORTS).status_code == 404
    assert _undo(off, str(uuid.uuid4())).status_code == 404
