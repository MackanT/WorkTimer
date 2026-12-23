"""The Export drawer's routes (spec next-ui-build-4 D1; ticket 02):
GET /api/exports/tree answers the months to pick and a month's customers and
projects with their hours (last month on the user's calendar without one),
and POST /api/exports/excel and /api/exports/pdf answer the file of the
ticked projects, byte for byte what exports.workbook_download /
exports.pdf_download give for the same rows, named in Content-Disposition.
No project, or no time in the ticked ones, is a 422 as D1 words it; a build
that raises is logged with its traceback and answers 500 (6.4.0's D40).
Each user's own data only, a sign-in for every route, and the cross-site
guard on the POSTs.

The app is put together as main.py does it (main.install_routes) on a plain
FastAPI app; its users live on throwaway databases of the dev Postgres, a
hosted one carrying a simulated Access token (tests/_access.py). Time is
frozen by patching clock.now_in, which clock.today_local(zone) reads through:
Saturday 31 October 2026, 23:30 UTC, already Sunday 1 November in Stockholm.
The database's own now() is not frozen.
"""

import io
import logging
import zipfile
from datetime import datetime, timezone
from types import SimpleNamespace
from urllib.parse import unquote

import pandas as pd
import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, CONFIG, token, verifier
from src import api, auth, clock, exports
from src import globals as wt_globals
from src.api import routes_exports
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.http_safety import FILE_HEADERS

INSTANT = datetime(2026, 10, 31, 23, 30, tzinfo=timezone.utc)
UNICODE_NAME = "Łódź Ωmega ООО"  # Polish, Greek and Cyrillic: none of it is Latin-1
CROSS_SITE = [{"Sec-Fetch-Site": "cross-site"}, {"Origin": "https://evil.example"}]


class _App(FastAPI):
    """The app as NiceGUI gives it: FastAPI plus on_startup (the heartbeat's)."""

    def on_startup(self, handler):
        self.startup = handler


def _client(monkeypatch) -> TestClient:
    """The app as main.py sets it up, with the switch on."""
    monkeypatch.setenv(api.SWITCH, "1")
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


@pytest.fixture
def frozen(monkeypatch) -> list[str]:
    """The clock stopped at INSTANT; lists the zones it was read in."""
    zones: list[str] = []

    def now_in(tz):
        zones.append(str(tz))
        return INSTANT.astimezone(tz).replace(tzinfo=None)

    monkeypatch.setattr(clock, "now_in", now_in)
    return zones


def _data_layer(user_key: int, tmp_path):
    """The user's shared data layer, the one the API and their tabs use."""
    return wt_globals.QueryEngine(str(tmp_path / "data" / "worktimer.db"),
                                  logging.getLogger("worktimer.tests"), user_key=user_key).db


def _ids(db, customer: str, project: str) -> tuple[int, int]:
    df = db.get_data_input_list()
    row = df[(df.customer_name == customer) & (df.project_name == project)].iloc[0]
    return int(row.customer_id), int(row.project_id)


