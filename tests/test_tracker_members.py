"""Azure DevOps' Fetch members (spec next-ui-build-8, D4): every team of every
project the customer links (the main one and the extra ones), paged with
`$top` / `$skip` until a page comes back short, each person once by unique
name, sorted by display name — against a faked HTTP layer."""

import base64
import logging
from types import SimpleNamespace
from urllib.parse import parse_qs, unquote, urlsplit

import pytest

from src import tracker_manager
from src.trackers.azure import AzureDevOpsProvider  # noqa: F401 — registers "devops"
from src.trackers.registry import create_provider_for_row
from src.tracker_manager import AzureDevOpsClient, TrackerManager

_log = logging.getLogger("test_tracker_members")

TOKEN = "s3cret-token"


def _person(display, unique):
    return {"identity": {"displayName": display, "uniqueName": unique, "id": unique}}


def _group(display):
    return {"identity": {"displayName": display, "uniqueName": f"[x]\\{display}",
                         "isContainer": True}}


def _answer(status, body):
    return SimpleNamespace(status_code=status, json=lambda: body)


class FakeAzure:
    """Azure DevOps' teams and team-members listings over `teams` {project:
    {team id: [members]}}: each request answers the `$top` / `$skip` slice
    it asks for. `refuse` lists projects that answer 401; `ignore_skip`
    answers the first page every time. Records every request."""

    def __init__(self, teams, refuse=(), ignore_skip=False):
        self.teams, self.refuse, self.ignore_skip = teams, set(refuse), ignore_skip
        self.requests = []

    def get(self, url, headers=None, timeout=None):
        self.requests.append((url, headers))
        parsed = urlsplit(url)
        query = parse_qs(parsed.query)
        assert query["api-version"] == ["7.1"]
        top, skip = int(query["$top"][0]), int(query["$skip"][0])
        parts = [unquote(p) for p in parsed.path.split("/")]
        at = parts.index("projects")
        project = parts[at + 1]
        if project in self.refuse:
            return _answer(401, {"message": "TF400813: not authorized"})
        if len(parts) == at + 3:  # …/projects/<project>/teams
            values = [{"id": t, "name": t} for t in self.teams[project]]
        else:  # …/projects/<project>/teams/<team>/members
            values = self.teams[project][parts[at + 3]]
        if self.ignore_skip:
            skip = 0
        return _answer(200, {"count": len(values[skip:skip + top]),
                             "value": values[skip:skip + top]})

    def pages(self, path):
        """The ($top, $skip) of each request for `path` (…/teams or a team's
        …/members), in order."""
        found = []
        for url, _ in self.requests:
            parsed = urlsplit(url)
            if unquote(parsed.path).endswith(path):
                query = parse_qs(parsed.query)
                found.append((int(query["$top"][0]), int(query["$skip"][0])))
        return found


@pytest.fixture
def azure(monkeypatch):
    """Connect an Azure DevOps customer (main Platform, extra Mobile App)
    against a fake SDK, with `requests.get` answered by a FakeAzure; returns
    (provider, server)."""

    def _azure(teams, extra=("Mobile App",), page=2, **server_options):
        core = SimpleNamespace(get_projects=lambda: [
            SimpleNamespace(name=n) for n in ("Platform", "Mobile App", "Data")])

        class FakeConnection:
            def __init__(self, base_url, creds):
                self.clients = SimpleNamespace(get_core_client=lambda: core,
                                               get_work_item_tracking_client=SimpleNamespace)

        monkeypatch.setattr(tracker_manager, "Connection", FakeConnection)
        monkeypatch.setattr(AzureDevOpsClient, "_MEMBER_PAGE", page)
        server = FakeAzure(teams, **server_options)
        monkeypatch.setattr(tracker_manager.requests, "get", server.get)
        provider = create_provider_for_row({
            "customer_name": "Acme", "pat_token": TOKEN, "org_url": "acme",
            "tracker_project": "Platform", "extra_tracker_projects": list(extra),
            "integration_type": "devops"}, _log)
        provider.connect()
        return provider, server

    return _azure


ANNA = _person("anna Ek", "anna@acme.test")
BEA = _person("Bea Lind", "bea@acme.test")
CARL = _person("Carl Berg", "carl@acme.test")
DAN = _person("Dan Holm", "dan@acme.test")

TEAMS = {
    "Platform": {
        "Core": [BEA, ANNA, _group("Platform Admins")],  # two pages of 2
        "Web": [CARL, ANNA],                              # one full page, then an empty one
        "Ops": [],
    },
    "Mobile App": {
        # Anna again, her unique name in other letters: still one person.
        "Apps": [_person("anna Ek", "ANNA@acme.test"), DAN],
    },
}


