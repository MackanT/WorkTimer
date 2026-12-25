"""The trackers clear a value (spec next-ui-build-7, D6 c): in an update's
fields "" clears the assignee and the description, and None or a key left out
sends nothing. On Azure DevOps against a fake work-item client, on Jira
against a fake HTTP layer (what goes over the wire), and on the Demo tracker,
both flavours, through the manager the app calls."""

import json
import logging
from types import SimpleNamespace

import pytest
import requests

from src.tracker_manager import CLEARABLE_FIELDS, TrackerManager
from src.trackers.azure import AzureDevOpsProvider  # noqa: F401 — registers "devops"
from src.trackers.demo import DONE_HALF, HELPDESK, REFUSED_ID, REFUSED_MESSAGE
from src.trackers.registry import create_provider_for_row

_log = logging.getLogger("test_tracker_clear_values")

ASSIGNED, DESCRIPTION, PRIORITY, STATE = (
    "System.AssignedTo", "System.Description", "Microsoft.VSTS.Common.Priority",
    "System.State")

CLEAR = {ASSIGNED: "", DESCRIPTION: ""}
LEAVE = {ASSIGNED: None, DESCRIPTION: None, PRIORITY: None, STATE: None}


def _manager(**clients) -> TrackerManager:
    """A manager holding the given connections, by customer name."""
    manager = TrackerManager.__new__(TrackerManager)
    manager.clients, manager.log = dict(clients), _log
    return manager


def test_the_clearable_fields_are_the_assignee_and_the_description():
    assert CLEARABLE_FIELDS == {ASSIGNED, DESCRIPTION}


# ── Azure DevOps ────────────────────────────────────────────────────────────

class FakeWit:
    """Azure DevOps' work-item client: records each patch document it gets."""

    def __init__(self):
        self.patches = []

    def update_work_item(self, document, id, project=None):
        self.patches.append(document)


@pytest.fixture
def azure():
    """(manager, fake client) for an Azure DevOps customer, Acme."""
    provider = create_provider_for_row({
        "customer_name": "Acme", "pat_token": "pat", "org_url": "acme",
        "tracker_project": "Platform", "integration_type": "devops"}, _log)
    provider.wit_client = FakeWit()
    return _manager(Acme=provider), provider.wit_client


def test_azure_clears_with_an_add_of_the_empty_value(azure):
    manager, wit = azure

    ok, _ = manager.update_work_item_fields("Acme", 7, CLEAR)

    assert ok
    assert wit.patches == [[
        {"op": "add", "path": "/fields/System.AssignedTo", "value": ""},
        {"op": "add", "path": "/fields/System.Description", "value": ""},
    ]]


def test_azure_keeps_the_markdown_format_on_an_emptied_description(azure):
    manager, wit = azure

    assert manager.update_work_item_fields("Acme", 7, {DESCRIPTION: ""}, markdown=True)[0]

    assert wit.patches == [[
        {"op": "add", "path": "/fields/System.Description", "value": ""},
        {"op": "add", "path": "/multilineFieldsFormat/System.Description",
         "value": "Markdown"},
    ]]


def test_azure_sends_nothing_for_none_or_a_left_out_key(azure):
    manager, wit = azure

    assert manager.update_work_item_fields("Acme", 7, LEAVE, markdown=True) == (
        True, "No changes needed for work item 7")
    assert manager.update_work_item_fields("Acme", 7, {}, markdown=True)[0]
    assert wit.patches == []  # not even the description's format

    assert manager.update_work_item_fields("Acme", 7, {**LEAVE, PRIORITY: 2})[0]
    assert wit.patches == [[
        {"op": "add", "path": "/fields/Microsoft.VSTS.Common.Priority", "value": 2}]]


def test_azure_leaves_a_field_that_cannot_be_empty(azure):
    manager, wit = azure

    assert manager.update_work_item_fields("Acme", 7, {STATE: "", ASSIGNED: ""})[0]

    assert wit.patches == [[{"op": "add", "path": "/fields/System.AssignedTo", "value": ""}]]


# ── Jira ────────────────────────────────────────────────────────────────────

SITE = "https://myteam.atlassian.net"


class FakeJira:
    """Jira Cloud's REST API in place of requests.request: records each call
    as (method, path, JSON body) and answers as Jira does."""

    def __init__(self):
        self.calls = []

    def __call__(self, method, url, **kw):
        path = url.removeprefix(SITE)
        self.calls.append((method, path, kw.get("json")))
        if path.startswith("/rest/api/3/user/assignable/search"):
            body = [{"accountId": "abc123", "displayName": "Alice"}]
        elif path.endswith("?fields=status"):
            body = {"fields": {"status": {"name": "To Do"}}}
        elif method == "GET" and path.endswith("/transitions"):
            body = {"transitions": [{"id": "31", "to": {"name": "Done"}}]}
        else:
            body = None  # an edit answers 204, no content
        return SimpleNamespace(
            text="" if body is None else json.dumps(body),
            json=lambda: body, raise_for_status=lambda: None)


