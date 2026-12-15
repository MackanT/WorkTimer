"""Monthly exports (6.4.0, spec D26–D29, D40): one Excel workbook for the
owner and one PDF per customer to send them.

Both are built from the rows ``PgDatabase.export_entries`` returns, one per
completed time entry, in the user's customer and project order: date (ISO),
customer, project, work_item, comment, hours, rate, amount, currency, bonus.
The Export dialog's tree of customers and projects comes from
``PgDatabase.export_tree`` through ``export_nodes``, and its ticked projects
through ``ticked_projects``. There is no UI code here — the Reports page asks
the data layer for the rows and hands the bytes these functions return to
``ui.download`` — so another front end calls the same functions.

Money is never added across currencies (D28): totals are per project and per
customer, in the customer's own currency, and there is no grand total. The
PDFs are for the customer: no bonus, no invoice number, no VAT (D27). They
embed DejaVu Sans (assets/fonts, with its licence), so names outside Latin-1
print (D29); scripts DejaVu Sans has no glyphs for (CJK, emoji) do not. A
comment too tall for one row of the entry list goes on in continuation rows
under its entry (D40), so no row is taller than a page and nothing is cut.
"""

import io
import math
import re
import zipfile
from datetime import date, timedelta
from pathlib import Path

import pandas as pd
import xlsxwriter
from fpdf import FPDF, FontFace
from fpdf.enums import CellBordersLayout

FONT_PATH = Path(__file__).resolve().parents[1] / "assets" / "fonts" / "DejaVuSans.ttf"
_FONT = "DejaVuSans"

XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
PDF_TYPE = "application/pdf"
ZIP_TYPE = "application/zip"

# PgDatabase.export_entries' columns, in its order.
ENTRY_COLUMNS = ["date", "customer", "project", "work_item", "comment", "hours", "rate",
                 "amount", "currency", "bonus"]

_MONTH_NAMES = ("January", "February", "March", "April", "May", "June", "July", "August",
                "September", "October", "November", "December")


# ── months ──────────────────────────────────────────────────────────────────


def month_start(month: str) -> date:
    """The first day of `month` ("YYYY-MM"); ValueError for anything else."""
    if not isinstance(month, str) or not re.fullmatch(r"\d{4}-\d{2}", month):
        raise ValueError(f"'{month}' is not a month (use YYYY-MM)")
    return date.fromisoformat(f"{month}-01")


def month_end(month: str) -> date:
    """The last day of `month` ("YYYY-MM")."""
    first = month_start(month)
    return (first.replace(day=28) + timedelta(days=4)).replace(day=1) - timedelta(days=1)


def month_of(day: date) -> str:
    return f"{day.year:04d}-{day.month:02d}"


def last_month(today: date) -> str:
    """The month before `today`'s (the user's date) — the export's default."""
    return month_of(today.replace(day=1) - timedelta(days=1))


def month_label(month: str) -> str:
    """"2026-11" → "November 2026"."""
    first = month_start(month)
    return f"{_MONTH_NAMES[first.month - 1]} {first.year}"


def month_options(first_day: date | None, today: date) -> dict[str, str]:
    """The months to pick from, newest first ({"2026-11": "November 2026"}):
    `today`'s month back to the month of `first_day` (the user's first entry),
    and at least back to last month."""
    newest = today.replace(day=1)
    oldest = month_start(last_month(today))
    if first_day is not None and first_day.replace(day=1) < oldest:
        oldest = first_day.replace(day=1)
    options, day = {}, newest
    while day >= oldest:
        options[month_of(day)] = month_label(month_of(day))
        day = (day - timedelta(days=1)).replace(day=1)
    return options


# ── the dialog's tree ───────────────────────────────────────────────────────


def export_nodes(rows: pd.DataFrame) -> list[dict]:
    """The Export dialog's tree from PgDatabase.export_tree: a node per
    customer ("c<id>") holding its projects ("p<id>"), each labelled with
    its hours."""
    nodes: dict[int, dict] = {}
    for r in rows.to_dict("records"):
        customer = nodes.setdefault(int(r["customer_id"]), {
            "id": f"c{int(r['customer_id'])}", "label": str(r["customer_name"]), "children": []})
        customer["children"].append({
            "id": f"p{int(r['project_id'])}",
            "label": f"{r['project_name']} · {float(r['hours'] or 0):.2f} h"})
    return list(nodes.values())


def ticked_projects(keys) -> list[int]:
    """The project ids among the tree's ticked node keys."""
    return [int(k[1:]) for k in keys or [] if str(k).startswith("p") and str(k)[1:].isdigit()]


# ── totals ──────────────────────────────────────────────────────────────────


def _number(value) -> float:
    """A float for a numeric cell; 0 for a missing value."""
    if value is None:
        return 0.0
    value = float(value)
    return 0.0 if math.isnan(value) else value