def test_every_team_of_every_project_is_read_page_by_page_each_person_once(azure):
    provider, server = azure(TEAMS)

    ok, names = provider.list_members()

    assert ok is True
    assert names == ["anna Ek", "Bea Lind", "Carl Berg", "Dan Holm"]  # by display name
    assert provider.projects == ["Platform", "Mobile App"]
    assert server.pages("/projects/Platform/teams") == [(2, 0), (2, 2)]  # 3 teams: 2 + 1
    assert server.pages("/teams/Core/members") == [(2, 0), (2, 2)]
    assert server.pages("/teams/Web/members") == [(2, 0), (2, 2)]  # 2, then a short 0
    assert server.pages("/teams/Ops/members") == [(2, 0)]
    assert server.pages("/projects/Mobile App/teams") == [(2, 0)]
    assert server.pages("/teams/Apps/members") == [(2, 0), (2, 2)]


def test_two_people_of_one_display_name_are_listed_once(azure):
    """The list holds display names and a contact stores one: two rows of
    one name couldn't be told apart. Names are compared case aside, and the
    first one met is kept: the main project's, then teams and members in
    Azure's order — here Platform's "anna Ek", not Mobile App's "Anna Ek"."""
    provider, _ = azure({
        "Platform": {"Core": [_person("Eva Sund", "eva@acme.test"), ANNA]},
        "Mobile App": {"Apps": [_person("Eva Sund", "eva.sund@other.test"),
                                _person("Anna Ek", "anna.ek@other.test")]},
    })

    assert provider.list_members() == (True, ["anna Ek", "Eva Sund"])


def test_the_project_names_are_encoded_and_the_token_only_goes_in_the_header(azure):
    provider, server = azure(TEAMS)

    provider.list_members()

    urls = [url for url, _ in server.requests]
    assert any("/projects/Mobile%20App/teams?" in url for url in urls)
    assert all(TOKEN not in url for url in urls)
    expected = "Basic " + base64.b64encode(f":{TOKEN}".encode()).decode()
    assert {headers["Authorization"] for _, headers in server.requests} == {expected}


def test_azures_own_page_size_reads_a_big_team_in_two_pages(azure):
    crowd = [_person(f"Person {n:03}", f"p{n}@acme.test") for n in range(150)]
    provider, server = azure({"Platform": {"All": crowd}}, extra=(), page=100)

    ok, names = provider.list_members()

    assert ok is True and len(names) == 150
    assert names[0] == "Person 000" and names[-1] == "Person 149"
    assert server.pages("/teams/All/members") == [(100, 0), (100, 100)]


def test_a_project_whose_teams_cant_be_read_is_left_out_with_a_warning(azure, caplog):
    provider, _ = azure(TEAMS, refuse={"Mobile App"})
    caplog.clear()  # connecting logs its own warnings (no process to read)

    with caplog.at_level(logging.WARNING, logger=_log.name):
        ok, names = provider.list_members()

    assert ok is True
    assert names == ["anna Ek", "Bea Lind", "Carl Berg"]  # Dan was only in Mobile App
    assert [r.levelno for r in caplog.records] == [logging.WARNING]
    assert caplog.records[0].getMessage() == (
        "Could not read the teams of DevOps project 'Mobile App' "
        "(HTTP 401: TF400813: not authorized); its members are left out")


def test_when_no_project_answers_the_error_is_returned_as_before(azure, caplog):
    provider, _ = azure(TEAMS, refuse={"Platform", "Mobile App"})
    caplog.clear()

    with caplog.at_level(logging.WARNING, logger=_log.name):
        ok, message = provider.list_members()

    assert ok is False
    assert message == "Error listing members: HTTP 401: TF400813: not authorized"
    assert [(r.levelno, r.getMessage()) for r in caplog.records] == [
        (logging.ERROR, "Member listing failed: HTTP 401: TF400813: not authorized")]


def test_a_listing_that_never_ends_stops_at_the_page_cap(azure, monkeypatch, caplog):
    monkeypatch.setattr(AzureDevOpsClient, "_MEMBER_MAX_PAGES", 3)
    provider, server = azure({"Platform": {"Core": [ANNA, BEA]}}, extra=(), ignore_skip=True)

    with caplog.at_level(logging.WARNING, logger=_log.name):
        ok, names = provider.list_members()

    assert ok is True and names == ["anna Ek", "Bea Lind"]
    assert server.pages("/teams/Core/members") == [(2, 0), (2, 2), (2, 4)]
    assert "the listing did not end" in caplog.text


def test_the_manager_asks_the_customers_own_connection(azure):
    provider, _ = azure(TEAMS)
    manager = TrackerManager.__new__(TrackerManager)
    manager.clients, manager.log = {"Acme": provider}, _log

    assert manager.list_members("Acme") == (
        True, ["anna Ek", "Bea Lind", "Carl Berg", "Dan Holm"])
    assert manager.list_members("Beta") == (False, "No tracker connection for Beta")