@pytest.fixture
def jira(monkeypatch):
    """(manager, fake HTTP layer) for a Jira customer, Jira Co."""
    provider = create_provider_for_row({
        "customer_name": "Jira Co", "pat_token": "me@example.com:secrettoken",
        "org_url": "myteam.atlassian.net", "tracker_project": "ABC",
        "integration_type": "jira"}, _log)
    provider.project_key = "ABC"
    fake = FakeJira()
    monkeypatch.setattr(requests, "request", fake)
    return _manager(**{"Jira Co": provider}), fake


def test_jira_clears_with_null(jira):
    manager, fake = jira

    ok, _ = manager.update_work_item_fields("Jira Co", 10001, CLEAR)

    assert ok
    # One edit, and no user lookup for an empty assignee.
    assert fake.calls == [
        ("PUT", "/rest/api/3/issue/10001", {"fields": {"description": None, "assignee": None}}),
    ]


def test_jira_sends_nothing_for_none_or_a_left_out_key(jira):
    manager, fake = jira

    assert manager.update_work_item_fields("Jira Co", 10001, LEAVE) == (
        True, "No changes needed for work item 10001")
    assert manager.update_work_item_fields("Jira Co", 10001, {})[0]
    assert fake.calls == []

    assert manager.update_work_item_fields("Jira Co", 10001, {**LEAVE, PRIORITY: 3})[0]
    assert fake.calls == [
        ("PUT", "/rest/api/3/issue/10001", {"fields": {"priority": {"name": "Medium"}}})]


def test_jira_clears_beside_a_transition(jira):
    manager, fake = jira

    ok, _ = manager.update_work_item_fields("Jira Co", 10001, {ASSIGNED: "", STATE: "Done"})

    assert ok
    assert fake.calls[0] == ("PUT", "/rest/api/3/issue/10001", {"fields": {"assignee": None}})
    assert fake.calls[-1] == (
        "POST", "/rest/api/3/issue/10001/transitions", {"transition": {"id": "31"}})


# ── the Demo tracker ────────────────────────────────────────────────────────

@pytest.fixture
def demo(monkeypatch):
    """A manager with both Demo flavours: Demo Webshop and Demo Helpdesk."""
    monkeypatch.setenv("WORKTIMER_DEMO", "1")
    clients = {}
    for name, project in (("Demo Webshop", None), ("Demo Helpdesk", HELPDESK)):
        provider = create_provider_for_row({
            "customer_name": name, "integration_type": "demo", "pat_token": None,
            "org_url": None, "tracker_project": project}, _log)
        provider.connect()
        clients[name] = provider
    return _manager(**clients)


def _item(manager, customer, wid):
    return manager.clients[customer].fetch_work_items().set_index("id").loc[wid]


@pytest.mark.parametrize("customer, wid", [("Demo Webshop", 103), ("Demo Helpdesk", 102)])
def test_the_demo_clears_the_assignee_and_the_description(demo, customer, wid):
    before = _item(demo, customer, wid)
    assert before["assigned_to"] and before["description"]

    ok, _ = demo.update_work_item_fields(customer, wid, CLEAR)

    assert ok
    after = _item(demo, customer, wid)
    assert (after["assigned_to"], after["description"]) == ("", "")
    assert (after["state"], after["priority"]) == (before["state"], before["priority"])
    ok, description, _, live = demo.get_description(customer, wid)
    assert ok and description == "" and live["assigned_to"] == ""


@pytest.mark.parametrize("customer, wid", [("Demo Webshop", 103), ("Demo Helpdesk", 102)])
def test_the_demo_changes_nothing_for_none_or_a_left_out_key(demo, customer, wid):
    before = _item(demo, customer, wid)

    assert demo.update_work_item_fields(customer, wid, LEAVE) == (
        True, f"No changes needed for work item {wid}")
    assert demo.update_work_item_fields(customer, wid, {})[0]

    assert _item(demo, customer, wid).equals(before)  # the changed date too


def test_a_clear_keeps_a_webshop_story_in_its_done_half(demo):
    wid = 113
    assert wid in DONE_HALF and _item(demo, "Demo Webshop", wid)["assigned_to"]

    assert demo.update_work_item_fields("Demo Webshop", wid, {ASSIGNED: ""})[0]

    item = _item(demo, "Demo Webshop", wid)
    assert (item["assigned_to"], item["board_column_done"]) == ("", 1)


def test_the_refused_story_clears_only_without_a_state_change(demo):
    before = _item(demo, "Demo Webshop", REFUSED_ID)

    assert demo.update_work_item_fields(
        "Demo Webshop", REFUSED_ID, {**CLEAR, STATE: "Closed"}) == (False, REFUSED_MESSAGE)
    assert _item(demo, "Demo Webshop", REFUSED_ID).equals(before)

    assert demo.update_work_item_fields("Demo Webshop", REFUSED_ID, CLEAR)[0]
    assert _item(demo, "Demo Webshop", REFUSED_ID)["description"] == ""


def test_a_helpdesk_clear_stays_when_its_transition_is_refused(demo):
    ok, message = demo.update_work_item_fields(
        "Demo Helpdesk", 102, {ASSIGNED: "", STATE: "To Do"})

    assert ok and message.startswith(
        "Updated work item 102 — The workflow allows no move from 'In Review'")
    item = _item(demo, "Demo Helpdesk", 102)
    assert (item["assigned_to"], item["state"]) == ("", "In Review")