def _seed(db) -> SimpleNamespace:
    """September 2026 on the user's (Stockholm) calendar, as
    tests/test_exports.py seeds it: Beta before Acme in the user's order and
    Acme's Support before Build.

        Acme  Build    2.00 h  #101 (cached)   09-01 09:00
        Acme  Build    2.00 h                  09-30 23:00 → 10-01 01:00 (September's)
        Acme  Support  0.75 h                  09-02 13:00
        Beta  Ops      3.00 h  #202            09-03 09:00
        Gamma Misc     1.00 h                  09-04 (Gamma disabled since)

    Left out of September: Acme Build 08-31 22:00 (August's) and 10-01
    00:30 (October's), a deleted entry, a running timer on Acme Support and
    Beta's Idle with no time."""
    db.insert_bonus("2026-01-01", 10)
    db.insert_customer("Acme", "2026-01-01", 1000)
    db.insert_customer("Beta", "2026-01-01", 100, currency="EUR")
    db.insert_customer("Gamma", "2026-01-01", 500)
    for customer, project in [("Acme", "Build"), ("Acme", "Support"), ("Beta", "Ops"),
                              ("Beta", "Idle"), ("Gamma", "Misc")]:
        db.insert_project(customer, project)
    acme, build = _ids(db, "Acme", "Build")
    _, support = _ids(db, "Acme", "Support")
    beta, ops = _ids(db, "Beta", "Ops")
    _, idle = _ids(db, "Beta", "Idle")
    gamma, misc = _ids(db, "Gamma", "Misc")
    db.save_sort_order([(beta, "Beta"), (acme, "Acme"), (gamma, "Gamma")],
                       {acme: [(support, "Support"), (build, "Build")],
                        beta: [(ops, "Ops"), (idle, "Idle")]})
    db.update_devops_data(pd.DataFrame([{"customer_name": "Acme", "type": "User Story",
                                         "id": 101, "title": "Login flow", "state": "Active"}]),
                          mode="append")
    for cid, pid, start, end, git_id, comment in [
        (acme, build, "2026-09-01 09:00", "2026-09-01 11:00", 101, "Sign-in page"),
        (acme, build, "2026-09-30 23:00", "2026-10-01 01:00", None, "Late"),
        (acme, support, "2026-09-02 13:00", "2026-09-02 13:45", None, None),
        (beta, ops, "2026-09-03 09:00", "2026-09-03 12:00", 202, "Night shift"),
        (gamma, misc, "2026-09-04 10:00", "2026-09-04 11:00", None, None),
        (acme, build, "2026-08-31 22:00", "2026-08-31 23:00", None, "August"),
        (acme, build, "2026-10-01 00:30", "2026-10-01 01:30", None, "October"),
        (acme, support, "2026-09-20 10:00", "2026-09-20 18:00", None, "Deleted"),
    ]:
        db.insert_manual_time_row(cid, pid, start, end, git_id=git_id, comment=comment)
    deleted = db.get_completed_entries(acme, support, 20260920, 20260920)
    db.delete_time_entry(int(deleted["time_id"].iloc[0]))
    db.insert_timer_start_row(acme, support, "2026-09-25 08:00")
    db.disable_customer("Gamma")
    return SimpleNamespace(acme=acme, beta=beta, gamma=gamma, build=build, support=support,
                           ops=ops, idle=idle, misc=misc)


@pytest.fixture
def seeded(monkeypatch, app_db, tmp_path, frozen) -> SimpleNamespace:
    """The client and user 1's data layer, seeded, with the clock frozen."""
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    return SimpleNamespace(client=client, db=db, **vars(_seed(db)))


def _spy(monkeypatch, *names: str) -> list:
    """exports.<name> for each of `names` (workbook_download, pdf_download)
    as it is, each call kept in one list as (rows, month, what it gave)."""
    made = []

    def spy(real):
        def build(rows, month):
            made.append((rows, month, real(rows, month)))
            return made[-1][2]
        return build

    for name in names:
        monkeypatch.setattr(exports, name, spy(getattr(exports, name)))
    return made


def _file_name(response) -> str:
    """The name Content-Disposition gives: its UTF-8 filename*."""
    return unquote(response.headers["content-disposition"].split("filename*=UTF-8''")[1])


# ── GET /api/exports/tree ───────────────────────────────────────────────────


@pytest.mark.postgres
def test_the_tree_is_the_months_and_the_customers_with_time_in_the_month(seeded):
    s = seeded

    response = s.client.get("/api/exports/tree", params={"month": "2026-09"})

    assert response.status_code == 200
    assert response.json() == {
        "months": [{"value": "2026-11", "label": "November 2026"},  # today's, in Stockholm
                   {"value": "2026-10", "label": "October 2026"},
                   {"value": "2026-09", "label": "September 2026"},
                   {"value": "2026-08", "label": "August 2026"}],  # the first entry's
        "month": "2026-09",
        "customers": [  # in the user's order; a disabled customer's time too
            {"id": s.beta, "name": "Beta", "currency": "EUR",
             "projects": [{"id": s.ops, "name": "Ops", "hours": 3.0}]},
            {"id": s.acme, "name": "Acme", "currency": "SEK",
             "projects": [{"id": s.support, "name": "Support", "hours": 0.75},
                          {"id": s.build, "name": "Build", "hours": 4.0}]},
            {"id": s.gamma, "name": "Gamma", "currency": "SEK",
             "projects": [{"id": s.misc, "name": "Misc", "hours": 1.0}]},
        ],
    }
    months = exports.month_options(datetime(2026, 8, 31).date(), datetime(2026, 11, 1).date())
    assert [m["value"] for m in response.json()["months"]] == list(months)


