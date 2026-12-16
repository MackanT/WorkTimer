"""Tests for the pluggable tracker layer (src/trackers/)."""

import logging
from types import SimpleNamespace

import pandas as pd
import pytest
import requests
from azure.devops.exceptions import AzureDevOpsServiceError

from src.trackers.azure import AzureDevOpsProvider
from src.trackers.base import DEFAULT_TYPE_HIERARCHY, WORK_ITEM_COLUMNS
from src.trackers.registry import create_provider_for_row, get_provider_class
from src.tracker_manager import TrackerManager

_log = logging.getLogger("test_trackers")


def _row(**over):
    base = {
        "customer_name": "Acme",
        "pat_token": "secret",
        "org_url": "acme-org",
        "tracker_project": None,
        "integration_type": "devops",
    }
    base.update(over)
    return base


# ── registry ────────────────────────────────────────────────────────────────

def test_devops_provider_is_registered():
    assert get_provider_class("devops") is AzureDevOpsProvider


def test_unknown_integration_type_returns_none():
    assert create_provider_for_row(_row(integration_type="jira"), _log) is None


def test_missing_integration_type_defaults_to_devops():
    p = create_provider_for_row(_row(integration_type=None), _log)
    assert isinstance(p, AzureDevOpsProvider)


def test_missing_credentials_returns_none():
    assert create_provider_for_row(_row(pat_token=""), _log) is None
    assert create_provider_for_row(_row(org_url="none"), _log) is None


# ── the azure provider ──────────────────────────────────────────────────────

def test_from_customer_row_builds_org_url_and_customer():
    p = create_provider_for_row(_row(), _log)
    assert p.organization_url == "https://dev.azure.com/acme-org"
    assert p.customer_name == "Acme"
    assert p.type_hierarchy() == ("Epic", "Feature", "User Story")
    assert p.type_hierarchy() == DEFAULT_TYPE_HIERARCHY


def test_owns_attachment_url_guards_foreign_hosts():
    p = create_provider_for_row(_row(), _log)
    ours = "https://dev.azure.com/acme-org/_apis/wit/attachments/abc"
    assert p.owns_attachment_url(ours)
    assert not p.owns_attachment_url(
        "https://dev.azure.com/other-org/_apis/wit/attachments/abc"
    )
    assert not p.owns_attachment_url("https://dev.azure.com/acme-org/other/path")


def test_fetch_work_items_normalizes_to_canonical_schema(monkeypatch):
    p = create_provider_for_row(_row(), _log)
    items = [
        SimpleNamespace(id=1, fields={
            "System.WorkItemType": "Epic", "System.Title": "Big",
            "System.State": "Active", "System.BoardColumn": "Doing",
            "System.ChangedDate": "2026-01-01",
        }),
        SimpleNamespace(id=2, fields={
            "System.WorkItemType": "User Story", "System.Title": "Small",
            "System.State": "New", "System.Parent": 1,
            "System.BoardColumnDone": True,
            "System.AssignedTo": {"displayName": "Dev"},
            "Microsoft.VSTS.Common.Priority": 2,
            "System.Description": "<p>Fix the <b>login&nbsp;flow</b></p>",
        }),
        SimpleNamespace(id=3, fields={"System.WorkItemType": "Test Case"}),  # filtered
    ]
    monkeypatch.setattr(
        p, "get_workitem_level", lambda **kw: (True, items)
    )
    df = p.fetch_work_items()
    assert list(df.columns) == WORK_ITEM_COLUMNS
    assert len(df) == 2  # Test Case excluded
    epic = df[df["id"] == 1].iloc[0]
    story = df[df["id"] == 2].iloc[0]
    assert epic["customer_name"] == "Acme"
    assert pd.isna(epic["parent_id"])         # root level has no parent
    assert story["parent_id"] == 1
    assert story["board_column_done"] == 1
    assert story["assigned_to"] == "Dev"
    # Description cached as searchable plain text: tags stripped, entities decoded.
    assert story["description"] == "Fix the login flow"
    assert epic["description"] == ""


def test_fetch_work_items_empty_result(monkeypatch):
    p = create_provider_for_row(_row(), _log)
    monkeypatch.setattr(p, "get_workitem_level", lambda **kw: (True, []))
    df = p.fetch_work_items()
    assert df.empty and list(df.columns) == WORK_ITEM_COLUMNS