def _text(value) -> str:
    """A string for a text cell; "" for a missing value."""
    if value is None or (not isinstance(value, str) and pd.isna(value)):
        return ""
    return str(value)


def totals(entries: pd.DataFrame) -> list[dict]:
    """Per customer, in the rows' order: {customer, currency, hours, amount,
    bonus, projects: [{project, hours, amount, bonus}]}, the projects in the
    rows' order too. Each customer's sums are in its own currency; nothing is
    added across customers."""
    customers: dict[str, dict] = {}
    for row in entries.to_dict("records"):
        name = _text(row["customer"])
        customer = customers.setdefault(name, {
            "customer": name, "currency": _text(row["currency"]),
            "hours": 0.0, "amount": 0.0, "bonus": 0.0, "projects": {}})
        project = customer["projects"].setdefault(_text(row["project"]), {
            "project": _text(row["project"]), "hours": 0.0, "amount": 0.0, "bonus": 0.0})
        for key in ("hours", "amount", "bonus"):
            value = _number(row[key])
            customer[key] += value
            project[key] += value
    out = []
    for customer in customers.values():
        projects = [_rounded(p) for p in customer["projects"].values()]
        out.append({**_rounded(customer), "projects": projects})
    return out


def _rounded(total: dict) -> dict:
    """`total` with hours to 4 decimals (as stored) and money to cents, so
    float sums don't show as 1499.9999999."""
    return {**total, "hours": round(total["hours"], 4), "amount": round(total["amount"], 2),
            "bonus": round(total["bonus"], 2)}


# ── Excel ───────────────────────────────────────────────────────────────────

ENTRY_HEADINGS = ["Date", "Customer", "Project", "Work item", "Comment", "Hours", "Rate",
                  "Amount", "Currency", "Bonus"]
TOTAL_HEADINGS = ["Customer", "Project", "Hours", "Amount", "Currency", "Bonus"]
TOTAL_LABEL = "Total"


def workbook_name(month: str) -> str:
    return f"worktimer_{month}.xlsx"


def workbook(entries: pd.DataFrame, month: str) -> bytes:
    """The owner's workbook (.xlsx): an "Entries" sheet with one row per entry
    and a "Totals" sheet with each customer's projects and then the
    customer's total, in its own currency. Values, not formulas."""
    buffer = io.BytesIO()
    book = xlsxwriter.Workbook(buffer, {
        "in_memory": True,
        # A comment starting with "=" or holding a URL stays plain text.
        "strings_to_formulas": False, "strings_to_urls": False, "strings_to_numbers": False,
    })
    book.set_properties({"title": f"WorkTimer — {month_label(month)}"})
    heading = book.add_format({"bold": True, "bottom": 1})
    formats = {
        "date": book.add_format({"num_format": "yyyy-mm-dd", "align": "left"}),
        "hours": book.add_format({"num_format": "0.00"}),
        "rate": book.add_format({"num_format": "#,##0"}),
        "money": book.add_format({"num_format": "#,##0.00"}),
    }
    bold = {
        "text": book.add_format({"bold": True, "top": 1}),
        "hours": book.add_format({"bold": True, "top": 1, "num_format": "0.00"}),
        "money": book.add_format({"bold": True, "top": 1, "num_format": "#,##0.00"}),
    }

    sheet = book.add_worksheet("Entries")
    sheet.write_row(0, 0, ENTRY_HEADINGS, heading)
    for r, row in enumerate(entries.to_dict("records"), start=1):
        day = row["date"]
        try:
            sheet.write_datetime(r, 0, date.fromisoformat(str(day)), formats["date"])
        except ValueError:
            sheet.write_string(r, 0, _text(day))
        for c, key in enumerate(("customer", "project", "work_item", "comment"), start=1):
            if _text(row[key]):
                sheet.write_string(r, c, _text(row[key]))  # an empty one stays empty
        sheet.write_number(r, 5, _number(row["hours"]), formats["hours"])
        sheet.write_number(r, 6, _number(row["rate"]), formats["rate"])
        sheet.write_number(r, 7, _number(row["amount"]), formats["money"])
        sheet.write_string(r, 8, _text(row["currency"]))
        sheet.write_number(r, 9, _number(row["bonus"]), formats["money"])
    for c, width in enumerate((11, 22, 22, 34, 48, 8, 9, 12, 9, 11)):
        sheet.set_column(c, c, width)
    sheet.freeze_panes(1, 0)
    sheet.autofilter(0, 0, max(len(entries), 1), len(ENTRY_HEADINGS) - 1)

    sheet = book.add_worksheet("Totals")
    sheet.write_row(0, 0, TOTAL_HEADINGS, heading)
    r = 1
    for customer in totals(entries):
        for project in customer["projects"]:
            sheet.write_string(r, 0, customer["customer"])
            sheet.write_string(r, 1, project["project"])
            sheet.write_number(r, 2, project["hours"], formats["hours"])
            sheet.write_number(r, 3, project["amount"], formats["money"])
            sheet.write_string(r, 4, customer["currency"])
            sheet.write_number(r, 5, project["bonus"], formats["money"])
            r += 1
        sheet.write_string(r, 0, customer["customer"], bold["text"])
        sheet.write_string(r, 1, TOTAL_LABEL, bold["text"])
        sheet.write_number(r, 2, customer["hours"], bold["hours"])
        sheet.write_number(r, 3, customer["amount"], bold["money"])
        sheet.write_string(r, 4, customer["currency"], bold["text"])
        sheet.write_number(r, 5, customer["bonus"], bold["money"])
        r += 1
    for c, width in enumerate((24, 24, 9, 13, 9, 12)):
        sheet.set_column(c, c, width)
    sheet.freeze_panes(1, 0)

    book.close()
    return buffer.getvalue()


