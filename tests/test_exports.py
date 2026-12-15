"""Exports (6.4.0, spec D26–D29, D40): Reports → Export gives, for a month on
the user's calendar and the ticked customers and projects, one Excel workbook
for the owner (entries and totals, with bonus) and one PDF per customer to
send them (no bonus, no invoice number, no VAT; several arrive as one zip).
Money is totalled per customer in its own currency, never across currencies.
The PDFs embed DejaVu Sans, so names outside Latin-1 print, and a comment too
tall for one row goes on in continuation rows under its entry. A file that
cannot be built is shown as a message, and nothing downloads.

The month and file tests need nothing else; the data-layer tests run on the
dev Postgres; the dialog tests run the app on a throwaway Postgres database
as user 1, like tests/test_long_timer.py.
"""

import io
import logging
import re
import xml.etree.ElementTree as ET
import zipfile
import zlib
from datetime import date, timedelta
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pandas as pd
import pytest

from src import exports

STOCKHOLM = ZoneInfo("Europe/Stockholm")
UNICODE_NAME = "Łódź Ωmega ООО"  # Polish, Greek and Cyrillic: none of it is Latin-1


# ── reading the files back ──────────────────────────────────────────────────

_NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
       "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships"}


def _column(ref: str) -> int:
    """"C7" → 2."""
    n = 0
    for ch in re.match(r"[A-Z]+", ref).group():
        n = n * 26 + ord(ch) - 64
    return n - 1


def _xlsx(data: bytes) -> dict[str, list[list]]:
    """{sheet name: rows of cell values}, sheets in workbook order: strings as
    str, numbers as float, empty cells None. A formula fails the test — the
    exports write values only."""
    with zipfile.ZipFile(io.BytesIO(data)) as book:
        shared = []
        if "xl/sharedStrings.xml" in book.namelist():
            for item in ET.fromstring(book.read("xl/sharedStrings.xml")).findall("m:si", _NS):
                shared.append("".join(t.text or "" for t in item.iter(f"{{{_NS['m']}}}t")))
        targets = {rel.get("Id"): rel.get("Target")
                   for rel in ET.fromstring(book.read("xl/_rels/workbook.xml.rels"))}
        sheets = {}
        for sheet in ET.fromstring(book.read("xl/workbook.xml")).find("m:sheets", _NS):
            target = targets[sheet.get(f"{{{_NS['r']}}}id")].removeprefix("/xl/")
            rows = []
            for row in ET.fromstring(book.read(f"xl/{target}")).find("m:sheetData", _NS):
                values = {}
                for cell in row:
                    assert cell.find("m:f", _NS) is None, f"formula in {cell.get('r')}"
                    value = cell.find("m:v", _NS)
                    if value is None:
                        continue
                    values[_column(cell.get("r"))] = (
                        shared[int(value.text)] if cell.get("t") == "s" else float(value.text))
                rows.append([values.get(i) for i in range(max(values) + 1)] if values else [])
            sheets[sheet.get("name")] = rows
    return sheets


def _literal_strings(stream: bytes) -> list[bytes]:
    """The string operands of each text-showing operator (Tj, TJ) in a PDF
    content stream, joined per operator."""
    escapes = {b"n": b"\n", b"r": b"\r", b"t": b"\t", b"b": b"\b", b"f": b"\f"}
    shown, current, i = [], [], 0
    while i < len(stream):
        if stream[i:i + 1] == b"(":
            depth, i, text = 1, i + 1, bytearray()
            while i < len(stream):
                ch = stream[i:i + 1]
                if ch == b"\\":
                    nxt = stream[i + 1:i + 2]
                    octal = re.match(rb"[0-7]{1,3}", stream[i + 1:i + 4])
                    if nxt in escapes:
                        text += escapes[nxt]
                        i += 2
                    elif octal:
                        text.append(int(octal.group(), 8) & 0xFF)
                        i += 1 + len(octal.group())
                    elif nxt in (b"\r", b"\n"):
                        i += 2
                    else:
                        text += nxt
                        i += 2
                    continue
                if ch == b"(":
                    depth += 1
                elif ch == b")":
                    depth -= 1
                    if depth == 0:
                        i += 1
                        break
                text += ch
                i += 1
            current.append(bytes(text))
            continue
        if stream[i:i + 2] in (b"Tj", b"TJ"):
            shown.append(b"".join(current))
            current = []
            i += 2
            continue
        i += 1
    return shown


