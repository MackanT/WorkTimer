"""The Demo tracker (src/trackers/demo.py, spec next-ui-build-1 B8): made-up
work items over two processes, in memory, only while WORKTIMER_DEMO=1. And
what build 8 taught it (spec next-ui-build-8 D1): images, a seeded one, the
Webshop's branches, the tags an add sends, and a refused initial column."""

import logging

import pandas as pd
import pytest

from src.trackers import process as proc
from src.trackers.base import WORK_ITEM_COLUMNS
from src.trackers.demo import (
    DATA_PLATFORM, DONE_HALF, HELPDESK, SEEDED_IMAGE, SEEDED_IMAGE_ITEM, SEEDED_IMAGE_URL, WEBSHOP,
    DemoProvider,
)
from src.trackers.registry import available_providers, create_provider_for_row, get_provider_class
from src.tracker_manager import TrackerManager

_log = logging.getLogger("test_demo_tracker")


def _row(**over):
    """A customers row of a demo tracker: no token, no organisation."""
    return {"customer_name": "Demo Customer", "integration_type": "demo", "pat_token": None,
            "org_url": None, "tracker_project": None, **over}


@pytest.fixture
def demo_on(monkeypatch):
    monkeypatch.setenv("WORKTIMER_DEMO", "1")


@pytest.fixture
def provider(demo_on):
    p = create_provider_for_row(_row(), _log)
    p.connect()
    return p


def _items(p) -> pd.DataFrame:
    return p.fetch_work_items()


# ── the gate ────────────────────────────────────────────────────────────────

def test_with_the_variable_the_demo_provider_exists(demo_on):
    assert get_provider_class("demo") is DemoProvider
    assert "demo" in available_providers()
    assert isinstance(create_provider_for_row(_row(), _log), DemoProvider)


@pytest.mark.parametrize("value", [None, "", "0", "true", "yes", "11"])
def test_without_the_variable_it_does_not_exist(monkeypatch, value):
    # The module is imported here already: imported or not, the gate decides.
    if value is None:
        monkeypatch.delenv("WORKTIMER_DEMO", raising=False)
    else:
        monkeypatch.setenv("WORKTIMER_DEMO", value)

    assert get_provider_class("demo") is None
    assert "demo" not in available_providers()
    assert create_provider_for_row(_row(), _log) is None


# ── the item set ────────────────────────────────────────────────────────────

def test_about_thirty_made_up_items_over_two_projects(provider):
    df = _items(provider)

    assert list(df.columns) == WORK_ITEM_COLUMNS
    assert 25 <= len(df) <= 35 and df["id"].is_unique
    assert set(df["project"]) == {WEBSHOP, DATA_PLATFORM}
    assert set(df["customer_name"]) == {"Demo Customer"}
    assert df["title"].str.len().gt(0).all() and df["changed_date"].str.len().gt(0).all()
    # Two stories sit in Active's Done half (spec next-ui-build-7 D1; test_demo_helpdesk.py).
    assert sorted(df.loc[df["board_column_done"] == 1, "id"]) == sorted(DONE_HALF)
    assert set(df["board_column_done"]) == {0, 1}


def test_every_parent_is_on_the_level_above_in_the_same_project(provider):
    df = _items(provider).set_index("id")

    for wid, item in df.iterrows():
        process = provider.process(item["project"])
        levels = [lv.types for lv in process.levels]
        level = next(i for i, types in enumerate(levels) if item["type"] in types)
        if level == 0:
            assert pd.isna(item["parent_id"]), wid
            continue
        parent = df.loc[int(item["parent_id"])]
        assert parent["project"] == item["project"], wid
        assert parent["type"] in levels[level - 1], wid


def test_both_processes_have_their_own_levels(provider):
    agile, basic = provider.process(WEBSHOP), provider.process(DATA_PLATFORM)

    assert agile.types == ("Epic", "Feature", "User Story") and agile.task_types == ("Task",)
    assert basic.types == ("Epic", "Issue") and basic.task_types == ("Task",)
    assert (agile.working_type, basic.working_type) == ("User Story", "Issue")
    df = _items(provider)
    for project, process in ((WEBSHOP, agile), (DATA_PLATFORM, basic)):
        in_project = df[df["project"] == project]
        assert set(in_project["type"]) == set(process.types + process.task_types)