def workbook_download(entries: pd.DataFrame, month: str) -> tuple[str, bytes, str]:
    """(file name, bytes, media type) to download: the owner's workbook."""
    return workbook_name(month), workbook(entries, month), XLSX_TYPE


# ── PDF ─────────────────────────────────────────────────────────────────────

PROJECT_HEADINGS = ["Project", "Hours", "Amount"]
PDF_ENTRY_HEADINGS = ["Date", "Project", "Work item", "Comment", "Hours", "Rate", "Amount"]

# The entry list: column widths in mm (the 180 between A4's 15 mm margins),
# font size, line height and cell padding (top and bottom, left and right).
_ENTRY_WIDTHS = (21, 27, 37, 50, 13, 13, 19)
_ENTRY_FONT_SIZE = 8.5
_ENTRY_LINE_HEIGHT = 4.5
_ENTRY_PADDING = (1, 1.5)
_COMMENT = PDF_ENTRY_HEADINGS.index("Comment")

# The most comment lines on one row of the entry list (D40): ten lines are
# 47 mm, a fifth of a page. fpdf2 never splits a row across pages, so a
# longer comment goes on in continuation rows under its entry.
COMMENT_LINES_PER_ROW = 10


def _hours(value: float) -> str:
    return f"{value:,.2f}".replace(",", " ")


def _money(value: float) -> str:
    return f"{value:,.2f}".replace(",", " ")


def _rate(value: float) -> str:
    return f"{value:,.0f}".replace(",", " ") if value == int(value) else _money(value)


class _Report(FPDF):
    """An A4 page with the customer and month in the footer."""

    def __init__(self, footer: str):
        super().__init__(orientation="P", unit="mm", format="A4")
        self._footer = footer

    def footer(self):
        self.set_y(-12)
        self.set_font(_FONT, size=8)
        self.set_text_color(110)
        self.cell(0, 5, self._footer, align="L")
        self.set_x(self.l_margin)
        self.cell(0, 5, f"Page {self.page_no()} of {{nb}}", align="R")