def _pdf_text(data: bytes) -> str:
    """What a PDF from exports shows, a line per text operator: the content
    streams decompressed, each two-byte code mapped through the embedded
    font's ToUnicode map (fpdf2 writes a subset with codes of its own)."""
    streams = []
    for match in re.finditer(rb"stream\r?\n(.*?)\r?\nendstream", data, re.DOTALL):
        try:
            streams.append(zlib.decompress(match.group(1)))
        except zlib.error:
            streams.append(match.group(1))
    to_unicode = {}
    for stream in streams:
        for block in re.findall(rb"beginbfchar(.*?)endbfchar", stream, re.DOTALL):
            for code, text in re.findall(rb"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>", block):
                to_unicode[int(code, 16)] = bytes.fromhex(text.decode()).decode("utf-16-be")
    lines = []
    for stream in streams:
        if b"beginbfchar" in stream:
            continue
        for shown in _literal_strings(stream):
            codes = [int.from_bytes(shown[i:i + 2], "big") for i in range(0, len(shown) - 1, 2)]
            lines.append("".join(to_unicode.get(c, "�") for c in codes))
    return "\n".join(lines)


def _entries(rows: list[tuple]) -> pd.DataFrame:
    return pd.DataFrame(rows, columns=exports.ENTRY_COLUMNS)


# Two customers in two currencies; bonus figures no other number shares.
ENTRIES = _entries([
    ("2026-09-01", "Acme", "Build", "101 - Login flow", "Sign-in page", 2.0, 1000, 2000.0, "SEK",
     211.11),
    ("2026-09-15", "Acme", "Build", None, "=1+1 is not a formula", 1.5, 1000, 1500.0, "SEK",
     233.33),
    ("2026-09-02", "Acme", "Support", None, None, 0.75, 1000, 750.0, "SEK", 244.44),
    ("2026-09-03", "Beta", "Ops", "202", "Night shift", 3.0, 100, 300.0, "EUR", 255.55),
])
BONUS_FIGURES = ["211.11", "233.33", "244.44", "255.55", "444.44", "688.88"]  # + the sums


# ── months ──────────────────────────────────────────────────────────────────


def test_the_default_is_last_month():
    assert exports.last_month(date(2026, 12, 15)) == "2026-11"
    assert exports.last_month(date(2026, 1, 1)) == "2025-12"
    assert exports.last_month(date(2026, 3, 31)) == "2026-02"


def test_a_month_has_a_label_and_bounds():
    assert exports.month_label("2026-11") == "November 2026"
    assert (exports.month_start("2028-02"), exports.month_end("2028-02")) == (
        date(2028, 2, 1), date(2028, 2, 29))
    for bad in ("2026-9", "September", "2026-13", None):
        with pytest.raises(ValueError):
            exports.month_start(bad)


def test_the_months_to_pick_go_back_to_the_first_entry_newest_first():
    options = exports.month_options(date(2026, 8, 20), date(2026, 11, 3))
    assert list(options) == ["2026-11", "2026-10", "2026-09", "2026-08"]
    assert options["2026-08"] == "August 2026"
    # No entries yet, or only this month's: still last month to pick.
    assert list(exports.month_options(None, date(2026, 1, 3))) == ["2026-01", "2025-12"]
    assert list(exports.month_options(date(2026, 1, 2), date(2026, 1, 3))) == [
        "2026-01", "2025-12"]


