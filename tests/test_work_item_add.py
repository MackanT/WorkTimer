"""One add path for both apps (src/work_item_add.py, spec next-ui-build-8 D6):
the create on the customer's own tracker, then its staged images, its
initial board column and its branch, each step that fails once the item
exists a warning in plain words; the customers an add form offers; and
NiceGUI's add, which goes through it (src/ui/work_item_handlers.py,
src/ui/work_item_forms.py, config/config_ui.yml).

On the Demo trackers (ticket 01), as the seed makes them: Demo Webshop
(Webshop on Agile, Data Platform on a Basic process, both repositories in
Webshop) and Demo Helpdesk (the Jira-like Demo, whose images wait for the
item), on the tracker row "Demo tracker", nothing cached; and a Jira-shaped
fake (jira.py's own create over a stubbed REST call) for the warnings Jira's
create answers itself.
"""

import copy
import logging
import re
from pathlib import Path
from types import SimpleNamespace

import pandas as pd
import pytest
import requests
import yaml

from src import work_item_images
from src.globals import TrackerEngine
from src.pg_database import CustomerInfo
from src.tracker_manager import TrackerManager
from src.trackers.demo import DATA_PLATFORM, HELPDESK, WEBSHOP
from src.trackers.jira import JiraProvider
from src.ui.work_item_handlers import WorkItemHandlers, chip_tags
from src.work_item_add import (
    AddedBranch, AddRefused, AddResult, _user_key, add_customers, create,
)
from src.work_item_images import API_STAGED, NICEGUI_STAGED, stage_image

_log = logging.getLogger("test_work_item_add")

SHOP, HELP, JIRA = "Demo Webshop", "Demo Helpdesk", "Acme"
TRACKER = "Demo tracker"
USER = 7
REPO = Path(__file__).resolve().parents[1]

PNG = b"\x89PNG\r\n\x1a\n" + b"\x01" * 24
OTHER_PNG = b"\x89PNG\r\n\x1a\n" + b"\x02" * 24

HELP_ATTACHMENT = re.compile(r"\((https://demo\.invalid/rest/api/3/attachment/content/[^)]+)\)")

GONE = ("an image could not be added: it was pasted over an hour ago or is no longer there, "
        "so insert it again")
"""The warning for a staged line the user no longer holds."""
NOT_HELD = f"{NICEGUI_STAGED}{'0' * 32}"
"""A staged URL no image waits under (as after a restart)."""


def _row(customer, project):
    return {"customer_name": customer, "integration_type": "demo", "pat_token": None,
            "org_url": None, "tracker_project": project}


@pytest.fixture(autouse=True)
def store(monkeypatch):
    """An empty staged-image store of the module's own for each test."""
    staged = {}
    monkeypatch.setattr(work_item_images, "_STAGED", staged)
    return staged


@pytest.fixture
def engine(monkeypatch):
    """User 7's engine: both Demo customers connected, nothing cached."""
    monkeypatch.setenv("WORKTIMER_DEMO", "1")
    engine = TrackerEngine(query_engine=SimpleNamespace(user_key=USER), log_engine=_log)
    engine.manager = TrackerManager(pd.DataFrame([_row(SHOP, WEBSHOP), _row(HELP, HELPDESK)]),
                                    _log)
    engine._tracker_names = {SHOP: TRACKER, HELP: TRACKER}
    engine.preload_started = True  # WorkItemHandlers' column preload: not in these tests
    return engine


def _client(engine, customer):
    return engine.manager.clients[customer]


def _item(engine, customer, wid) -> dict:
    """The item as its tracker holds it."""
    return _client(engine, customer)._items[wid]


def _spy(engine, customer, name, monkeypatch) -> list:
    """The calls the customer's tracker gets to `name`, as (args, kwargs)."""
    calls = []
    client = _client(engine, customer)
    real = getattr(client, name)

    def record(*args, **kwargs):
        calls.append((args, kwargs))
        return real(*args, **kwargs)

    monkeypatch.setattr(client, name, record)
    return calls


