"""Tracker token-expiry: the trackers.token_expires column, its CRUD
plumbing, and the warning classifier behind the once-a-day startup toast."""

from datetime import date

import pandas as pd
import pytest

from src.helpers import token_expiry_level


TODAY = date(2026, 9, 15)


def test_expiry_level_classification():
    assert token_expiry_level("2026-09-10", TODAY) == ("expired", -5)
    assert token_expiry_level("2026-09-15", TODAY) == ("critical", 0)
    assert token_expiry_level("2026-09-22", TODAY) == ("critical", 7)
    assert token_expiry_level("2026-09-23", TODAY) == ("warning", 8)
    assert token_expiry_level("2026-10-15", TODAY) == ("warning", 30)
    assert token_expiry_level("2026-10-16", TODAY) == ("ok", 31)


def test_expiry_level_bad_input_returns_none():
    assert token_expiry_level("", TODAY) is None
    assert token_expiry_level(None, TODAY) is None
    assert token_expiry_level("not-a-date", TODAY) is None


def _expiry(db, name):
    df = db.get_trackers().set_index("tracker_name")
    value = df.loc[name, "token_expires"]
    return None if pd.isna(value) else value


@pytest.mark.postgres
def test_insert_and_update_tracker_expiry_roundtrip(db):
    db.insert_tracker(
        "Acme (devops)", integration_type="devops",
        org_url="acme", pat_token="secret", token_expires="2027-01-31",
    )
    assert _expiry(db, "Acme (devops)") == "2027-01-31"

    # Blank = unchanged (matching the credential fields' contract).
    db.update_tracker("Acme (devops)", org_url="acme2", token_expires="")
    assert _expiry(db, "Acme (devops)") == "2027-01-31"

    db.update_tracker("Acme (devops)", token_expires="2027-06-30")
    assert _expiry(db, "Acme (devops)") == "2027-06-30"


@pytest.mark.postgres
def test_insert_tracker_without_expiry_stores_null(db):
    db.insert_tracker("Acme (devops)", org_url="acme", pat_token="secret")
    assert _expiry(db, "Acme (devops)") is None


@pytest.mark.postgres
def test_invalid_expiry_date_raises(db):
    with pytest.raises(ValueError, match="YYYY-MM-DD"):
        db.insert_tracker(
            "Acme (devops)", org_url="acme", pat_token="secret",
            token_expires="31/01/2027",
        )
