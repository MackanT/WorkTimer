"""The Export drawer's routes (spec next-ui-build-4 D1, D11; ticket 02): a
month's customers and projects, and its Excel workbook and PDFs, built the
way NiceGUI's Export builds them (6.4.0, src/exports.py).

GET /api/exports/tree answers the months to pick (exports.month_options: the
current month back to the first entry's, newest first), the month answered
(last month on the user's calendar without one: clock.today_local(<the
user's zone>)) and that month's customers with their projects and hours
(export_tree): finished entries dated in the month, in the user's order.

POST /api/exports/excel and POST /api/exports/pdf answer the file of the
ticked projects' entries in the month (export_entries), as
exports.workbook_download / exports.pdf_download give it: its bytes as they
are, through http_safety.file_response, named in Content-Disposition. One
customer's PDF is a .pdf, several customers' a .zip. Nothing is written, so
there is no request id; the cross-site guard covers the POSTs all the same.

422 {"detail": "Tick at least one project"} without a project and 422
{"detail": "No time in the ticked projects"} when they have no entries in
the month. A file that cannot be built is logged with its traceback and
answers 500 {"detail": "Could not build the export: <error>"}, so nothing
downloads (6.4.0's D40). Row-level security scopes every read: another
user's project ids give no rows, so they get the second 422.
"""

import asyncio
import logging
import math
import re
from datetime import date
from typing import Annotated
from urllib.parse import quote

from fastapi import APIRouter, Query
from fastapi.responses import JSONResponse, Response

from .. import clock, exports
from ..http_safety import file_response
from .deps import ApiUser, CurrentUser
from .models import (
    ApiError,
    ExportCustomer,
    ExportFile,
    ExportMonth,
    ExportMonthOption,
    ExportProject,
    ExportTree,
)

NO_PROJECT = "Tick at least one project"
NO_TIME = "No time in the ticked projects"
NOT_BUILT = "Could not build the export"

logger = logging.getLogger(__name__)

router = APIRouter(tags=["exports"])

_FILE_RESPONSES = {
    200: {"content": {"application/octet-stream": {"schema": {"type": "string",
                                                              "format": "binary"}}},
          "description": "The file, named in Content-Disposition"},
    422: {"description": "No project ticked, no time in the ticked projects, or not a month"},
    500: {"model": ApiError, "description": "The file could not be built: nothing downloads"},
}


@router.get("/exports/tree", response_model=ExportTree)
async def export_tree(
    user: CurrentUser,
    month: Annotated[ExportMonth | None, Query(
        description="The month, YYYY-MM, on the user's calendar; last month without one")] = None,
) -> ExportTree:
    """The months to pick, and the month's customers with their projects and
    hours: those with finished entries dated in it, in the user's order."""
    today = clock.today_local(await user.timezone())
    month = month or exports.last_month(today)
    first = await user.call("get_first_entry_date")
    rows = await user.call("export_tree", month)
    options = exports.month_options(_first_day(first), today)
    return ExportTree(
        months=[ExportMonthOption(value=value, label=label) for value, label in options.items()],
        month=month, customers=_customers(rows))


@router.post("/exports/excel", response_class=Response, responses=_FILE_RESPONSES)
async def export_excel(user: CurrentUser, body: ExportFile) -> Response:
    """The owner's workbook of the ticked projects' entries in the month:
    every entry, and totals per customer and project with the bonus."""
    return await _export(user, body, exports.workbook_download)


@router.post("/exports/pdf", response_class=Response, responses=_FILE_RESPONSES)
async def export_pdf(user: CurrentUser, body: ExportFile) -> Response:
    """A PDF per customer of the ticked projects' entries in the month, to
    send them (no bonus): one customer's is a .pdf, several arrive as one
    .zip."""
    return await _export(user, body, exports.pdf_download)


async def _export(user: ApiUser, body: ExportFile, build) -> Response:
    """The file `build` (exports.workbook_download or exports.pdf_download)
    makes of the ticked entries, as NiceGUI's Export downloads it. Any error
    reading or building them is logged with its traceback and answers 500
    (D40)."""
    if not body.project_ids:
        return JSONResponse({"detail": NO_PROJECT}, status_code=422)
    try:
        rows = await user.call("export_entries", body.month, body.project_ids)
        if rows.empty:
            return JSONResponse({"detail": NO_TIME}, status_code=422)
        name, data, media_type = await asyncio.to_thread(build, rows, body.month)
    except Exception as e:
        logger.exception(NOT_BUILT)
        return JSONResponse({"detail": f"{NOT_BUILT}: {str(e) or type(e).__name__}"},
                            status_code=500)
    response = file_response(data, filename=name, content_type=media_type)
    response.headers["Content-Disposition"] = attachment(name)
    return response


def attachment(name: str) -> str:
    """A Content-Disposition that downloads the file as `name`: an ASCII
    stand-in for old browsers, and the name itself in UTF-8 (RFC 6266), which
    a browser takes first."""
    fallback = re.sub(r'[^\x20-\x7e]|["\\]', "_", name)
    return f"attachment; filename=\"{fallback}\"; filename*=UTF-8''{quote(name, safe='')}"


def _first_day(first) -> date | None:
    """The first entry's date from get_first_entry_date; None without one."""
    if first.empty:
        return None
    try:
        return date.fromisoformat(str(first.iloc[0]["min_date"]))
    except (ValueError, TypeError):
        return None


def _customers(rows) -> list[ExportCustomer]:
    """export_tree's rows, one per project, as each customer with its
    projects, in the rows' (the user's) order."""
    customers: dict[int, ExportCustomer] = {}
    for row in rows.itertuples(index=False):
        customer = customers.setdefault(int(row.customer_id), ExportCustomer(
            id=int(row.customer_id), name=str(row.customer_name), currency=str(row.currency),
            projects=[]))
        customer.projects.append(ExportProject(id=int(row.project_id), name=str(row.project_name),
                                               hours=_hours(row.hours)))
    return list(customers.values())


def _hours(value) -> float:
    """Hours as a float; 0 for a missing value."""
    if value is None:
        return 0.0
    value = float(value)
    return 0.0 if math.isnan(value) else value