def _story(**values) -> dict:
    """A Webshop story under the Feature 102, with `values` over it."""
    return {"type": "User Story", "title": "A new story", "parent": 102, **values}


# ── the create ──────────────────────────────────────────────────────────────


async def test_the_create_sends_what_the_form_shows(engine, monkeypatch):
    calls = _spy(engine, SHOP, "create_item", monkeypatch)
    expected = max(_client(engine, SHOP)._items) + 1

    added = await create(engine, SHOP, _story(
        title="  Pay by card  ", description="Steps", state="Active", priority="1",
        assignee="Robin Demo", project=WEBSHOP, tags=["Bug", "Change Request"]))

    assert added == AddResult(expected, "Pay by card", ())
    [(args, kwargs)] = calls
    assert args == ("User Story", "Pay by card", "Steps", {
        "System.State": "Active", "Microsoft.VSTS.Common.Priority": 1,
        "System.AssignedTo": "Robin Demo", "System.Tags": "Bug; Change Request"}, True, 102)
    assert kwargs == {"project": WEBSHOP}
    item = _item(engine, SHOP, added.id)
    assert (item["state"], item["assigned_to"], item["priority"], item["parent_id"],
            item["description"]) == ("Active", "Robin Demo", 1, 102, "Steps")


async def test_tags_reach_azure_as_one_text_and_jira_as_its_labels(engine, monkeypatch):
    shop = await create(engine, SHOP, _story(tags=["Bug", "Change Request"]))
    helpdesk = await create(engine, HELP, {"type": "Story", "title": "Tagged", "parent": 101,
                                           "tags": ["Bug", "Change Request", " ", "Bug"]})

    # Azure separates its tags with ";": two tags, not one "Bug, Change Request".
    assert _item(engine, SHOP, shop.id)["tags"] == "Bug; Change Request"
    assert _item(engine, HELP, helpdesk.id)["tags"] == ["Bug", "Change-Request"]

    calls = _spy(engine, SHOP, "create_item", monkeypatch)
    await create(engine, SHOP, _story(tags=[]))
    [(args, _)] = calls
    assert "System.Tags" not in args[3]


@pytest.mark.parametrize("description", ["", "  \n\n", None])
async def test_an_empty_description_sends_none(engine, monkeypatch, description):
    calls = _spy(engine, SHOP, "create_item", monkeypatch)

    added = await create(engine, SHOP, _story(description=description))

    [(args, _)] = calls
    assert args[2] is None
    assert _item(engine, SHOP, added.id)["description"] == "" and added.warnings == ()


async def test_a_value_left_empty_sends_nothing(engine, monkeypatch):
    calls = _spy(engine, SHOP, "create_item", monkeypatch)

    added = await create(engine, SHOP, _story(state="", priority=None, assignee="",
                                              column="", branch_name=""))

    [(args, _)] = calls
    assert args[3] == {}  # the type's first state, no priority, unassigned
    item = _item(engine, SHOP, added.id)
    assert (item["state"], item["priority"], item["assigned_to"]) == ("New", None, "")


async def test_an_item_on_the_root_level_takes_no_parent(engine, monkeypatch):
    calls = _spy(engine, SHOP, "create_item", monkeypatch)

    added = await create(engine, SHOP, {"type": "Epic", "title": "New epic", "parent": 102})

    [(args, _)] = calls
    assert args[5] is None and _item(engine, SHOP, added.id)["parent_id"] is None


@pytest.mark.parametrize("values, problem", [
    ({"type": "User Story"}, "A work item needs a title"),
    ({"title": "No type"}, "A work item needs a type"),
    ({"type": "Epic", "title": "x", "colour": "red"}, "Not a work item's value: colour"),
    ({"type": "Epic", "title": "x", "tags": "Bug, Feature"}, "The tags are a list"),
    ({"type": "Epic", "title": "x", "priority": "high"}, "A priority is a number"),
])
async def test_values_it_cannot_send_are_a_value_error(engine, values, problem):
    with pytest.raises(ValueError, match=re.escape(problem)):
        await create(engine, SHOP, values)


