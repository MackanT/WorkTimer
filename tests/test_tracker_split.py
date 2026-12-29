"""Trackers and customers: the trackers table's CRUD (PATs encrypted at
rest), Jira's split credentials, linking customers to a tracker, and the
connection join the tracker engine starts from.

(How the 5.x importer's engine moves an older file's per-customer
credentials into trackers is in test_database.py.)"""

import logging

import pytest
import yaml

from src.pat_crypto import decrypt_pat

_log = logging.getLogger("test_tracker_split")


def _linked(db, customer="C1"):
    """The name of the tracker the customer is linked to, or None."""
    df = db.get_current_customer_details().set_index("customer_name")
    name = df.loc[customer, "tracker_name"]
    return name if isinstance(name, str) else None


@pytest.mark.postgres
def test_tracker_crud_encrypts_pat(db):
    db.insert_tracker("RF Azure", "devops", "rforg", "azure-pat")
    tid = db.get_tracker_id("RF Azure")
    assert tid

    stored = db.fetch_query("select pat_token from trackers").iloc[0, 0]
    assert stored.startswith("enc:")
    assert decrypt_pat(stored, db.db_file, _log) == "azure-pat"

    with pytest.raises(ValueError):
        db.insert_tracker("RF Azure")  # duplicate name refused

    db.update_tracker("RF Azure", new_tracker_name="RF ADO",
                      integration_type="devops", org_url="rforg2",
                      pat_token="new-pat")
    row = db.fetch_query(
        "select tracker_name, org_url, pat_token from trackers"
    ).iloc[0]
    assert row["tracker_name"] == "RF ADO" and row["org_url"] == "rforg2"
    assert decrypt_pat(row["pat_token"], db.db_file, _log) == "new-pat"

    # Saving the enc: value back (form pre-fill) must not double-encrypt.
    db.update_tracker("RF ADO", pat_token=row["pat_token"])
    same = db.fetch_query("select pat_token from trackers").iloc[0, 0]
    assert same == row["pat_token"]


@pytest.mark.postgres
def test_jira_split_credentials_pack_and_merge(db):
    # Add with split Jira fields → packed email:token, site → org_url.
    db.insert_tracker(
        "J", "jira", jira_site="x.atlassian.net",
        jira_email="me@x.com", jira_api_token="tok1",
    )
    itype, org, pat = db.get_tracker_credentials("J")
    assert (itype, org, pat) == ("jira", "x.atlassian.net", "me@x.com:tok1")
    stored = db.fetch_query(
        "select pat_token from trackers where tracker_name='J'"
    ).iloc[0, 0]
    assert stored.startswith("enc:")

    # Token-only rotation keeps the stored email.
    db.update_tracker("J", jira_api_token="tok2")
    assert db.get_tracker_credentials("J")[2] == "me@x.com:tok2"

    # Email-only change keeps the stored token.
    db.update_tracker("J", jira_email="new@x.com")
    assert db.get_tracker_credentials("J")[2] == "new@x.com:tok2"

    # Blank credential fields leave everything unchanged.
    db.update_tracker("J", jira_email="", jira_api_token="", jira_site="")
    assert db.get_tracker_credentials("J") == (
        "jira", "x.atlassian.net", "new@x.com:tok2"
    )

    db.update_tracker("J", jira_site="y.atlassian.net")
    assert db.get_tracker_credentials("J")[1] == "y.atlassian.net"


@pytest.mark.postgres
def test_get_tracker_credentials_missing(db):
    assert db.get_tracker_credentials("nope") is None


@pytest.mark.postgres
def test_get_customer_tracker_names(db):
    db.insert_tracker("T1", "devops", "org", "pat")
    db.insert_customer("C1", "2026-01-01", 100, tracker_name="T1")
    db.insert_customer("C2", "2026-01-01", 100)  # unlinked → absent
    assert db.get_customer_tracker_names() == {"C1": "T1"}