def customer_pdf(customer: str, entries: pd.DataFrame, month: str) -> bytes:
    """One customer's time report for `month`: its totals per project, then
    its entries. The amounts are in the customer's currency; nothing about
    bonus, no invoice number, no VAT. `entries` are that customer's rows."""
    label = month_label(month)
    [summary] = totals(entries) or [{"currency": "", "hours": 0.0, "amount": 0.0,
                                     "projects": []}]
    currency = summary["currency"]
    pdf = _Report(f"{customer} · {label}")
    pdf.set_title(f"{customer} — time report {label}")
    pdf.set_creator("WorkTimer")
    pdf.set_margins(15, 15, 15)
    pdf.set_auto_page_break(True, margin=18)
    pdf.add_font(_FONT, "", str(FONT_PATH))
    pdf.add_page()

    pdf.set_font(_FONT, size=18)
    pdf.multi_cell(0, 9, customer, new_x="LMARGIN", new_y="NEXT")
    pdf.set_font(_FONT, size=11)
    pdf.set_text_color(90)
    pdf.cell(0, 7, f"Time report · {label}", new_x="LMARGIN", new_y="NEXT")
    pdf.set_text_color(0)

    heading = FontFace(emphasis="", fill_color=225)  # the font has no bold
    total = FontFace(emphasis="", fill_color=242)
    pdf.set_draw_color(190)

    _section(pdf, "Totals per project")
    pdf.set_font(_FONT, size=10)
    with pdf.table(col_widths=(110, 30, 40), text_align=("LEFT", "RIGHT", "RIGHT"),
                   headings_style=heading, borders_layout="HORIZONTAL_LINES",
                   line_height=6, padding=(1, 2)) as table:
        table.row([PROJECT_HEADINGS[0], PROJECT_HEADINGS[1],
                   f"{PROJECT_HEADINGS[2]} ({currency})" if currency else PROJECT_HEADINGS[2]])
        for project in summary["projects"]:
            table.row([project["project"], _hours(project["hours"]),
                       _money(project["amount"])])
        table.row([TOTAL_LABEL, _hours(summary["hours"]), _money(summary["amount"])],
                  style=total)

    _section(pdf, "Entries")
    pdf.set_font(_FONT, size=_ENTRY_FONT_SIZE)
    records = entries.to_dict("records")
    with pdf.table(col_widths=_ENTRY_WIDTHS,
                   text_align=("LEFT", "LEFT", "LEFT", "LEFT", "RIGHT", "RIGHT", "RIGHT"),
                   headings_style=heading, borders_layout="HORIZONTAL_LINES",
                   line_height=_ENTRY_LINE_HEIGHT, padding=_ENTRY_PADDING,
                   v_align="TOP") as table:
        table.row(PDF_ENTRY_HEADINGS)
        for n, row in enumerate(records, start=1):
            first, *more = _comment_pieces(pdf, _text(row["comment"]))
            cells = [_text(row["date"]), _text(row["project"]), _text(row["work_item"]), first,
                     _hours(_number(row["hours"])), _rate(_number(row["rate"])),
                     _money(_number(row["amount"]))]
            if not more:
                table.row(cells)
                continue
            # No line between an entry and its continuation rows, so they read
            # as one entry; the last one closes it unless it ends the table.
            _bordered_row(table, cells, CellBordersLayout.TOP)
            for k, piece in enumerate(more, start=1):
                closes = k == len(more) and n < len(records)
                _bordered_row(table, [piece if c == _COMMENT else ""
                                      for c in range(len(PDF_ENTRY_HEADINGS))],
                              CellBordersLayout.BOTTOM if closes else CellBordersLayout.NONE)
    return bytes(pdf.output())


def _comment_pieces(pdf: FPDF, comment: str) -> list[str]:
    """`comment` in the pieces the entry list shows (D40): word-wrapped just
    as the table wraps it — fpdf2's own line breaking with the current font
    and the comment column's width and padding, which breaks a word too long
    for the column, such as a URL, between its characters — and at most
    COMMENT_LINES_PER_ROW lines a piece. The first piece goes on the entry's
    row, each further one on a continuation row under it."""
    if not comment:
        return [""]
    # The table spans the printable width, shared out as _ENTRY_WIDTHS.
    width = pdf.epw * _ENTRY_WIDTHS[_COMMENT] / sum(_ENTRY_WIDTHS)
    lines = pdf.multi_cell(width, _ENTRY_LINE_HEIGHT, comment, padding=_ENTRY_PADDING,
                           dry_run=True, output="LINES")
    return ["\n".join(lines[i:i + COMMENT_LINES_PER_ROW])
            for i in range(0, len(lines), COMMENT_LINES_PER_ROW)] or [""]


def _bordered_row(table, cells: list[str], border: CellBordersLayout) -> None:
    """A row of `cells` with `border` instead of the table's own lines."""
    row = table.row()
    for text in cells:
        row.cell(text, border=border)


def _section(pdf: FPDF, title: str) -> None:
    pdf.ln(6)
    pdf.set_font(_FONT, size=12)
    pdf.cell(0, 8, title, new_x="LMARGIN", new_y="NEXT")


def file_name(name: str) -> str:
    """`name` usable as a file name on any system: path and reserved
    characters become "_", letters outside ASCII stay."""
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", str(name)).strip(" .")
    return cleaned or "customer"


def customer_pdfs(entries: pd.DataFrame, month: str) -> list[tuple[str, bytes]]:
    """(file name, PDF) per customer in the rows, in their order."""
    out, used = [], set()
    for customer in dict.fromkeys(entries["customer"].map(_text)):
        rows = entries[entries["customer"].map(_text) == customer]
        name = base = f"{file_name(customer)}_{month}"
        n = 1
        while name.casefold() in used:  # two names that clean up the same
            n += 1
            name = f"{base} ({n})"
        used.add(name.casefold())
        out.append((f"{name}.pdf", customer_pdf(customer, rows, month)))
    return out


def zip_files(files: list[tuple[str, bytes]]) -> bytes:
    """`files` ((name, bytes)) in one zip."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in files:
            archive.writestr(name, data)
    return buffer.getvalue()


def pdf_download(entries: pd.DataFrame, month: str) -> tuple[str, bytes, str]:
    """(file name, bytes, media type) to download: the one customer's PDF,
    or the PDFs of several customers in one zip."""
    files = customer_pdfs(entries, month)
    if len(files) == 1:
        name, data = files[0]
        return name, data, PDF_TYPE
    return f"worktimer_{month}_pdf.zip", zip_files(files), ZIP_TYPE