def test_items_spread_over_each_process_states_and_categories(provider):
    df = _items(provider)

    for project in (WEBSHOP, DATA_PLATFORM):
        process = provider.process(project)
        rows = df[df["project"] == project]
        for wtype, state in zip(rows["type"], rows["state"]):
            assert state in process.states[wtype], (project, wtype, state)
        categories = [process.category(t, s) for t, s in zip(rows["type"], rows["state"])]
        assert {proc.PROPOSED, proc.IN_PROGRESS, proc.COMPLETED} <= set(categories)
        assert rows["state"].nunique() >= 3
    done = [proc.is_closed(provider.process(p).category(t, s))
            for p, t, s in zip(df["project"], df["type"], df["state"])]
    assert 0 < sum(done) < len(df) / 2  # a few done


def test_the_boards_columns_follow_each_process(provider):
    assert provider.get_board_columns_via_team_autodetect("Stories", WEBSHOP) == (
        True, ["New", "Active", "Resolved", "Closed"])
    assert provider.get_board_columns_via_team_autodetect("Issues", DATA_PLATFORM) == (
        True, ["To Do", "Doing", "Done"])
    assert provider.get_board_columns_via_team_autodetect("Tasks", WEBSHOP)[0] is False
    assert provider.get_board_columns_via_team_autodetect("Issues", WEBSHOP)[0] is False

    df = _items(provider)
    tasks = df["type"] == "Task"
    assert (df.loc[tasks, "board_column"] == "").all()
    on_board = df[~tasks & (df["state"] != "Removed")]
    assert (on_board["board_column"] == on_board["state"]).all()


def test_the_configured_project_comes_first(demo_on):
    p = create_provider_for_row(_row(tracker_project=DATA_PLATFORM), _log)
    p.connect()

    assert p.projects == [DATA_PLATFORM, WEBSHOP] and p.project_name == DATA_PLATFORM
    assert p.process().working_type == "Issue"
    assert p.project_for(101) == WEBSHOP


# ── changes stay in memory ──────────────────────────────────────────────────

def test_a_comment_round_trip(provider):
    assert provider.get_work_item_comments(103) == (True, [])

    assert provider.add_comment_to_work_item(103, "First")[0] is True
    assert provider.add_comment_to_work_item(103, "Second\nline")[0] is True

    ok, comments = provider.get_work_item_comments(103)
    assert ok and [c["text"] for c in comments] == ["Second\nline", "First"]
    assert all(c["author"] and c["date"] for c in comments)
    assert provider.add_comment_to_work_item(999, "Nobody")[0] is False
    assert provider.get_work_item_comments(999)[0] is False


def test_field_updates_change_the_item_and_a_sync_picks_them_up(provider):
    before = _items(provider)
    watermark = before["changed_date"].max()[:19]  # as get_devops_watermarks gives it

    ok, _ = provider.update_work_item_fields(205, {
        "System.State": "Doing", "System.AssignedTo": "Sam Demo",
        "Microsoft.VSTS.Common.Priority": 1, "System.Tags": ""})

    assert ok
    item = _items(provider).set_index("id").loc[205]
    assert (item["state"], item["board_column"], item["assigned_to"], item["priority"]) == (
        "Doing", "Doing", "Sam Demo", 1)
    changed = provider.fetch_work_items(min_id=int(before["id"].max()),
                                        min_changed_date=watermark)
    assert changed["id"].tolist() == [205]
    ok, _, _, live = provider.get_work_item_description(205)
    assert ok and live["state"] == "Doing"


def test_an_update_the_tracker_cannot_take_is_refused(provider):
    assert provider.update_work_item_fields(205, {"System.State": "Active"})[0] is False
    assert provider.update_work_item_fields(205, {"Custom.Field": "x"})[0] is False
    assert provider.update_work_item_fields(999, {"System.Title": "x"})[0] is False
    assert _items(provider).set_index("id").loc[205, "state"] == "To Do"


def test_a_board_move_sets_the_column_and_the_state(provider):
    assert provider.set_board_column(106, "Active")[0] is True
    item = _items(provider).set_index("id").loc[106]
    assert (item["board_column"], item["state"]) == ("Active", "Active")

    assert provider.set_board_column(106, "Doing")[0] is False  # a Basic column
    assert provider.set_board_column(104, "Closed")[0] is False  # a task: no board