# ── refused ─────────────────────────────────────────────────────────────────


async def test_a_refused_create_raises_the_trackers_message_and_nothing_after_runs(
        engine, monkeypatch):
    url = stage_image("shot.png", PNG, USER, prefix=API_STAGED)
    moves = _spy(engine, SHOP, "set_board_column", monkeypatch)
    branches = _spy(engine, SHOP, "create_branch", monkeypatch)
    before = set(_client(engine, SHOP)._items)

    with pytest.raises(AddRefused) as refused:
        await create(engine, SHOP, _story(state="Bogus", column="Active", branch=True,
                                          description=f"![image]({url})"))

    assert str(refused.value) == "Demo tracker says “'Bogus' is not a state of User Story”"
    assert refused.value.connected is True
    assert set(_client(engine, SHOP)._items) == before and moves == [] and branches == []
    # The staged image waits for the next try.
    assert work_item_images.staged(url.rsplit("/", 1)[1], USER) is not None


async def test_not_connected_is_refused_without_calling_the_tracker(engine, monkeypatch):
    engine._tracker_names["Gone Co"] = "Gone tracker"

    def create_item(*args, **kwargs):
        raise AssertionError("the tracker was called")

    monkeypatch.setattr(engine.manager, "create_item", create_item)
    with pytest.raises(AddRefused) as refused:
        await create(engine, "Gone Co", {"type": "User Story", "title": "x"})

    assert (str(refused.value), refused.value.connected) == (
        "Not connected to Gone tracker", False)


# ── the initial board column ────────────────────────────────────────────────


async def test_the_initial_board_column_is_set_after_the_create(engine):
    added = await create(engine, SHOP, _story(column="Active"))

    item = _item(engine, SHOP, added.id)
    assert (item["state"], item["board_column"], added.warnings) == ("Active", "Active", ())


async def test_a_refused_initial_column_is_a_warning_and_the_item_stays(engine):
    added = await create(engine, SHOP, _story(title="Done already", column="Closed"))

    assert added.warnings == (
        "its board column could not be set: Demo: a new item can't start in Closed",)
    item = _item(engine, SHOP, added.id)
    assert (item["title"], item["state"], item["board_column"]) == ("Done already", "New", "New")


async def test_no_initial_column_on_the_task_level_or_where_the_status_is_the_column(
        engine, monkeypatch):
    shop_moves = _spy(engine, SHOP, "set_board_column", monkeypatch)
    help_moves = _spy(engine, HELP, "set_board_column", monkeypatch)

    task = await create(engine, SHOP, {"type": "Task", "title": "A task", "parent": 103,
                                       "column": "Active"})
    story = await create(engine, HELP, {"type": "Story", "title": "A story", "parent": 101,
                                        "column": "In Progress"})

    assert shop_moves == [] and help_moves == []
    assert task.warnings == () and story.warnings == ()


# ── staged images ───────────────────────────────────────────────────────────


async def test_staged_images_are_placed_after_a_helpdesk_create(engine, monkeypatch, store):
    api = stage_image("shot.png", PNG, USER, prefix=API_STAGED)
    nicegui = stage_image("paste.png", OTHER_PNG, USER)
    calls = _spy(engine, HELP, "create_item", monkeypatch)

    added = await create(engine, HELP, {
        "type": "Story", "title": "With pictures", "parent": 101,
        "description": f"Steps\n\n![image]({api})\n\nThen\n\n![paste]({nicegui})\n"})

    # The create carried neither temporary URL (the item did not exist yet) ...
    [(args, _)] = calls
    assert api not in args[2] and nicegui not in args[2] and args[2].startswith("Steps")
    # ... and the description has the tracker's own, in their places.
    client, text = _client(engine, HELP), _item(engine, HELP, added.id)["description"]
    urls = HELP_ATTACHMENT.findall(text)
    assert [client.fetch_attachment(u)[0] for u in urls] == [PNG, OTHER_PNG]
    assert text.index("Steps") < text.index(urls[0]) < text.index("Then") < text.index(urls[1])
    assert added.warnings == () and store == {}


