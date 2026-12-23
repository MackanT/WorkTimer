"""Settings → Help (spec next-ui-build-5 D9; ticket 04): the docs and About.

GET /api/help/docs lists config_ui.yml's `info_page`, the docs NiceGUI's
Documentation page shows, as [{key, label}] in its order: the Guide (info),
Excel import, Shortcuts, Changelog and Tracker Contacts. GET
/api/help/docs/{key} answers one with its Markdown, the file from docs/ as
written (the front end renders it); an unknown key is a 404. GET
/api/help/about answers the version and the prefilled GitHub links of Report
a bug and Request a feature (update_checker.github_issue_url). The owner's
update status stays GET /api/update.
"""

import asyncio
from pathlib import Path

from fastapi import APIRouter
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from .deps import ApiUser, CurrentUser
from .models import About, ApiError, HelpDoc, HelpDocText

DOCS_DIR = Path(__file__).resolve().parents[2] / "docs"
UNKNOWN_DOC = "No such document"

router = APIRouter(tags=["help"])


def _docs(user: ApiUser) -> dict[str, dict]:
    """config_ui.yml's info_page: each doc's key and its section."""
    page = user.config_loader.get_raw_dict("ui").get("info_page") or {}
    return {key: section for key, section in page.items() if isinstance(section, dict)}


def _label(key: str, section: dict) -> str:
    """A doc's name, as NiceGUI's Documentation tabs show it."""
    return (section.get("meta") or {}).get("friendly_name", key)


def _file(key: str, section: dict) -> Path | None:
    """The docs/ file a doc shows (meta.file, else <key>.md), as
    src/pages/info.py's doc_file; None for one outside docs/."""
    path = (DOCS_DIR / (section.get("meta") or {}).get("file", f"{key}.md")).resolve()
    return path if path.is_relative_to(DOCS_DIR) else None


@router.get("/help/docs", response_model=list[HelpDoc])
async def help_docs(user: CurrentUser) -> list[HelpDoc]:
    """The docs Help lists, in config_ui.yml's order."""
    return [HelpDoc(key=key, label=_label(key, section))
            for key, section in _docs(user).items()]


@router.get(
    "/help/docs/{key}",
    response_model=HelpDocText,
    responses={404: {"model": ApiError, "description": "Not one of the docs Help lists"}},
)
async def help_doc(user: CurrentUser, key: str) -> JSONResponse:
    """One doc and its Markdown, as written in docs/."""
    section = _docs(user).get(key)
    path = _file(key, section) if section is not None else None
    if path is None:
        return JSONResponse({"detail": UNKNOWN_DOC}, status_code=404)
    markdown = await asyncio.to_thread(path.read_text, encoding="utf-8")
    return JSONResponse(jsonable_encoder(
        HelpDocText(key=key, label=_label(key, section), markdown=markdown)))


@router.get("/help/about", response_model=About)
async def about(user: CurrentUser) -> About:
    """The version, and the GitHub links to report a bug or ask for a
    feature, each prefilled with it."""
    from ..services.update_checker import _current_version, github_issue_url

    return About(version=_current_version(), bug_url=github_issue_url("bug"),
                 feature_url=github_issue_url("feature"))