def test_a_new_item_gets_the_next_id_in_its_project(provider):
    ok, msg = provider.create_item("Issue", "Made-up issue", parent=207, project=DATA_PLATFORM,
                                   additional_fields={"System.State": "To Do"})

    assert ok and msg == "Created Issue with ID 213"
    item = _items(provider).set_index("id").loc[213]
    assert (item["project"], item["type"], item["parent_id"], item["board_column"]) == (
        DATA_PLATFORM, "Issue", 207, "To Do")
    assert provider.create_item("Feature", "x", project=DATA_PLATFORM)[0] is False


def test_each_provider_starts_from_the_made_up_items(provider):
    provider.set_board_column(106, "Active")
    fresh = create_provider_for_row(_row(), _log)
    fresh.connect()

    assert _items(fresh).set_index("id").loc[106, "state"] == "New"


# ── through the manager and the engine ──────────────────────────────────────

def test_a_demo_customer_connects_through_the_manager(demo_on):
    mgr = TrackerManager(pd.DataFrame([_row()]), _log)

    assert list(mgr.clients) == ["Demo Customer"]
    assert mgr.projects("Demo Customer") == [WEBSHOP, DATA_PLATFORM]
    assert mgr.get_available_projects() == {"Demo Customer": [WEBSHOP, DATA_PLATFORM]}
    status, df, failed = mgr.get_epics_feature_df()
    assert status and not failed
    assert list(df.columns) == WORK_ITEM_COLUMNS and len(df) == len(_items(mgr.clients[
        "Demo Customer"]))

    assert mgr.save_comment("Demo Customer", "Stored from the stop dialog", 202)[0] is True
    ok, comments = mgr.get_comments("Demo Customer", 202)
    assert ok and comments[0]["text"] == "Stored from the stop dialog"


def test_without_the_variable_the_manager_skips_a_demo_customer(monkeypatch):
    monkeypatch.delenv("WORKTIMER_DEMO", raising=False)

    assert TrackerManager(pd.DataFrame([_row()]), _log).clients == {}


def test_the_engine_answers_per_demo_project(provider):
    from src.globals import TrackerEngine

    manager = TrackerManager.__new__(TrackerManager)
    manager.clients, manager.log = {"Demo Customer": provider}, _log
    engine = TrackerEngine.__new__(TrackerEngine)
    engine.manager, engine.log, engine.df = manager, _log, None

    assert engine.provider_label("Demo Customer") == "Demo"
    assert engine.type_hierarchy("Demo Customer") == ("Epic", "Feature", "User Story")
    assert engine.type_hierarchy("Demo Customer", DATA_PLATFORM) == ("Epic", "Issue")
    assert engine.preferred_type("Demo Customer", DATA_PLATFORM) == "Issue"
    assert engine.state_options("Demo Customer", DATA_PLATFORM, "Task") == [
        "To Do", "Doing", "Done"]
    assert [key for key, _, _ in engine.boards()] == [
        f"Demo Customer · {WEBSHOP}", f"Demo Customer · {DATA_PLATFORM}"]


# ── build 8: images ─────────────────────────────────────────────────────────

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 24
"""An upload that starts as a PNG does."""

SHOP_PREFIX = "https://demo.invalid/_apis/wit/attachments/"
HELP_PREFIX = "https://demo.invalid/rest/api/3/attachment/content/"


@pytest.fixture
def helpdesk(demo_on):
    p = create_provider_for_row(_row(customer_name="Demo Helpdesk", tracker_project=HELPDESK),
                                _log)
    p.connect()
    return p


def test_both_flavours_take_images_and_only_the_webshop_makes_branches(provider, helpdesk):
    shop, help_ = provider.capabilities(), helpdesk.capabilities()

    assert (shop.attachments, shop.attachments_require_item, shop.branches) == (
        True, False, True)
    assert (help_.attachments, help_.attachments_require_item, help_.branches) == (
        True, True, False)


def test_a_webshop_upload_has_azures_path_and_comes_back(provider):
    url = provider.upload_attachment("shot.png", PNG)  # no work item: Azure's are per project

    assert url.startswith(SHOP_PREFIX) and len(url) > len(SHOP_PREFIX)
    assert "/" not in url[len(SHOP_PREFIX):]
    assert provider.owns_attachment_url(url) is True
    assert provider.fetch_attachment(url) == (PNG, "image/png")
    # Another upload, another address; its type by its first bytes, else by its name.
    jpeg = provider.upload_attachment("pasted", b"\xff\xd8\xff\xe0 made-up jpeg", 103)
    assert jpeg != url and provider.fetch_attachment(jpeg)[1] == "image/jpeg"
    named = provider.upload_attachment("notes.txt", b"plain words")
    assert provider.fetch_attachment(named) == (b"plain words", "text/plain")