# ── the data layer ──────────────────────────────────────────────────────────


def _ids(db, customer: str, project: str) -> tuple[int, int]:
    df = db.get_data_input_list()
    row = df[(df.customer_name == customer) & (df.project_name == project)].iloc[0]
    return int(row.customer_id), int(row.project_id)


@pytest.fixture
def seeded(db):
    """September 2026 on the user's (Stockholm) calendar, Beta before Acme in
    the user's order and Acme's Support before Build:

        Acme  Build    2.00 h  #101 (cached)   09-01 09:00
        Acme  Build    2.00 h                  09-30 23:00 → 10-01 01:00 (September's)
        Acme  Support  0.75 h                  09-02 13:00
        Beta  Ops      3.00 h  #202            09-03 09:00
        Gamma Misc     1.00 h                  09-04 (Gamma disabled since)

    Left out of September: Acme Build 08-31 22:00 and 10-01 00:30 (09-30
    22:30 UTC, but October for the user), a deleted entry, a running timer on
    Acme Support and Beta's Idle with no time."""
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
    return SimpleNamespace(db=db, build=build, support=support, ops=ops, idle=idle, misc=misc)


@pytest.mark.postgres
def test_the_tree_is_the_customers_and_projects_with_time_in_the_month(seeded):
    tree = seeded.db.export_tree("2026-09")

    assert list(tree.columns) == ["customer_id", "customer_name", "currency", "project_id",
                                  "project_name", "hours"]
    assert [tuple(r) for r in tree[["customer_name", "project_name", "currency"]].values] == [
        ("Beta", "Ops", "EUR"), ("Acme", "Support", "SEK"), ("Acme", "Build", "SEK"),
        ("Gamma", "Misc", "SEK")]
    assert tree["hours"].tolist() == [pytest.approx(h) for h in (3.0, 0.75, 4.0, 1.0)]
    assert tree["project_id"].tolist() == [seeded.ops, seeded.support, seeded.build, seeded.misc]

    october = seeded.db.export_tree("2026-10")
    assert october["hours"].tolist() == [pytest.approx(1.0)]  # 00:30 on 1 October, local
    assert seeded.db.export_tree("2027-01").empty


@pytest.mark.postgres
def test_the_entries_of_the_ticked_projects(seeded):
    rows = seeded.db.export_entries("2026-09", [seeded.build, seeded.ops])

    assert list(rows.columns) == exports.ENTRY_COLUMNS
    assert rows.drop(columns=["hours", "amount", "bonus"]).to_dict("records") == [
        {"date": "2026-09-03", "customer": "Beta", "project": "Ops", "work_item": "202",
         "comment": "Night shift", "rate": 100, "currency": "EUR"},
        {"date": "2026-09-01", "customer": "Acme", "project": "Build",
         "work_item": "101 - Login flow", "comment": "Sign-in page", "rate": 1000,
         "currency": "SEK"},
        {"date": "2026-09-30", "customer": "Acme", "project": "Build", "work_item": None,
         "comment": "Late", "rate": 1000, "currency": "SEK"},
    ]
    assert rows["hours"].tolist() == [pytest.approx(h) for h in (3.0, 2.0, 2.0)]
    assert rows["amount"].tolist() == [pytest.approx(a) for a in (300.0, 2000.0, 2000.0)]
    assert rows["bonus"].tolist() == [pytest.approx(b) for b in (30.0, 200.0, 200.0)]


@pytest.mark.postgres
def test_no_ticked_project_or_another_month_gives_no_entries(seeded):
    assert list(seeded.db.export_entries("2026-09", []).columns) == exports.ENTRY_COLUMNS
    assert seeded.db.export_entries("2026-09", []).empty
    assert seeded.db.export_entries("2026-09", [seeded.idle]).empty
    assert seeded.db.export_entries("2026-08", [seeded.build])["comment"].tolist() == ["August"]
    with pytest.raises(ValueError):
        seeded.db.export_tree("September")