async def test_an_image_the_tracker_does_not_take_is_a_warning(engine, monkeypatch):
    url = stage_image("shot.png", PNG, USER, prefix=API_STAGED)
    monkeypatch.setattr(_client(engine, HELP), "upload_attachment", lambda *a, **k: None)

    added = await create(engine, HELP, {"type": "Story", "title": "Lost picture",
                                        "parent": 101,
                                        "description": f"Steps\n\n![image]({url})\n\nEnd"})

    assert added.warnings == ("its image shot.png could not be uploaded to Demo tracker",)
    text = _item(engine, HELP, added.id)["description"]
    assert "staged" not in text and text.startswith("Steps") and text.endswith("End")


async def test_another_users_staged_image_is_neither_taken_nor_sent(engine, store):
    theirs = stage_image("theirs.png", PNG, USER + 1, prefix=API_STAGED)

    added = await create(engine, HELP, {"type": "Story", "title": "Not mine", "parent": 101,
                                        "description": f"Steps\n\n![image]({theirs})"})

    assert "staged" not in _item(engine, HELP, added.id)["description"]
    assert list(store) == [theirs.rsplit("/", 1)[1]]
    assert added.warnings == (GONE,)


async def test_an_image_staged_over_an_hour_ago_is_left_out_with_a_warning(
        engine, monkeypatch, store):
    """D5's hour holds when the add reads the image: the item is made
    without it, and the warning says so in plain words (D6)."""
    now = [1000.0]
    monkeypatch.setattr(work_item_images, "_now", lambda: now[0])
    url = stage_image("shot.png", PNG, USER, prefix=API_STAGED)
    now[0] += work_item_images.KEEP_SECONDS + 1
    uploads = _spy(engine, HELP, "upload_attachment", monkeypatch)

    added = await create(engine, HELP, {"type": "Story", "title": "Too late", "parent": 101,
                                        "description": f"Steps\n\n![image]({url})\n\nEnd"})

    assert added.warnings == (GONE,)
    text = _item(engine, HELP, added.id)["description"]
    assert "staged" not in text and text.startswith("Steps") and text.endswith("End")
    assert uploads == [] and store == {}


async def test_the_lines_no_longer_held_are_one_warning_and_a_held_one_is_placed(
        engine, store):
    held = stage_image("shot.png", PNG, USER, prefix=API_STAGED)
    theirs = stage_image("theirs.png", OTHER_PNG, USER + 1)

    added = await create(engine, HELP, {
        "type": "Story", "title": "Some pictures", "parent": 101,
        "description": (f"![a]({held})\n![b]({NOT_HELD})\n![c]({theirs})\n"
                        f"![b again]({NOT_HELD})\nEnd")})

    assert added.warnings == (
        "2 images could not be added: they were pasted over an hour ago or are no longer "
        "there, so insert them again",)
    text = _item(engine, HELP, added.id)["description"]
    [url] = HELP_ATTACHMENT.findall(text)
    assert _client(engine, HELP).fetch_attachment(url)[0] == PNG
    assert "staged" not in text and text.endswith("End")
    assert list(store) == [theirs.rsplit("/", 1)[1]]


def test_an_engine_that_names_no_user_raises_rather_than_acting_as_user_1():
    """The staged store is per user: a fallback key would fail open."""
    for engine in (SimpleNamespace(query_engine=SimpleNamespace()), SimpleNamespace(),
                   SimpleNamespace(query_engine=SimpleNamespace(user_key=None))):
        with pytest.raises(RuntimeError, match="names no user"):
            _user_key(engine)
    assert _user_key(SimpleNamespace(query_engine=SimpleNamespace(user_key=USER))) == USER


async def test_an_add_on_an_engine_that_names_no_user_takes_no_staged_image(engine, store):
    url = stage_image("shot.png", PNG, 1, prefix=API_STAGED)  # user 1's
    engine.query_engine = SimpleNamespace()

    added = await create(engine, HELP, {"type": "Story", "title": "Whose?", "parent": 101,
                                        "description": f"![image]({url})"})

    assert added.warnings == ("its images could not be placed: The tracker engine names no "
                              "user, so no staged image is taken",)
    assert list(store) == [url.rsplit("/", 1)[1]]  # still user 1's, waiting
    assert "staged" not in _item(engine, HELP, added.id)["description"]