def test_a_helpdesk_upload_needs_an_issue_and_has_jiras_path(helpdesk):
    assert helpdesk.upload_attachment("shot.png", PNG) is None  # per issue, as Jira's
    assert helpdesk.upload_attachment("shot.png", PNG, 999) is None  # no such issue

    url = helpdesk.upload_attachment("shot.png", PNG, 106)

    assert url.startswith(HELP_PREFIX) and len(url) > len(HELP_PREFIX)
    assert helpdesk.owns_attachment_url(url) is True
    assert helpdesk.fetch_attachment(url) == (PNG, "image/png")


def test_each_flavour_owns_only_its_own_uploads_in_its_own_shape(provider, helpdesk):
    shop_url = provider.upload_attachment("shot.png", PNG)
    help_url = helpdesk.upload_attachment("shot.png", PNG, 106)
    shop_id, help_id = shop_url.rsplit("/", 1)[1], help_url.rsplit("/", 1)[1]

    assert not helpdesk.owns_attachment_url(shop_url)
    assert not provider.owns_attachment_url(help_url)
    for foreign in (
        f"{HELP_PREFIX}{shop_id}",  # the other flavour's shape
        f"https://evil.example/_apis/wit/attachments/{shop_id}",
        f"http://demo.invalid/_apis/wit/attachments/{shop_id}",
        f"https://user@demo.invalid/_apis/wit/attachments/{shop_id}",
        f"https://demo.invalid/Webshop/_apis/wit/attachments/{shop_id}",
        f"https://demo.invalid/_apis/wit/attachments/{shop_id}/more",
        f"https://demo.invalid/_apis/wit/attachments/../attachments/{shop_id}",
        f"{SHOP_PREFIX}not-one-of-ours",
        SHOP_PREFIX,
        "not a url",
    ):
        assert provider.owns_attachment_url(foreign) is False, foreign
        assert provider.fetch_attachment(foreign) is None, foreign
    assert not helpdesk.owns_attachment_url(f"{HELP_PREFIX}not-one-of-ours")
    assert helpdesk.fetch_attachment(f"{SHOP_PREFIX}{help_id}") is None


def test_uploads_stay_with_their_connection_and_the_manager_finds_them(demo_on):
    manager = TrackerManager(pd.DataFrame([
        _row(customer_name="Shop"), _row(customer_name="Other shop"),
        _row(customer_name="Help", tracker_project=HELPDESK)]), _log)
    shop_url = manager.upload_attachment("Shop", "a.png", PNG)
    other_url = manager.upload_attachment("Other shop", "b.png", PNG + b"b")
    help_url = manager.upload_attachment("Help", "c.png", PNG + b"c", work_item_id=101)

    # Each connection holds its own (an engine per user: theirs are theirs).
    assert not manager.clients["Shop"].owns_attachment_url(other_url)
    assert manager.fetch_attachment(shop_url) == (PNG, "image/png")
    assert manager.fetch_attachment(other_url) == (PNG + b"b", "image/png")
    assert manager.fetch_attachment(help_url) == (PNG + b"c", "image/png")
    assert manager.fetch_attachment(f"{SHOP_PREFIX}nobody-has-it") is None
    fresh = create_provider_for_row(_row(), _log)
    assert not fresh.owns_attachment_url(shop_url)


# ── build 8: the seeded image ───────────────────────────────────────────────

def test_one_webshop_item_shows_the_seeded_image_in_its_description_and_a_comment(provider):
    shown = f"![image]({SEEDED_IMAGE_URL})"

    assert SEEDED_IMAGE_URL.startswith(SHOP_PREFIX)
    item = _items(provider).set_index("id").loc[SEEDED_IMAGE_ITEM]
    assert (item["project"], item["type"]) == (WEBSHOP, "Feature")
    ok, description, kind, _ = provider.get_work_item_description(SEEDED_IMAGE_ITEM)
    assert ok and kind == "markdown" and shown in description
    assert description.startswith(f"{item['title']}. A made-up work item of the Demo tracker.")
    ok, comments = provider.get_work_item_comments(SEEDED_IMAGE_ITEM)
    assert ok and len(comments) == 1 and shown in comments[0]["text"]
    assert comments[0]["author"] and comments[0]["date"]
    # No other item has a comment or the image.
    df = _items(provider)
    assert df.loc[df["description"].str.contains("![image]", regex=False), "id"].tolist() == [
        SEEDED_IMAGE_ITEM]
    for wid in df["id"]:
        if wid != SEEDED_IMAGE_ITEM:
            assert provider.get_work_item_comments(wid) == (True, []), wid