# ── the workbook ────────────────────────────────────────────────────────────


def test_the_workbook_has_an_entries_and_a_totals_sheet():
    sheets = _xlsx(exports.workbook(ENTRIES, "2026-09"))

    assert list(sheets) == ["Entries", "Totals"]
    entries = sheets["Entries"]
    assert entries[0] == ["Date", "Customer", "Project", "Work item", "Comment", "Hours",
                          "Rate", "Amount", "Currency", "Bonus"]
    assert len(entries) == 1 + len(ENTRIES)
    assert entries[1] == [(date(2026, 9, 1) - date(1899, 12, 30)).days, "Acme", "Build",
                          "101 - Login flow", "Sign-in page", 2.0, 1000.0, 2000.0, "SEK",
                          211.11]
    assert entries[2][4] == "=1+1 is not a formula"  # text, not a formula (_xlsx checks)
    assert entries[3][3:5] == [None, None]  # no work item, no comment


def test_the_totals_are_per_project_and_per_customer_in_its_own_currency():
    totals = _xlsx(exports.workbook(ENTRIES, "2026-09"))["Totals"]

    assert totals == [
        ["Customer", "Project", "Hours", "Amount", "Currency", "Bonus"],
        ["Acme", "Build", 3.5, 3500.0, "SEK", 444.44],
        ["Acme", "Support", 0.75, 750.0, "SEK", 244.44],
        ["Acme", "Total", 4.25, 4250.0, "SEK", 688.88],
        ["Beta", "Ops", 3.0, 300.0, "EUR", 255.55],
        ["Beta", "Total", 3.0, 300.0, "EUR", 255.55],
    ]  # and no total across SEK and EUR


# ── the PDFs ────────────────────────────────────────────────────────────────


def test_one_pdf_per_customer_with_its_own_time_and_no_bonus():
    pdfs = exports.customer_pdfs(ENTRIES, "2026-09")

    assert [name for name, _ in pdfs] == ["Acme_2026-09.pdf", "Beta_2026-09.pdf"]
    acme, beta = (_pdf_text(data) for _, data in pdfs)
    assert all(data.startswith(b"%PDF") for _, data in pdfs)
    for line in ["Acme", "Time report · September 2026", "Totals per project", "Build",
                 "Support", "Amount (SEK)", "3 500.00", "4 250.00", "Total", "Entries",
                 "101 - Login flow", "Sign-in page", "2026-09-15", "1 000"]:
        assert line in acme.splitlines(), line
    assert "Acme · September 2026\nPage 1 of \n1" in acme  # the footer ({nb} on its own)
    assert "Beta" not in acme and "Night shift" not in acme
    assert {"Beta", "Ops", "Amount (EUR)", "300.00", "Night shift"} <= set(beta.splitlines())
    assert "Acme" not in beta
    for text in (acme, beta):
        assert "bonus" not in text.lower()
        assert not [figure for figure in BONUS_FIGURES if figure in text]
        assert "invoice" not in text.lower() and "vat" not in text.lower()


def test_several_customers_arrive_as_one_zip():
    name, data, media_type = exports.pdf_download(ENTRIES, "2026-09")

    assert (name, media_type) == ("worktimer_2026-09_pdf.zip", "application/zip")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        assert archive.namelist() == ["Acme_2026-09.pdf", "Beta_2026-09.pdf"]
        assert "Night shift" in _pdf_text(archive.read("Beta_2026-09.pdf"))


def test_one_customer_is_one_pdf():
    name, data, media_type = exports.pdf_download(ENTRIES[ENTRIES.customer == "Beta"], "2026-09")

    assert (name, media_type) == ("Beta_2026-09.pdf", "application/pdf")
    assert data.startswith(b"%PDF")