async def test_a_webshop_add_places_a_staged_image_too(engine):
    url = stage_image("shot.png", PNG, USER)

    added = await create(engine, SHOP, _story(description=f"![image]({url})"))

    text = _item(engine, SHOP, added.id)["description"]
    assert text.startswith("![image](https://demo.invalid/_apis/wit/attachments/")


# ── the branch ──────────────────────────────────────────────────────────────


async def test_a_branch_is_made_with_the_item_and_linked(engine, monkeypatch):
    calls = _spy(engine, SHOP, "create_branch", monkeypatch)

    added = await create(engine, SHOP, _story(title="Fix the Läge thing!", branch=True))

    assert added.warnings == ()
    name = f"story/{added.id}-fix-the-lage-thing"
    # The answer names it as made, so a form need not rebuild the name.
    assert added.branch == AddedBranch(name, "webshop")
    assert _item(engine, SHOP, added.id)["branches"] == [
        {"repository": "webshop", "branch": name}]
    [(args, _)] = calls
    assert args == ("demo-repo-webshop", "demo-project-webshop", name, "main", added.id)


async def test_a_branch_takes_the_forms_name_and_source_branch(engine, monkeypatch):
    calls = _spy(engine, SHOP, "create_branch", monkeypatch)

    added = await create(engine, SHOP, _story(title="Pay later", branch=True,
                                              branch_name="feat/{{id}}-{{title}}",
                                              branch_source="develop"))

    [(args, _)] = calls
    assert args[2:4] == (f"feat/{added.id}-pay-later", "develop")
    assert added.branch == AddedBranch(f"feat/{added.id}-pay-later", "webshop")
    assert _item(engine, SHOP, added.id)["branches"] == [
        {"repository": "webshop", "branch": f"feat/{added.id}-pay-later"}]


async def test_a_branch_not_asked_for_is_not_made(engine, monkeypatch):
    calls = _spy(engine, SHOP, "create_branch", monkeypatch)

    added = await create(engine, SHOP, _story(branch=False, branch_name="feat/{{id}}"))

    assert calls == [] and added.branch is None


@pytest.mark.parametrize("customer, values, reason", [
    (HELP, {"type": "Story", "title": "x", "parent": 101}, "Demo tracker has no git branches"),
    (SHOP, {"type": "Issue", "title": "x", "parent": 207, "project": DATA_PLATFORM},
     "no repositories found (the token may lack Code scope)"),
    (SHOP, _story(branch_name="main"),
     "Branch create refused: a branch named 'main' already exists in webshop"),
])
async def test_a_branch_that_cannot_be_made_is_a_warning(engine, customer, values, reason):
    added = await create(engine, customer, {**values, "branch": True})

    assert added.warnings == (f"its branch could not be made: {reason}",)
    assert added.branch is None
    assert added.id in _client(engine, customer)._items


async def test_no_branch_without_the_new_id(engine, monkeypatch):
    monkeypatch.setattr(_client(engine, SHOP), "create_item",
                        lambda *args, **kwargs: (True, "Created User Story"))

    added = await create(engine, SHOP, _story(title="x", branch=True))

    assert added == AddResult(None, "x", (
        "its id was not in Demo tracker's answer, so nothing after the create ran",), None)


async def test_a_branch_whose_step_raised_is_none_and_a_warning(engine, monkeypatch):
    def broken(*args):
        raise OSError("the network went away")

    monkeypatch.setattr(_client(engine, SHOP), "create_branch", broken)
    added = await create(engine, SHOP, _story(title="x", branch=True))

    assert added.warnings == ("its branch could not be made: the network went away",)
    assert added.branch is None