def test_the_seeded_image_is_a_small_png_in_the_store_from_the_start(provider, helpdesk):
    assert SEEDED_IMAGE.startswith(b"\x89PNG\r\n\x1a\n") and 100 < len(SEEDED_IMAGE) < 1000

    assert provider.owns_attachment_url(SEEDED_IMAGE_URL)
    assert provider.fetch_attachment(SEEDED_IMAGE_URL) == (SEEDED_IMAGE, "image/png")
    assert not helpdesk.owns_attachment_url(SEEDED_IMAGE_URL)  # the Webshop's only


# ── build 8: branches ───────────────────────────────────────────────────────

def test_the_webshop_project_has_two_repositories_with_main_and_develop(provider):
    repos = provider.list_repositories(WEBSHOP)

    assert [r["name"] for r in repos] == ["webshop", "webshop-infra"]  # its own first
    assert all(set(r) == {"id", "name", "default_branch", "project_id"} for r in repos)
    assert {r["default_branch"] for r in repos} == {"main"}
    assert len({r["id"] for r in repos}) == 2 and all(r["id"] != r["name"] for r in repos)
    assert provider.list_repositories() == repos  # the main project's
    for repo in repos:
        assert provider.list_branches(repo["id"], WEBSHOP) == ["main", "develop"]
    assert provider.list_repositories(DATA_PLATFORM) == []
    assert provider.list_branches(repos[0]["id"], DATA_PLATFORM) == []
    assert provider.list_branches("no-such-repo") == []


def test_a_branch_is_made_and_linked_to_its_item(provider):
    repo = provider.list_repositories(WEBSHOP)[1]
    watermark = _items(provider)["changed_date"].max()[:19]

    ok, message = provider.create_branch(repo["id"], repo["project_id"], " story/103-summary ",
                                         "refs/heads/develop", 103)

    assert (ok, message) == (True, "Branch 'story/103-summary' created and linked")
    assert provider.list_branches(repo["id"]) == ["main", "develop", "story/103-summary"]
    assert provider._items[103]["branches"] == [
        {"repository": "webshop-infra", "branch": "story/103-summary"}]
    # A sync picks the linked item up, as Azure's relation changes it.
    assert provider.fetch_work_items(min_changed_date=watermark)["id"].tolist() == [103]
    # Not in the other repository.
    assert provider.list_branches(provider.list_repositories()[0]["id"]) == ["main", "develop"]


def test_a_branch_the_repository_has_or_cannot_make_is_refused(provider):
    repo = provider.list_repositories(WEBSHOP)[0]
    assert provider.create_branch(repo["id"], repo["project_id"], "feature/x", "main", 103)[0]

    for name in ("feature/x", "Feature/X", "develop"):
        assert provider.create_branch(repo["id"], repo["project_id"], name, "main", 106) == (
            False, f"Branch create refused: a branch named '{name}' already exists in webshop")
    assert provider.create_branch(repo["id"], repo["project_id"], "y", "release", 106) == (
        False, "Source branch 'release' not found")
    assert provider.create_branch(repo["id"], repo["project_id"], " / ", "main", 106)[0] is False
    assert provider.create_branch("no-such-repo", repo["project_id"], "y", "main", 106)[0] is False
    # An item in Data Platform: its project has no repositories.
    assert provider.create_branch(repo["id"], repo["project_id"], "y", "main", 202)[0] is False
    assert provider._items[106]["branches"] == [] and provider._items[202]["branches"] == []


def test_a_branch_for_an_item_that_is_gone_is_made_but_not_linked(provider):
    repo = provider.list_repositories(WEBSHOP)[0]

    ok, message = provider.create_branch(repo["id"], repo["project_id"], "orphan", "main", 999)

    assert ok and message == (
        "Branch 'orphan' created, but linking it to #999 failed: "
        "Work item with ID 999 does not exist.")
    assert "orphan" in provider.list_branches(repo["id"])