# Comments too tall for one row of the entry list (D40): 80 lines, 5,000
# characters of words, and a 5,000-character URL that no space breaks.
LONG_COMMENTS = {
    "80 lines": "\n".join(f"Step {n:02d} checked" for n in range(1, 81)),
    "5,000 characters": " ".join(f"word{n:04d}" for n in range(1, 557))[:5000],
    "a 5,000-character URL": ("https://example.com/" + "abcdefghijklmnopqrstuvwxyz" * 192)[:5000],
}


@pytest.fixture
def entry_list(monkeypatch):
    """The entry lists' rows as the PDFs build them (fpdf2's Table.row
    recorded): each row's cell texts, the headings first."""
    from fpdf.table import Table

    made, row = [], Table.row

    def recorded(self, *args, **kwargs):
        made.append(row(self, *args, **kwargs))
        return made[-1]

    monkeypatch.setattr(Table, "row", recorded)
    return lambda: [[cell.text for cell in r.cells] for r in made
                    if len(r.cells) == len(exports.PDF_ENTRY_HEADINGS)]


def _acme_with_comment(comment: str) -> pd.DataFrame:
    """Acme's ENTRIES with `comment` on the middle one (2026-09-15, Build)."""
    entries = ENTRIES[ENTRIES.customer == "Acme"].copy()
    entries.loc[entries.date == "2026-09-15", "comment"] = comment
    return entries


def _no_space(text: str) -> str:
    return re.sub(r"\s", "", text)


def _totals_part(lines: list[str]) -> list[str]:
    return lines[lines.index("Totals per project"):lines.index("Entries")]


@pytest.mark.parametrize("comment", LONG_COMMENTS.values(), ids=LONG_COMMENTS.keys())
def test_a_long_comment_goes_on_in_rows_under_its_entry(comment, entry_list):
    data = exports.customer_pdf("Acme", _acme_with_comment(comment), "2026-09")

    headings, first, entry, *more, last = entry_list()
    assert headings == exports.PDF_ENTRY_HEADINGS
    assert (first[0], last[0]) == ("2026-09-01", "2026-09-02")  # the entries around it
    assert entry[:3] == ["2026-09-15", "Build", ""]
    assert entry[4:] == ["1.50", "1 000", "1 500.00"]
    assert more and all(r[:3] + r[4:] == [""] * 6 for r in more)  # only the comment
    pieces = [entry[3]] + [r[3] for r in more]
    assert all(len(p.splitlines()) <= exports.COMMENT_LINES_PER_ROW for p in pieces)
    assert _no_space("".join(pieces)) == _no_space(comment)

    text = _pdf_text(data).splitlines()
    shown = [line for line in text if line.strip() and line in comment and not line.isdigit()]
    assert _no_space("".join(shown)) == _no_space(comment)  # printed whole, in order
    assert "Page 2 of " in text  # on more than one page
    short = _pdf_text(exports.customer_pdf("Acme", _acme_with_comment("Short"), "2026-09"))
    assert _totals_part(text) == _totals_part(short.splitlines())  # the same totals


def test_a_normal_comment_stays_on_its_entrys_row(entry_list):
    comment = ("Went through the login flow with the team.\nFixed two bugs; the third "
               "needs a decision from the product owner.")
    data = exports.customer_pdf("Acme", _acme_with_comment(comment), "2026-09")

    rows = entry_list()
    assert [r[0] for r in rows[1:]] == ["2026-09-01", "2026-09-15", "2026-09-02"]  # a row each
    assert len(rows[2][3].splitlines()) > 2  # wrapped, and still one row
    assert _no_space(rows[2][3]) == _no_space(comment)
    assert _no_space(comment) in _no_space(_pdf_text(data))