@pytest.mark.postgres
def test_a_month_without_time_has_no_customers(seeded):
    response = seeded.client.get("/api/exports/tree", params={"month": "2027-01"})

    assert response.status_code == 200
    assert (response.json()["month"], response.json()["customers"]) == ("2027-01", [])


@pytest.mark.postgres
@pytest.mark.parametrize("zone, month, customers", [
    ("Europe/Stockholm", "2026-10", [("Acme", ["Build"])]),  # 1 November there: October's
    ("UTC", "2026-09", [("Beta", ["Ops"]), ("Acme", ["Support", "Build"]),
                        ("Gamma", ["Misc"])]),  # still 31 October: the server's date
])
def test_without_a_month_it_answers_last_month_on_the_users_calendar(seeded, frozen, zone,
                                                                     month, customers):
    seeded.db.set_user_timezone(zone)
    frozen.clear()

    tree = seeded.client.get("/api/exports/tree").json()

    assert tree["month"] == month
    assert [(c["name"], [p["name"] for p in c["projects"]]) for c in tree["customers"]] == (
        customers)
    assert tree["months"][0]["value"] == ("2026-11" if zone == "Europe/Stockholm" else "2026-10")
    assert frozen and set(frozen) == {zone}  # the user's zone, not the server's


@pytest.mark.postgres
def test_without_any_entry_the_months_go_back_to_last_month(monkeypatch, app_db, frozen):
    tree = _client(monkeypatch).get("/api/exports/tree").json()

    assert tree == {"months": [{"value": "2026-11", "label": "November 2026"},
                               {"value": "2026-10", "label": "October 2026"}],
                    "month": "2026-10", "customers": []}


@pytest.mark.postgres
@pytest.mark.parametrize("month", ["2026-9", "September", "2026-13", "2026-00", "0000-01",
                                   "2026-09-01", "2026-09 "])
def test_a_month_that_isnt_yyyy_mm_is_a_validation_error(monkeypatch, app_db, frozen, month):
    response = _client(monkeypatch).get("/api/exports/tree", params={"month": month})

    assert response.status_code == 422
    assert isinstance(response.json()["detail"], list)  # FastAPI's validation errors


# ── POST /api/exports/excel and /api/exports/pdf ────────────────────────────


@pytest.mark.postgres
def test_the_workbook_is_exports_own_for_the_ticked_projects(seeded, monkeypatch):
    s = seeded
    made = _spy(monkeypatch, "workbook_download")

    response = s.client.post("/api/exports/excel",
                             json={"month": "2026-09", "project_ids": [s.build, s.ops]})

    assert response.status_code == 200
    [(rows, month, (name, data, _))] = made
    assert response.content == data  # the routes add nothing
    assert (month, name, _file_name(response)) == ("2026-09", "worktimer_2026-09.xlsx",
                                                   "worktimer_2026-09.xlsx")
    pd.testing.assert_frame_equal(rows, s.db.export_entries("2026-09", [s.build, s.ops]))
    assert rows["comment"].tolist() == ["Night shift", "Sign-in page", "Late"]
    assert response.headers["content-disposition"] == (
        "attachment; filename=\"worktimer_2026-09.xlsx\"; "
        "filename*=UTF-8''worktimer_2026-09.xlsx")
    for header, value in FILE_HEADERS.items():  # through http_safety.file_response
        assert response.headers[header] == value
    assert response.headers["content-type"] == "application/octet-stream"
    assert zipfile.ZipFile(io.BytesIO(response.content)).testzip() is None  # a real .xlsx


@pytest.mark.postgres
def test_one_customers_pdf_is_a_pdf(seeded, monkeypatch):
    s = seeded
    made = _spy(monkeypatch, "pdf_download")

    response = s.client.post("/api/exports/pdf",
                             json={"month": "2026-09", "project_ids": [s.support, s.build]})

    assert response.status_code == 200
    [(rows, _, (name, data, media_type))] = made
    assert (name, media_type) == ("Acme_2026-09.pdf", exports.PDF_TYPE)
    assert response.content == data and data.startswith(b"%PDF-")
    assert _file_name(response) == "Acme_2026-09.pdf"
    assert set(rows["customer"]) == {"Acme"}


