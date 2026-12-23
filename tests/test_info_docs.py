"""The Documentation page's tabs name files that exist under docs/ — with the
exact case: the container's filesystem is case-sensitive, Windows' isn't — and
each doc's "#…" links land on a heading there (spec next-ui-build-5, D15
fault 9): the page renders the docs with header ids, and each linked one is
the id GitHub gives that heading, so the link works on GitHub too."""

import html
import re
from pathlib import Path

import pytest
import yaml
from nicegui.elements.markdown import prepare_content

from src.pages import info

ROOT = Path(__file__).resolve().parents[1]
INFO_PAGE = yaml.safe_load(
    (ROOT / "config" / "config_ui.yml").read_text(encoding="utf-8"))["info_page"]
DOCS = [info.doc_file(key, section) for key, section in INFO_PAGE.items()]

HEADING = re.compile(r'<h[1-6] id="([^"]+)">(.*?)</h[1-6]>', re.S)
ANCHOR_LINK = re.compile(r'href="#([^"]*)"')


def _rendered(name: str) -> str:
    """docs/<name> as the page renders it: ui.markdown(content,
    extras=info.MARKDOWN_EXTRAS) turns its content into this HTML."""
    return prepare_content(info.read_doc(name), " ".join(info.MARKDOWN_EXTRAS))


def _github_id(heading: str) -> str:
    """The id GitHub gives a heading (before a repeat's -1, -2, …): lower case,
    everything but letters, digits, "_", "-" and spaces dropped, and each space
    a hyphen."""
    return re.sub(r"[^\w\- ]", "", heading.lower()).replace(" ", "-")


def test_every_documentation_tab_names_an_existing_file():
    docs = {p.name for p in (ROOT / "docs").iterdir()}

    for key, section in INFO_PAGE.items():
        name = info.doc_file(key, section)
        assert name in docs, f"tab {key!r}: no docs/{name} (names are case-sensitive in the container)"


@pytest.mark.parametrize("name", DOCS)
def test_every_anchor_link_in_a_doc_has_its_heading(name):
    rendered = _rendered(name)
    headings = {hid: html.unescape(re.sub(r"<[^>]+>", "", inner))
                for hid, inner in HEADING.findall(rendered)}
    links = ANCHOR_LINK.findall(rendered)

    assert headings, f"docs/{name} rendered without header ids"
    missing = [link for link in links if link not in headings]
    assert not missing, f"docs/{name} links to headings it does not have: {missing}"
    not_githubs = {link: _github_id(headings[link]) for link in links
                   if _github_id(headings[link]) != link}
    assert not not_githubs, (
        f"docs/{name}: these links' headings get another id on GitHub: {not_githubs}")


def test_the_guide_links_to_its_own_headings():
    """So the test above checks real links, not none."""
    assert ANCHOR_LINK.findall(_rendered("guide.md"))