async def test_a_branch_made_but_not_linked_is_a_warning(engine, monkeypatch):
    """The Demo words it as Azure's client does: "Branch '<x>' created, but
    linking it to #<n> failed: <reason>" (here: the item went meanwhile)."""
    client = _client(engine, SHOP)
    real = client.create_branch

    def item_gone(*args):
        client._items.pop(args[-1])
        return real(*args)

    monkeypatch.setattr(client, "create_branch", item_gone)
    added = await create(engine, SHOP, _story(title="Lost link", branch=True))

    assert added.warnings == (
        f"its branch was created but not linked: Work item with ID {added.id} does not "
        "exist.",)
    [repo] = [r for r in client._repositories[WEBSHOP] if r["name"] == "webshop"]
    assert f"story/{added.id}-lost-link" in repo["branches"]
    # Made: the answer names it, its warning beside it.
    assert added.branch == AddedBranch(f"story/{added.id}-lost-link", "webshop")


async def test_azures_unlinked_branch_wording_is_a_warning_too(engine, monkeypatch):
    monkeypatch.setattr(_client(engine, SHOP), "create_branch", lambda *args: (
        True, f"Branch 'story/{args[-1]}-x' created, but linking it to #{args[-1]} "
        "failed: TF401019: The work item could not be updated"))

    added = await create(engine, SHOP, _story(title="x", branch=True))

    assert added.warnings == ("its branch was created but not linked: TF401019: The work "
                              "item could not be updated",)
    assert added.branch == AddedBranch(f"story/{added.id}-x", "webshop")


async def test_each_failed_step_is_named_and_the_next_still_runs(engine, monkeypatch):
    url = stage_image("shot.png", PNG, USER)

    def broken(*args, **kwargs):
        raise OSError("the network went away")

    monkeypatch.setattr(_client(engine, SHOP), "upload_attachment", broken)
    added = await create(engine, SHOP, _story(description=f"![image]({url})",
                                              column="Closed", branch=True))

    assert added.warnings == (
        "its image shot.png could not be uploaded to Demo tracker",
        "its board column could not be set: Demo: a new item can't start in Closed",
    )
    assert len(_item(engine, SHOP, added.id)["branches"]) == 1
    assert added.branch == AddedBranch(f"story/{added.id}-a-new-story", "webshop")


# ── a Jira-shaped tracker's own warnings ────────────────────────────────────

_ISSUE_TYPES = [
    {"id": "1", "name": "Epic", "hierarchyLevel": 1},
    {"id": "3", "name": "Story", "hierarchyLevel": 0},
    {"id": "4", "name": "Subtask", "hierarchyLevel": -1, "subtask": True},
]


class _Refused:
    """Jira's 400 for fields its create screen does not show."""

    status_code = 400
    text = "fields not on the screen"

    def json(self):
        return {"errors": {"priority": "cannot be set", "labels": "cannot be set"}}


@pytest.fixture
def jira(engine, monkeypatch):
    """A Jira connection for Acme (tracker row "Acme Jira"): jira.py's own
    create over a stubbed REST call, whose create screen has no priority or
    labels, no user named Robin and a workflow from To Do to Done only.
    Returns the fields of each POST."""
    client = JiraProvider("ada@acme.example", "token", "acme.atlassian.net", _log)
    client.project_key, client._issue_types_cache, client.customer_name = (
        "ABC", _ISSUE_TYPES, JIRA)
    posts = []

    def request(method, path, **kwargs):
        if (method, path) == ("POST", "/rest/api/3/issue"):
            fields = kwargs["json"]["fields"]
            posts.append(copy.deepcopy(fields))
            if {"priority", "labels"} & set(fields):
                raise requests.HTTPError(response=_Refused())
            return {"id": "10051", "key": "ABC-51"}
        if "/user/assignable/search" in path:
            return []
        if path.endswith("?fields=status"):
            return {"fields": {"status": {"name": "To Do"}}}
        if path.endswith("/transitions"):
            return {"transitions": [{"id": "31", "to": {"name": "Done"}}]}
        raise AssertionError(f"{method} {path}")

    monkeypatch.setattr(client, "_request", request)
    engine.manager.clients[JIRA] = client
    engine._tracker_names[JIRA] = "Acme Jira"
    return posts