@pytest.mark.postgres
def test_several_customers_pdfs_are_one_zip(seeded, monkeypatch):
    s = seeded
    made = _spy(monkeypatch, "pdf_download")

    response = s.client.post("/api/exports/pdf", json={
        "month": "2026-09", "project_ids": [s.build, s.support, s.ops, s.misc]})

    assert response.status_code == 200
    [(rows, _, (name, data, media_type))] = made
    assert (name, media_type) == ("worktimer_2026-09_pdf.zip", exports.ZIP_TYPE)
    assert response.content == data
    assert _file_name(response) == "worktimer_2026-09_pdf.zip"
    archive = zipfile.ZipFile(io.BytesIO(response.content))
    assert archive.namelist() == ["Beta_2026-09.pdf", "Acme_2026-09.pdf", "Gamma_2026-09.pdf"]
    pd.testing.assert_frame_equal(
        rows, s.db.export_entries("2026-09", [s.build, s.support, s.ops, s.misc]))


@pytest.mark.postgres
def test_a_name_outside_ascii_downloads_under_its_own_name(monkeypatch, app_db, tmp_path,
                                                           frozen):
    client = _client(monkeypatch)
    db = _data_layer(1, tmp_path)
    db.insert_customer(UNICODE_NAME, "2026-01-01", 1000)
    db.insert_project(UNICODE_NAME, "Build")
    customer, project = _ids(db, UNICODE_NAME, "Build")
    db.insert_manual_time_row(customer, project, "2026-09-01 09:00", "2026-09-01 10:00")

    response = client.post("/api/exports/pdf",
                           json={"month": "2026-09", "project_ids": [project]})

    assert response.status_code == 200
    assert _file_name(response) == f"{UNICODE_NAME}_2026-09.pdf"
    assert response.headers["content-disposition"].startswith(
        'attachment; filename="__d_ _mega ____2026-09.pdf"; ')  # an ASCII stand-in


def test_the_attachment_header_keeps_quotes_and_backslashes_out():
    assert routes_exports.attachment('a"b\\c é.pdf') == (
        "attachment; filename=\"a_b_c _.pdf\"; filename*=UTF-8''a%22b%5Cc%20%C3%A9.pdf")


@pytest.mark.postgres
@pytest.mark.parametrize("path", ["/api/exports/excel", "/api/exports/pdf"])
def test_no_ticked_project_is_refused(seeded, monkeypatch, path):
    made = _spy(monkeypatch, "workbook_download", "pdf_download")

    response = seeded.client.post(path, json={"month": "2026-09", "project_ids": []})

    assert (response.status_code, response.json()) == (
        422, {"detail": "Tick at least one project"})
    assert made == []


@pytest.mark.postgres
@pytest.mark.parametrize("path", ["/api/exports/excel", "/api/exports/pdf"])
@pytest.mark.parametrize("month, project", [("2026-09", "idle"),    # no time at all
                                            ("2026-07", "build"),   # none that month
                                            ("2026-09", "missing")])  # no such project
def test_no_time_in_the_ticked_projects_is_refused(seeded, monkeypatch, caplog, path, month,
                                                   project):
    ids = {"idle": seeded.idle, "build": seeded.build, "missing": seeded.misc + 1000}
    made = _spy(monkeypatch, "workbook_download", "pdf_download")

    response = seeded.client.post(path, json={"month": month, "project_ids": [ids[project]]})

    assert (response.status_code, response.json()) == (
        422, {"detail": "No time in the ticked projects"})
    assert made == []
    assert not [r for r in caplog.records if r.levelno >= logging.ERROR]


@pytest.mark.postgres
@pytest.mark.parametrize("body", [
    {"month": "2026-9", "project_ids": [1]}, {"month": "2026-13", "project_ids": [1]},
    {"project_ids": [1]}, {"month": "2026-09"}, {"month": "2026-09", "project_ids": ["Build"]},
    {"month": "2026-09", "project_ids": [0]}, {"month": "2026-09", "project_ids": [2**31]},
])
def test_a_body_it_cannot_read_is_a_validation_error(seeded, caplog, body):
    response = seeded.client.post("/api/exports/excel", json=body)

    assert response.status_code == 422
    assert isinstance(response.json()["detail"], list)  # FastAPI's validation errors
    assert not [r for r in caplog.records if r.levelno >= logging.ERROR]  # not a failed build


@pytest.mark.postgres
@pytest.mark.parametrize("path, builder", [("/api/exports/excel", "workbook"),
                                           ("/api/exports/pdf", "customer_pdf")])