def test_a_name_outside_latin_1_prints(caplog):
    entries = _entries([("2026-09-01", UNICODE_NAME, "Ärende Ωμέγα", None, "Встреча", 1.0, 900,
                         900.0, "PLN", 90.0)])

    with caplog.at_level(logging.WARNING):
        name, data, media_type = exports.pdf_download(entries, "2026-09")

    assert (name, media_type) == (f"{UNICODE_NAME}_2026-09.pdf", "application/pdf")
    text = _pdf_text(data).splitlines()
    assert {UNICODE_NAME, "Ärende Ωμέγα", "Встреча", "Amount (PLN)"} <= set(text)
    assert f"{UNICODE_NAME} · September 2026" in text  # the footer
    assert not [r for r in caplog.records if "missing" in r.getMessage()]  # every glyph there
    assert _xlsx(exports.workbook(entries, "2026-09"))["Totals"][1][0] == UNICODE_NAME


def test_file_names_stay_usable():
    assert exports.file_name('A/B: "C"?') == "A_B_ _C__"
    assert exports.file_name(" .. ") == "customer"
    two = _entries([("2026-09-01", "A/B", "X", None, None, 1.0, 1, 1.0, "SEK", 0.0),
                    ("2026-09-01", "A:B", "X", None, None, 1.0, 1, 1.0, "SEK", 0.0)])
    assert [n for n, _ in exports.customer_pdfs(two, "2026-09")] == [
        "A_B_2026-09.pdf", "A_B_2026-09 (2).pdf"]


def test_the_font_ships_with_its_licence(project_root):
    fonts = project_root / "assets" / "fonts"
    assert exports.FONT_PATH == fonts / "DejaVuSans.ttf" and exports.FONT_PATH.is_file()
    assert "Bitstream Vera" in (fonts / "DejaVuSans-LICENSE.txt").read_text("utf-8")


# ── the dialog's tree ───────────────────────────────────────────────────────


def test_the_tree_nodes_hold_each_customers_projects():
    rows = pd.DataFrame([
        {"customer_id": 2, "customer_name": "Beta", "currency": "EUR", "project_id": 7,
         "project_name": "Ops", "hours": 3.0},
        {"customer_id": 1, "customer_name": "Acme", "currency": "SEK", "project_id": 4,
         "project_name": "Support", "hours": 0.75},
        {"customer_id": 1, "customer_name": "Acme", "currency": "SEK", "project_id": 3,
         "project_name": "Build", "hours": 4.0},
    ])

    assert exports.export_nodes(rows) == [
        {"id": "c2", "label": "Beta", "children": [{"id": "p7", "label": "Ops · 3.00 h"}]},
        {"id": "c1", "label": "Acme", "children": [{"id": "p4", "label": "Support · 0.75 h"},
                                                   {"id": "p3", "label": "Build · 4.00 h"}]},
    ]
    assert exports.ticked_projects(["c1", "p4", "p3", "pX"]) == [4, 3]
    assert exports.ticked_projects(None) == []


# ── on a page ───────────────────────────────────────────────────────────────


def on_a_page(test):
    """A page test: the app on a simulated browser (NiceGUI's user fixture)."""
    from src.pages import root

    for mark in (pytest.mark.module_under_test(root), pytest.mark.asyncio(loop_scope="module"),
                 pytest.mark.postgres):
        test = mark(test)
    return test


def _last_month_day(day: int) -> date:
    """`day` of last month on the user's (Stockholm) calendar."""
    from src import clock

    return exports.month_start(exports.last_month(clock.today_local(STOCKHOLM))).replace(day=day)