class _Wit:
    """The work-item-tracking client: its WIQL query answers `answer` — a
    list of ids, or an exception it raises."""

    def __init__(self, answer):
        self.answer = answer

    def query_by_wiql(self, wiql):
        if isinstance(self.answer, Exception):
            raise self.answer
        return SimpleNamespace(work_items=[SimpleNamespace(id=i) for i in self.answer])

    def get_work_items(self, ids, expand=None):
        return [SimpleNamespace(id=i, fields={
            "System.WorkItemType": "User Story", "System.Title": f"Item {i}",
            "System.TeamProject": "Platform"}) for i in ids]


def _provider_answering(answer, customer="Acme"):
    p = create_provider_for_row(_row(customer_name=customer), _log)
    p.wit_client, p.project_name, p.projects = _Wit(answer), "Platform", ["Platform"]
    return p


FETCH_FAILURES = {
    "provider error": AzureDevOpsServiceError(SimpleNamespace(
        message="TF400813: not authorized", inner_exception=None, exception_id=None,
        type_name=None, type_key="UnauthorizedRequestException", error_code=0,
        event_id=0, custom_properties=None)),
    "http error": requests.HTTPError("503 Server Error: Service Unavailable"),
    "expired token": Exception("Your Personal Access Token has expired."),
    "exception": ConnectionError("connection reset"),
}


@pytest.mark.parametrize("failure", FETCH_FAILURES)
def test_a_failed_fetch_raises_instead_of_looking_like_no_items(failure):
    """An empty frame means the customer has no items; a fetch that failed
    must not look like that, or the sync would count it as done."""
    with pytest.raises(RuntimeError, match="Error fetching work items"):
        _provider_answering(FETCH_FAILURES[failure]).fetch_work_items()


def test_a_customer_with_no_items_is_an_empty_frame():
    df = _provider_answering([]).fetch_work_items()
    assert df.empty and list(df.columns) == WORK_ITEM_COLUMNS
    assert _provider_answering([]).get_workitem_level() == (False, "No work items found.")


# ── the provider-neutral manager ────────────────────────────────────────────

def test_manager_builds_clients_via_registry(monkeypatch):
    monkeypatch.setattr(AzureDevOpsProvider, "connect", lambda self: None)
    df = pd.DataFrame([_row(), _row(customer_name="Beta", org_url="beta-org")])
    mgr = TrackerManager(df, _log)
    assert set(mgr.clients) == {"Acme", "Beta"}
    assert all(isinstance(c, AzureDevOpsProvider) for c in mgr.clients.values())


def test_manager_skips_unknown_provider_and_failed_connect(monkeypatch):
    def _boom(self):
        raise Exception("bad credentials")

    monkeypatch.setattr(AzureDevOpsProvider, "connect", _boom)
    df = pd.DataFrame([_row(), _row(customer_name="J", integration_type="jira")])
    mgr = TrackerManager(df, _log)
    assert mgr.clients == {}  # jira unknown, Acme failed to connect


def test_manager_concats_provider_frames(monkeypatch):
    monkeypatch.setattr(AzureDevOpsProvider, "connect", lambda self: None)
    mgr = TrackerManager(pd.DataFrame([_row()]), _log)
    fake = pd.DataFrame([dict.fromkeys(WORK_ITEM_COLUMNS, None)])
    monkeypatch.setattr(
        mgr.clients["Acme"], "fetch_work_items", lambda **kw: fake
    )
    status, df, failed = mgr.get_epics_feature_df()
    assert status and len(df) == 1 and failed == set()


@pytest.mark.parametrize("failure", FETCH_FAILURES)
def test_the_manager_reports_a_failed_customer_and_returns_the_others(failure):
    """Beta's items still load; Acme is reported failed — not as a customer
    without items. Gamma really has none: not failed."""
    mgr = TrackerManager.__new__(TrackerManager)
    mgr.log = _log
    mgr.clients = {"Acme": _provider_answering(FETCH_FAILURES[failure]),
                   "Beta": _provider_answering([7, 8], customer="Beta"),
                   "Gamma": _provider_answering([], customer="Gamma")}

    status, df, failed = mgr.get_epics_feature_df()

    assert status and failed == {"Acme"}
    assert df["customer_name"].tolist() == ["Beta", "Beta"] and df["id"].tolist() == [7, 8]


# ── compat ──────────────────────────────────────────────────────────────────

def test_legacy_imports_still_work():
    from src.tracker_manager import AzureDevOpsClient, TrackerManager as M, _choose_project  # noqa

    assert issubclass(AzureDevOpsProvider, AzureDevOpsClient)