async def test_the_fields_jiras_create_screen_drops_are_a_warning(engine, jira):
    added = await create(engine, JIRA, {"type": "Story", "title": "Login fails", "priority": 2,
                                        "tags": ["Bug", "Change Request"]})

    assert added == AddResult(10051, "Login fails", (
        "its Priority and Tags could not be set: they are not on Acme Jira's create screen",))
    first, second = jira
    assert first["priority"] == {"name": "High"} and first["labels"] == ["Bug", "Change-Request"]
    assert not {"priority", "labels"} & set(second)


async def test_jiras_other_create_warnings_are_in_plain_words_too(engine, jira, monkeypatch):
    moves = []
    monkeypatch.setattr(_client(engine, JIRA), "set_board_column",
                        lambda *args: moves.append(args) or (True, "moved"))

    added = await create(engine, JIRA, {"type": "Story", "title": "Login fails",
                                        "assignee": "Robin", "state": "In Progress",
                                        "column": "In Progress"})

    assert added == AddResult(10051, "Login fails", (
        "its assignee could not be set: no Jira user found for 'Robin'",
        "its state could not be set: The workflow allows no move from 'To Do' to "
        "'In Progress' (allowed: Done)",
    ))
    # The status is the column on Jira: no column of its own is set.
    assert moves == [] and len(jira) == 1


class _Forbidden:
    """Jira's 403 for a transition the user may not make."""

    status_code = 403
    text = "forbidden"

    def json(self):
        return {"errorMessages": ["You do not have permission to transition this issue."]}


class _Required:
    """Jira's 400 for a transition whose screen needs fields: several
    messages, which _http_error_detail joins with "; "."""

    status_code = 400
    text = "fields required"

    def json(self):
        return {"errorMessages": ["The move needs a resolution."],
                "errors": {"fixVersions": "Fix Version is required"}}


@pytest.mark.parametrize("error, reason", [
    (requests.HTTPError(response=_Forbidden()),
     "You do not have permission to transition this issue."),
    # One warning, not a second bare fragment after the "; ".
    (requests.HTTPError(response=_Required()),
     "The move needs a resolution. / fixVersions: Fix Version is required"),
    (requests.ConnectionError("Connection reset by peer"), "Connection reset by peer"),
], ids=["forbidden", "several messages", "exception"])
async def test_a_state_move_that_raises_after_the_jira_create_is_a_warning(
        engine, jira, monkeypatch, error, reason):
    """The issue exists by then: answered as created with a warning, never as a
    failed create, which a retry would make twice."""
    client = _client(engine, JIRA)
    stub = client._request

    def request(method, path, **kwargs):
        if path.endswith("/transitions"):
            raise error
        return stub(method, path, **kwargs)

    monkeypatch.setattr(client, "_request", request)
    added = await create(engine, JIRA, {"type": "Story", "title": "Login fails",
                                        "state": "In Progress"})

    assert added == AddResult(10051, "Login fails", (
        f"its state could not be set: The move to 'In Progress' failed: {reason}",))
    assert len(jira) == 1  # one issue
    assert client.create_item("Story", "Again", additional_fields={
        "System.State": "In Progress"}) == (
        True, f"Created Story with ID 10051 (ABC-51) — The move to 'In Progress' failed: "
              f"{reason}")


# ── the customers an add form offers ────────────────────────────────────────


def test_the_add_form_offers_the_enabled_customers_whose_tracker_is_connected(engine):
    shop, offline, helpdesk = (CustomerInfo(1, SHOP, True, None),
                               CustomerInfo(2, "Offline", True, None),
                               CustomerInfo(3, HELP, False, "#123456"))
    assert engine.df is None  # nothing cached: offered all the same

    assert add_customers(engine, [shop, offline, helpdesk]) == [shop]
    assert add_customers(engine, [HELP, "Offline", SHOP]) == [HELP, SHOP]
    assert add_customers(engine, [{"customer_name": HELP, "enabled": True},
                                  {"customer_name": SHOP, "enabled": False}]) == [
        {"customer_name": HELP, "enabled": True}]
    assert add_customers(None, [shop]) == []