@pytest.fixture(scope="module")
def app_url(pg_schema_db_module, pg_logins, tmp_path_factory):
    """The app role's URL for a database where last month has Acme's Build
    and Support (SEK) and the Unicode-named customer's Audit (EUR), and the
    month before it Beta's Ops; the app's shared connection pool is closed
    when the module is done."""
    pytest.importorskip("psycopg")
    from psycopg.conninfo import make_conninfo

    from src import globals as wt_globals
    from src.pg_connection import PgConfig, Pools
    from src.pg_database import PgDatabase

    url = make_conninfo(pg_schema_db_module, user="worktimer_app",
                        password=pg_logins["worktimer_app"])
    pools = Pools(PgConfig(url), max_size=1)
    db = PgDatabase(pools, logging.getLogger("exports.seed"),
                    secrets_dir=str(tmp_path_factory.mktemp("seed")))
    db.insert_customer("Acme", "2020-01-01", 1000)
    db.insert_customer(UNICODE_NAME, "2020-01-01", 100, currency="EUR")
    db.insert_customer("Beta", "2020-01-01", 800)
    day = _last_month_day(10)
    before = day.replace(day=1) - timedelta(days=5)
    for customer, project, when in [("Acme", "Build", day), ("Acme", "Support", day),
                                    (UNICODE_NAME, "Audit", day), ("Beta", "Ops", before)]:
        db.insert_project(customer, project)
        db.insert_manual_time_row(*_ids(db, customer, project), f"{when} 09:00",
                                  f"{when} 11:00", comment=f"{project} work")
    pools.close()
    yield url
    for key in [k for k in wt_globals._shared_databases if isinstance(k, tuple) and k[0] == url]:
        wt_globals._shared_databases.pop(key)
    if url in wt_globals._shared_pools:
        wt_globals._shared_pools.pop(url).close()


@pytest.fixture
def app_on_pg(app_url, tmp_path, tmp_path_factory, monkeypatch):
    """The app on that database, offline, as user 1, its settings folder a
    temporary one. Listed before `user`, so it runs before NiceGUI's fixtures
    reset storage."""
    from nicegui.storage import Storage

    from _smoke import REAL_STORAGE
    from src.core import app as core_app
    from src.services import update_checker

    assert Storage.path.resolve() != REAL_STORAGE
    settings = tmp_path / "settings"
    settings.mkdir()
    monkeypatch.setenv("DATABASE_URL", app_url)
    monkeypatch.setenv("DB_NAME", str(tmp_path_factory.mktemp("data") / "worktimer.db"))
    monkeypatch.setenv("WORKTIMER_SETTINGS_DIR", str(settings))
    monkeypatch.setattr(core_app, "_config_loaders", {})
    monkeypatch.setattr(update_checker, "_fetch_latest_blocking", update_checker._current_version)

    async def offline(self):
        return False

    monkeypatch.setattr(core_app.AppCore, "_check_internet", offline)


async def _open_the_export_dialog(user):
    """Reports → Export, once the month's tree is built: (the month select,
    the tree, the dialog's buttons by their text)."""
    import asyncio

    from nicegui import ui

    from _smoke import page_built

    user.javascript_rules[re.compile(r".*resolvedOptions\(\)\.timeZone")] = lambda _: None
    await user.open("/reports")
    await page_built()
    user.find(kind=ui.button, content="Export").click()
    await user.should_see("Export a month", retries=50)

    def element(kind, test=lambda e: True):
        found = [e for e in user.client.elements.values() if isinstance(e, kind) and test(e)]
        assert len(found) == 1, (kind, len(found))
        return found[0]

    for _ in range(100):  # the tree is built after the month's rows are read
        if [e for e in user.client.elements.values() if isinstance(e, ui.tree)]:
            break
        await asyncio.sleep(0.05)
    month = element(ui.select, lambda e: e.props.get("label") == "Month")
    tree = element(ui.tree)
    card = next(a for a in tree.ancestors() if isinstance(a, ui.card))
    return month, tree, {e.text: e for e in card.descendants() if isinstance(e, ui.button)}


