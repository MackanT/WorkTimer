"""The Demo tracker in the schema (migration 0010, spec next-ui-build-1 B14):
trackers' integration_type allows 'demo' besides Azure DevOps and Jira, and
still refuses any other type. On a migrated database, as the app writes it
(PgDatabase as user 1).
"""

import pytest

psycopg = pytest.importorskip("psycopg")
from psycopg import errors  # noqa: E402

pytestmark = pytest.mark.postgres


def test_a_demo_tracker_is_stored(db):
    db.insert_tracker("Demo board", "demo", org_url="https://demo.invalid",
                      pat_token="no token needed")

    trackers = db.get_tracker_types().set_index("tracker_name")
    assert trackers.loc["Demo board", "itype"] == "demo"


@pytest.mark.parametrize("integration_type", ["devops", "jira"])
def test_azure_devops_and_jira_trackers_are_still_stored(db, integration_type):
    db.insert_tracker("Board", integration_type, org_url="https://example.invalid")

    assert db.get_tracker_types().set_index("tracker_name").loc["Board", "itype"] == \
        integration_type


@pytest.mark.parametrize("integration_type", ["github", "Demo", ""])
def test_another_type_is_still_refused(db, integration_type):
    with pytest.raises(errors.CheckViolation):
        db.execute_query("insert into trackers (tracker_name, integration_type) values (%s, %s)",
                         ("Board", integration_type))

    assert db.get_tracker_types().empty


def test_a_tracker_cannot_be_changed_to_another_type(db):
    db.insert_tracker("Demo board", "demo", org_url="https://demo.invalid")

    with pytest.raises(errors.CheckViolation):
        db.update_tracker("Demo board", integration_type="github")

    assert db.get_tracker_types().set_index("tracker_name").loc["Demo board", "itype"] == "demo"
