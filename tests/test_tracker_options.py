"""The stop dialog's tracker choices (src/tracker_options.py, spec
next-ui-build-1 B7): the tracker project and the Tracker-ID list the NiceGUI
dialog and the API both show, over the Demo tracker's made-up items (B8).

No database and no network: a TrackerEngine over a TrackerManager of Demo
connections, its items loaded as load_df loads them.
"""

import logging

import pandas as pd
import pytest

from src import tracker_options
from src.globals import TrackerEngine
from src.tracker_manager import TrackerManager
from src.trackers.demo import DATA_PLATFORM, WEBSHOP

_log = logging.getLogger("test_tracker_options")


@pytest.fixture
def engine(monkeypatch):
    """Two Demo customers: Shop on both projects (Webshop main), Solo on
    Webshop alone (a connection that links no other project)."""
    monkeypatch.setenv("WORKTIMER_DEMO", "1")
    rows = pd.DataFrame([
        {"customer_name": name, "integration_type": "demo", "pat_token": "demo",
         "org_url": "demo", "tracker_project": WEBSHOP}
        for name in ("Shop", "Solo")])
    manager = TrackerManager(rows, _log)
    manager.clients["Solo"].projects = [WEBSHOP]
    engine = TrackerEngine(query_engine=None, log_engine=_log)
    engine.manager = manager
    df = pd.concat([c.fetch_work_items() for c in manager.clients.values()], ignore_index=True)
    df["display_name"] = [f"{t}: {int(i)} - {n}" for t, i, n in
                          zip(df["type"], df["id"], df["title"])]
    df["state_category"] = engine._state_categories(df)
    engine.df = df
    return engine


def _ids(options) -> list:
    return [o.id for o in options]


# ── one tracker project ─────────────────────────────────────────────────────


def test_one_project_lists_every_open_item_newest_first(engine):
    choices = tracker_options.tracker_choices(engine, "Solo")

    assert (choices.projects, choices.project, choices.selected_id) == ([WEBSHOP], None, None)
    # Open: not started or in progress, never Resolved (107), Closed or Removed.
    assert _ids(choices.items) == [210, 209, 208, 207, 205, 204, 202, 201,
                                   113, 112, 111, 109, 108, 106, 105, 104, 103, 102, 101]
    assert not any(o.recommended for o in choices.items)
    assert choices.items[-1].label == "Epic: 101 - Checkout redesign"


def test_the_default_item_and_its_subtree_come_first_and_it_is_chosen(engine):
    choices = tracker_options.tracker_choices(engine, "Solo", default_id=102)

    # Feature 102, then its stories newest first (107 is resolved), then their tasks.
    assert _ids(choices.items)[:5] == [102, 106, 103, 105, 104]
    assert [o.recommended for o in choices.items[:6]] == [True] * 5 + [False]
    assert _ids(choices.items)[5:8] == [210, 209, 208]
    assert choices.selected_id == 102


@pytest.mark.parametrize("default", [0, None, "", float("nan"), "x"])
def test_no_default_item_recommends_and_chooses_nothing(engine, default):
    choices = tracker_options.tracker_choices(engine, "Solo", default_id=default)

    assert choices.selected_id is None and not any(o.recommended for o in choices.items)


def test_a_closed_default_item_is_not_chosen(engine):
    # Epic 115 and its whole subtree are closed: nothing to recommend.
    choices = tracker_options.tracker_choices(engine, "Solo", default_id=115)

    assert choices.selected_id is None
    assert _ids(choices.items)[0] == 210 and not any(o.recommended for o in choices.items)
    choices = tracker_options.tracker_choices(engine, "Solo", default_id=108)
    assert _ids(choices.items)[:2] == [108, 109] and choices.selected_id == 108


# ── several tracker projects ────────────────────────────────────────────────


def test_several_projects_list_the_main_ones_items(engine):
    choices = tracker_options.tracker_choices(engine, "Shop")

    assert (choices.projects, choices.project) == ([WEBSHOP, DATA_PLATFORM], WEBSHOP)
    assert _ids(choices.items) == [113, 112, 111, 109, 108, 106, 105, 104, 103, 102, 101]


def test_the_default_items_project_is_listed_first(engine):
    choices = tracker_options.tracker_choices(engine, "Shop", default_id=202)

    assert choices.project == DATA_PLATFORM and choices.selected_id == 202
    assert _ids(choices.items) == [202, 204, 210, 209, 208, 207, 205, 201]
    assert [o.recommended for o in choices.items] == [True, True] + [False] * 6


def test_another_project_lists_its_own_items_without_the_default(engine):
    choices = tracker_options.tracker_choices(engine, "Shop", default_id=202, project=WEBSHOP)

    assert choices.project == WEBSHOP and choices.selected_id is None
    assert _ids(choices.items)[0] == 113 and not any(o.recommended for o in choices.items)
    assert tracker_options.tracker_choices(
        engine, "Shop", default_id=202, project="Nowhere").project == DATA_PLATFORM


def test_item_options_answers_a_project_switch(engine):
    options = tracker_options.item_options(engine, "Shop", DATA_PLATFORM, default_id=103)

    assert _ids(options) == [210, 209, 208, 207, 205, 204, 202, 201]
    assert not any(o.recommended for o in options)


# ── before the first sync ───────────────────────────────────────────────────


def test_no_items_loaded_lists_none(engine):
    engine.df = None

    choices = tracker_options.tracker_choices(engine, "Shop", default_id=202)

    assert (choices.project, choices.items, choices.selected_id) == (None, [], None)
    assert choices.projects == [WEBSHOP, DATA_PLATFORM]


def test_another_customers_items_are_never_listed(engine):
    engine.df = engine.df[engine.df["customer_name"] == "Shop"]

    assert tracker_options.tracker_choices(engine, "Solo").items == []
    assert tracker_options.tracker_choices(engine, "Nobody").items == []


@pytest.mark.parametrize("value, expected", [(5, 5), ("12", 12), (0, None), (-3, None),
                                             (None, None), ("", None)])
def test_default_item(value, expected):
    assert tracker_options.default_item(value) == expected