def test_tracker_defaults_roundtrip(tmp_path):
    from src.tracker_defaults import defaults_for, load_tracker_defaults

    assert load_tracker_defaults(tmp_path) == {}
    data = {"Test (jira)": {
        "*": {"priority": 3, "source": "Teams"},
        "Story": {"state": "To Do", "priority": 2},
    }}
    # Written as a whole here; the app saves one entry at a time
    # (work_item_settings.save_form_defaults, tests/test_work_item_settings.py).
    (tmp_path / "tracker_defaults.yml").write_text(
        yaml.safe_dump({"trackers": data}, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    loaded = load_tracker_defaults(tmp_path)
    assert loaded == data

    # Effective defaults: "*" overlaid by the level's own entry per field.
    assert defaults_for(loaded, "Test (jira)", "Story") == {
        "priority": 2, "source": "Teams", "state": "To Do",
    }
    assert defaults_for(loaded, "Test (jira)", "Epic") == {
        "priority": 3, "source": "Teams",
    }
    assert defaults_for(loaded, "unknown", "Story") == {}

    # A legacy FLAT entry (fields directly under the tracker) normalises
    # to the "*" level.
    (tmp_path / "tracker_defaults.yml").write_text(
        "trackers:\n  Old:\n    state: New\n    priority: 1\n",
        encoding="utf-8",
    )
    assert load_tracker_defaults(tmp_path) == {
        "Old": {"*": {"state": "New", "priority": 1}}
    }

    # Corrupt file degrades to no defaults instead of breaking the form.
    (tmp_path / "tracker_defaults.yml").write_text("::: not yaml [",
                                                   encoding="utf-8")
    assert load_tracker_defaults(tmp_path) == {}


@pytest.mark.postgres
def test_delete_tracker_detaches_customers(db):
    db.insert_tracker("T1", "devops", "org", "pat")
    db.insert_customer("C1", "2026-01-01", 100, tracker_name="T1")
    assert _linked(db) == "T1"

    db.delete_tracker("T1")
    assert db.fetch_query("select count(*) from trackers").iloc[0, 0] == 0
    assert _linked(db) is None  # the link is cleared, the customer stays

    with pytest.raises(ValueError):
        db.delete_tracker("T1")  # already gone


@pytest.mark.postgres
def test_a_raise_keeps_the_tracker_link(db):
    db.insert_tracker("T1", "devops", "org", "pat")
    db.insert_customer("C1", "2026-01-01", 100, tracker_name="T1")
    # A wage change is a new wage period; the tracker is not re-picked.
    db.insert_customer("C1", "2026-06-01", 120)
    [wage] = db.get_data_input_list()["wage"]
    assert wage == 120
    assert _linked(db) == "T1"


@pytest.mark.postgres
def test_update_customer_links_and_unlinks(db):
    db.insert_tracker("T1", "devops", "org", "pat")
    db.insert_tracker("T2", "jira", "site", "e@x:tok")
    db.insert_customer("C1", "2026-01-01", 100, tracker_name="T1")

    db.update_customer("C1", "C1", tracker_name="T2")
    assert _linked(db) == "T2"

    db.update_customer("C1", "C1", tracker_name="")  # unlink
    assert _linked(db) is None


@pytest.mark.postgres
def test_connections_come_from_the_linked_tracker(db):
    db.insert_tracker("T1", "jira", "site.atlassian.net", "e@x.com:tok")
    db.insert_customer("C1", "2026-01-01", 100, tracker_name="T1")
    db.insert_customer("C3", "2026-01-01", 100)  # no tracker: no connection

    df = db.get_tracker_connections().set_index("customer_name")
    assert list(df.index) == ["C1"]
    assert df.loc["C1", "org_url"] == "site.atlassian.net"
    assert df.loc["C1", "integration_type"] == "jira"
    assert decrypt_pat(df.loc["C1", "pat_token"], db.db_file, _log) == "e@x.com:tok"