@pytest.mark.parametrize("error, shown", [(RuntimeError("no file today"), "no file today"),
                                          (ValueError(), "ValueError")])
def test_a_file_that_cannot_be_built_is_logged_and_answers_500(seeded, monkeypatch, caplog,
                                                               path, builder, error, shown):
    def broken(*_):
        raise error

    monkeypatch.setattr(exports, builder, broken)

    response = seeded.client.post(path, json={"month": "2026-09", "project_ids": [seeded.build]})

    assert (response.status_code, response.json()) == (
        500, {"detail": f"Could not build the export: {shown}"})
    assert "content-disposition" not in response.headers  # nothing downloads
    logged = [r for r in caplog.records if r.levelno == logging.ERROR]
    assert [(r.name, r.getMessage()) for r in logged] == [
        ("src.api.routes_exports", "Could not build the export")]
    assert logged[0].exc_info[1] is error  # with the traceback


# ── Each user's own, sign-in and the cross-site guard ───────────────────────


@pytest.mark.postgres
def test_another_users_projects_give_the_422_and_never_their_entries(monkeypatch, app_db,
                                                                    hosted, tmp_path, frozen):
    client = _client(monkeypatch)
    ones = _seed(_data_layer(1, tmp_path))
    ada = {ACCESS_HEADER: token(sub=ADA)}
    made = _spy(monkeypatch, "workbook_download")
    theirs = {"month": "2026-09", "project_ids": [ones.build, ones.ops, ones.support]}

    assert client.get("/api/exports/tree", headers=ada,
                      params={"month": "2026-09"}).json()["customers"] == []
    for path in ("/api/exports/excel", "/api/exports/pdf"):
        response = client.post(path, headers=ada, json=theirs)
        assert (response.status_code, response.json()) == (
            422, {"detail": "No time in the ticked projects"})
    assert made == []

    ada_key = client.get("/api/me", headers=ada).json()["user_key"]
    hers = _data_layer(ada_key, tmp_path)
    hers.insert_customer("Acme", "2026-01-01", 500, currency="EUR")  # the same name is hers too
    hers.insert_project("Acme", "Build")
    her_acme, her_build = _ids(hers, "Acme", "Build")
    hers.insert_manual_time_row(her_acme, her_build, "2026-09-10 09:00", "2026-09-10 10:00",
                                comment="Hers")

    tree = client.get("/api/exports/tree", headers=ada, params={"month": "2026-09"}).json()
    response = client.post("/api/exports/excel", headers=ada, json={
        "month": "2026-09", "project_ids": [her_build, ones.build, ones.ops]})

    assert tree["customers"] == [{"id": her_acme, "name": "Acme", "currency": "EUR",
                                  "projects": [{"id": her_build, "name": "Build",
                                                "hours": 1.0}]}]
    assert [m["value"] for m in tree["months"]] == ["2026-11", "2026-10", "2026-09"]  # her first
    assert response.status_code == 200
    [(rows, _, _)] = made
    assert rows[["customer", "project", "comment", "currency"]].to_dict("records") == [
        {"customer": "Acme", "project": "Build", "comment": "Hers", "currency": "EUR"}]


def test_every_export_route_needs_a_sign_in(monkeypatch, hosted):
    client = _client(monkeypatch)
    body = {"month": "2026-09", "project_ids": [1]}

    for response in (client.get("/api/exports/tree"),
                     client.get("/api/exports/tree", params={"month": "2026-09"}),
                     client.post("/api/exports/excel", json=body),
                     client.post("/api/exports/pdf", json=body)):
        assert response.status_code == 401
        assert response.json() == {"detail": "Not signed in"}


@pytest.mark.postgres
@pytest.mark.parametrize("path", ["/api/exports/excel", "/api/exports/pdf"])
@pytest.mark.parametrize("headers", CROSS_SITE, ids=["sec-fetch-site", "origin"])
def test_a_cross_site_export_is_refused(seeded, monkeypatch, path, headers):
    made = _spy(monkeypatch, "workbook_download", "pdf_download")
    body = {"month": "2026-09", "project_ids": [seeded.build]}

    refused = seeded.client.post(path, headers=headers, json=body)

    assert (refused.status_code, refused.json()) == (403, {"error": "cross-site request refused"})
    assert made == []
    # The same request from the app's own page gets its file.
    assert seeded.client.post(path, headers={"Sec-Fetch-Site": "same-origin"},
                              json=body).status_code == 200