def test_the_helpdesk_has_no_branches(helpdesk):
    assert helpdesk.list_repositories() == [] and helpdesk.list_repositories(WEBSHOP) == []
    assert helpdesk.list_branches("demo-repo-webshop", WEBSHOP) == []
    assert helpdesk.create_branch("demo-repo-webshop", "p", "x", "main", 101) == (
        False, "Branch creation is not supported for this tracker")


# ── build 8: tags ───────────────────────────────────────────────────────────

def test_an_add_keeps_the_tags_as_the_tracker_receives_them(provider, helpdesk):
    ok, msg = provider.create_item("User Story", "Tagged", parent=102,
                                   additional_fields={"System.Tags": "Bug; Change Request"})
    assert ok
    shop_id = int(msg.rsplit(" ", 1)[1])
    ok, msg = helpdesk.create_item("Story", "Tagged", parent=101,
                                   additional_fields={"System.Tags": "Bug; Change Request, New"})
    assert ok
    help_id = int(msg.split("ID ")[1].split()[0])

    # Webshop: the System.Tags text as sent; Helpdesk: Jira's labels, no spaces.
    assert provider._items[shop_id]["tags"] == "Bug; Change Request"
    assert helpdesk._items[help_id]["tags"] == ["Bug", "Change-Request", "New"]
    # Without tags: none.
    _, msg = provider.create_item("User Story", "Plain", parent=102)
    assert provider._items[int(msg.rsplit(" ", 1)[1])]["tags"] == ""
    _, msg = helpdesk.create_item("Story", "Plain", parent=101)
    assert helpdesk._items[int(msg.split("ID ")[1].split()[0])]["tags"] == []
    # The work-item frame has no tags column, so nothing shows them.
    assert "tags" not in _items(provider).columns


def test_a_helpdesk_update_keeps_its_tags_as_labels_too(helpdesk):
    assert helpdesk._items[105]["tags"] == []

    assert helpdesk.update_work_item_fields(105, {"System.Tags": "Feature; Estimate"})[0]

    assert helpdesk._items[105]["tags"] == ["Feature", "Estimate"]


# ── build 8: a refused initial column ───────────────────────────────────────

def _new_story(provider, title="New one") -> int:
    """A Webshop story created on this connection: its id."""
    ok, msg = provider.create_item("User Story", title, parent=102)
    assert ok
    return int(msg.rsplit(" ", 1)[1])


def test_a_new_items_first_move_cannot_go_to_its_types_last_column(provider):
    wid = _new_story(provider)

    assert provider.set_board_column(wid, "Closed") == (
        False, "Demo: a new item can't start in Closed")
    item = provider._items[wid]
    assert (item["state"], item["board_column"]) == ("New", "New")
    # After that first move, refused or not, it moves as any other: there too.
    assert provider.move_to_column(wid, "Closed") == (
        True, f"Moved work item {wid} to 'Closed'", "Closed")
    # Through move_to_column the first move is refused the same way.
    other = _new_story(provider, "Another one")
    assert provider.move_to_column(other, "Closed") == (
        False, "Demo: a new item can't start in Closed", None)
    assert provider.set_board_column(other, "Closed")[0] is True
    # On Basic the last column is Done.
    _, msg = provider.create_item("Issue", "Another", parent=207, project=DATA_PLATFORM)
    issue = int(msg.rsplit(" ", 1)[1])
    assert provider.set_board_column(issue, "Done") == (
        False, "Demo: a new item can't start in Done")
    assert provider.set_board_column(issue, "Done")[0] is True


def test_a_new_items_first_move_elsewhere_is_taken_and_frees_the_last_column(provider):
    wid = _new_story(provider)

    assert provider.move_to_column(wid, "Resolved") == (
        True, f"Moved work item {wid} to 'Resolved'", "Resolved")
    assert provider.set_board_column(wid, "Closed") == (True, f"Moved work item {wid} to 'Closed'")
    assert provider._items[wid]["state"] == "Closed"


def test_the_made_up_items_still_move_to_their_last_column(provider):
    assert provider.set_board_column(106, "Closed") == (True, "Moved work item 106 to 'Closed'")
    assert provider.set_board_column(205, "Done")[0] is True


def test_a_new_helpdesk_issue_moves_as_any_other(helpdesk):
    _, msg = helpdesk.create_item("Story", "New one", parent=101)

    assert helpdesk.set_board_column(int(msg.split("ID ")[1].split()[0]), "Done") == (
        True, "Moved to 'Done'")
