"""
Documentation Page (route: /info)

Renders the markdown files under docs/ (guide, shortcuts, changelog,
tracker contacts) as tabs, driven by the `info_page` section of config_ui.yml.
"""

from nicegui import ui
from ..core.app import AppCore
from ..ui.elements import toolbar, toolbar_group
from ..helpers import UI_STYLES
from pathlib import Path

DOCS_DIR = Path(__file__).resolve().parents[2] / "docs"

# ui.markdown's own extras, plus header ids, so the Guide's "#…" links (written
# for GitHub) land on their heading. markdown2's id is GitHub's (lower case,
# punctuation dropped, spaces as hyphens), except that it makes one hyphen of a
# run of them ("Board & Hierarchy": board-hierarchy, GitHub board--hierarchy),
# drops accents (å → a) and numbers a repeated heading from -2 (GitHub: -1).
# tests/test_info_docs.py fails a link to a heading where the two differ.
MARKDOWN_EXTRAS = ["fenced-code-blocks", "tables", "header-ids"]


def doc_file(key: str, section: dict) -> str:
    """The docs/ file a tab of config_ui.yml's `info_page` shows."""
    return section.get("meta", {}).get("file", f"{key}.md")


def read_doc(markdown_file: str) -> str:
    """docs/<markdown_file>'s text, or why it could not be read."""
    try:
        return (DOCS_DIR / markdown_file).read_text(encoding="utf-8")
    except Exception as e:
        return f"Error loading content: {e}"


async def info_page(tab: str = None):
    """Documentation page - renders the docs/ markdown files as tabs; `tab`
    (/info?tab=excel_import) opens one of them.

    Note: No @ui.page decorator - accessed via SPA sub_pages in root.py
    Direct access to /info is handled by redirect in root.py
    """

    # Get or create AppCore for this client
    core = await AppCore.get_or_initialize()

    info_page_config = core.ui_config.get("info_page", {})
    start_tab = tab if tab in info_page_config else next(iter(info_page_config))

    # ========================================================================
    # Toolbar Controls
    # ========================================================================
    def render_toolbar():
        """Render control panel - stable across data refreshes."""

        with toolbar(core.theme):
            with toolbar_group(core.theme, divider_after=True):
                ui.icon("menu_book", size="md").classes(f"text-{core.theme.get('accent')}")
                ui.label("Documentation").classes(UI_STYLES.get_layout_classes("page_title"))
            with (
                ui.tabs(value=start_tab)
                .props(
                    f'horizontal dense active-color="{core.theme.get("accent")}" indicator-color="{core.theme.get("accent")}"'
                )
                .classes(UI_STYLES.get_layout_classes("tab_label"))
            ) as main_tabs:
                for page_dict, page_section in info_page_config.items():
                    p_data = page_section.get("meta", {})
                    icon = p_data.get("icon", "warning")
                    label = p_data.get("friendly_name", page_dict)
                    ui.tab(page_dict, label=label, icon=icon)

        return main_tabs

    main_tabs = render_toolbar()

    def render_info_text(markdown_file: str):
        with ui.card().props("flat").classes("w-full h-full rounded-md overflow-hidden"):
            with ui.scroll_area().classes("w-full h-full"):
                with ui.column().classes("w-full p-4"):
                    ui.markdown(content=read_doc(markdown_file), extras=MARKDOWN_EXTRAS)

    with (
        ui.tab_panels(main_tabs, value=start_tab)
        .props("vertical")
        .classes("wt-page-content w-full")
        .style(
            "background: transparent;"
        )
    ):
        for page_dict, page_section in info_page_config.items():
            with ui.tab_panel(page_dict).classes("p-0 h-full"):
                render_info_text(doc_file(page_dict, page_section))