@on_a_page
async def test_the_export_dialog_downloads_a_workbook_and_the_pdfs(app_on_pg, user):
    import asyncio

    from nicegui import ui
    from nicegui.testing.user_interaction import UserInteraction

    month, tree, buttons = await _open_the_export_dialog(user)
    assert month.value == exports.month_of(_last_month_day(1))  # last month by default
    nodes = tree.props["nodes"]
    assert [(c["label"], [p["label"] for p in c["children"]]) for c in nodes] == [
        ("Acme", ["Build · 2.00 h", "Support · 2.00 h"]),
        (UNICODE_NAME, ["Audit · 2.00 h"]),
    ]  # Beta's time is the month before
    projects = {p["label"].split(" · ")[0]: p["id"] for c in nodes for p in c["children"]}
    assert sorted(tree.props["ticked"]) == sorted(projects.values())  # all ticked

    UserInteraction(user, {buttons["Excel"]}, None).click()
    workbook = _xlsx((await user.download.next(timeout=20)).content)
    assert [row[:2] for row in workbook["Totals"][1:]] == [
        ["Acme", "Build"], ["Acme", "Support"], ["Acme", "Total"],
        [UNICODE_NAME, "Audit"], [UNICODE_NAME, "Total"]]

    UserInteraction(user, {buttons["PDF"]}, None).click()
    archive = (await user.download.next(timeout=20)).content
    with zipfile.ZipFile(io.BytesIO(archive)) as pdfs:
        month_text = month.value
        assert pdfs.namelist() == [f"Acme_{month_text}.pdf", f"{UNICODE_NAME}_{month_text}.pdf"]

    with user.client:  # only Acme's Build: one PDF
        tree.untick([projects["Support"], projects["Audit"]])
    UserInteraction(user, {buttons["PDF"]}, None).click()
    single = (await user.download.next(timeout=20)).content
    text = _pdf_text(single).splitlines()
    assert single.startswith(b"%PDF") and "Build work" in text and "Support work" not in text

    UserInteraction(user, {buttons["Close"]}, None).click()
    for _ in range(50):
        if not [e for e in user.client.elements.values() if isinstance(e, ui.tree)]:
            break
        await asyncio.sleep(0.05)
    assert not [e for e in user.client.elements.values() if isinstance(e, ui.tree)]


@on_a_page
async def test_a_file_that_cannot_be_built_is_shown_and_nothing_downloads(
        app_on_pg, user, monkeypatch, caplog):
    from logging.handlers import BufferingHandler

    from nicegui.testing.user_interaction import UserInteraction
    from nicegui.testing.user_notify import UserNotify

    kinds = {}

    def notify(self, message, **kwargs):  # NiceGUI's keeps only the message
        self.messages.append(message)
        kinds[message] = kwargs.get("type")

    monkeypatch.setattr(UserNotify, "__call__", notify)
    _, _, buttons = await _open_the_export_dialog(user)
    # core.logger does not propagate, so its records are read from a handler
    # of its own (caplog has them only when the logger existed before the test).
    logger, records = logging.getLogger("AppCore.user1"), BufferingHandler(1000)
    logger.addHandler(records)
    try:
        for builder, button in [("workbook", "Excel"), ("customer_pdf", "PDF")]:
            def broken(*_, builder=builder):
                raise RuntimeError(f"no {builder} today")

            monkeypatch.setattr(exports, builder, broken)
            UserInteraction(user, {buttons[button]}, None).click()
            message = f"Could not build the export: no {builder} today"
            await user.should_see(message, retries=50)
            assert kinds[message] == "negative"
        with pytest.raises(TimeoutError):
            await user.download.next(timeout=0.5)
    finally:
        logger.removeHandler(records)

    assert user.download.http_responses == []
    logged = [r for r in records.buffer if r.getMessage() == "Could not build the export"]
    assert [str(r.exc_info[1]) for r in logged] == [  # with the traceback
        "no workbook today", "no customer_pdf today"]
    # Expected: NiceGUI's `user` fixture fails a test that leaves ERROR records.
    caplog.records[:] = [r for r in caplog.records if r not in logged]