# ── NiceGUI's add ───────────────────────────────────────────────────────────


def _widgets(**values) -> dict:
    """The add form's fields as parse_widget_values reads them."""
    form = {"customer_name": SHOP, "tracker_project": WEBSHOP, "work_item_type": "User Story",
            "work_item_title": "From NiceGUI", "parent_name": "Feature: 102 - One-page checkout",
            "state": "New", "priority": "2", "assigned_to": "", "tags": "",
            "board_column": None, "create_branch": False, "branch_name": "",
            "branch_source": None, "description_editor": "", "source": "Teams",
            "contact_person": "", **values}
    return {name: SimpleNamespace(value=value) for name, value in form.items()}


def test_the_chip_groups_value_is_split_into_the_list():
    assert chip_tags("Bug, Change Request") == ["Bug", "Change Request"]
    assert chip_tags("") == [] and chip_tags(None) == []
    assert chip_tags(["Bug", " New "]) == ["Bug", "New"]


async def test_niceguis_add_creates_through_the_module(engine):
    added = await WorkItemHandlers(engine, _log).add_work_item(
        _widgets(tags="Bug, Change Request", board_column="Closed"))

    item = _item(engine, SHOP, added.id)
    assert (item["title"], item["parent_id"], item["priority"], item["tags"],
            item["description"]) == ("From NiceGUI", 102, 2, "Bug; Change Request", "")
    assert added.warnings == (
        "its board column could not be set: Demo: a new item can't start in Closed",)


async def test_niceguis_add_warns_of_a_staged_image_no_longer_held(engine):
    """NiceGUI's warning toast shows AddResult.warnings, as the API answers
    them."""
    added = await WorkItemHandlers(engine, _log).add_work_item(
        _widgets(description_editor=f"Steps\n\n![image]({NOT_HELD})"))

    assert added.warnings == (GONE,)
    assert "staged" not in _item(engine, SHOP, added.id)["description"]


async def test_niceguis_refused_add_raises_the_trackers_message(engine):
    with pytest.raises(AddRefused, match="is not a state of User Story"):
        await WorkItemHandlers(engine, _log).add_work_item(_widgets(state="Bogus"))


class _Customers:
    """The data layer as the dialog calls it: the user's customers."""

    def __init__(self, customers):
        self.customers = customers

    async def function_db(self, name, *args, **kwargs):
        assert name == "get_customer_list"
        return self.customers


async def test_niceguis_add_form_offers_every_connected_customer(engine):
    from src.ui.work_item_forms import prepare_devops_data_sources

    core = SimpleNamespace(
        tracker_engine=engine, logger=_log,
        query_engine=_Customers([CustomerInfo(1, SHOP, True, None),
                                 CustomerInfo(2, "Offline", True, None),
                                 CustomerInfo(3, HELP, True, None)]),
        devops_tags_config=SimpleNamespace(devops_tags=[]),
        config_loader=SimpleNamespace(get_raw_dict=lambda name: {}))

    sources = await prepare_devops_data_sources(core, "add")

    assert sources["customer_data"] == [SHOP, HELP]  # nothing cached for either
    assert sources["work_items"] == {SHOP: [], HELP: []}
    assert sources["work_item_types"][HELP] == ["Epic", "Story", "Sub-task"]
    # The update form keeps to the customers with cached items: none here.
    assert "customer_data" not in await prepare_devops_data_sources(core, "update")


def test_the_add_forms_description_is_optional():
    ui_yaml = yaml.safe_load((REPO / "config" / "config_ui.yml").read_text("utf-8"))
    [description] = [f for f in ui_yaml["board_devops_forms"]["add"]["fields"]
                     if f.get("name") == "description_editor"]

    assert description["optional"] is True


def test_the_handlers_no_longer_test_for_niceguis_staged_url():
    """Both staged URL forms are found through work_item_images (ticket 05)."""
    source = (REPO / "src" / "ui" / "work_item_handlers.py").read_text("utf-8")

    assert "/staged_image/" not in source
