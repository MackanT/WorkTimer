"""A raise must not reset the customer's settings: colour, expected work %,
the tracker and its project, and the customer's Time Tracker position.

A raise goes through the add-customer form: the customer's name, a start date
and the new wage, with the other fields blank. On Postgres that is a new wage
period of the same customer, and the blanks change nothing (the first part).

Regression (5.1.2): in 5.x (SQLite) a raise created a new customer version,
and before 5.1.2 only the tracker link was carried over — colour, expected
work %, the tracker project and the position were cleared, and with no project
configured the tracker silently fell back to the organisation's first project.
``Database._restore_settings_cleared_by_raises`` repairs that at start-up, and
the 5.x importer (src/importer_v5.py) runs it on every 5.x file before reading
it — so the repair's tests (the second part) run on that SQLite engine
(`sqlite_db`).
"""

import pytest


def _acme_on_jira(db):
    db.insert_tracker("Alpha Jira", "jira", jira_site="https://a.atlassian.net",
                      jira_email="a@b.c", jira_api_token="t")
    db.insert_customer("Acme", "2026-01-01", 1000, tracker_name="Alpha Jira",
                       tracker_project="PLAT", expected_work_pct=40,
                       color="#ff0000", integration_type="jira")


def _raise_via_add_form(db, wage=1200, **fields):
    """What the add form sends for a raise: name, start date and wage, with
    the optional fields blank unless given."""
    kwargs = {"tracker_name": None, "expected_work_pct": None, "color": ""}
    kwargs.update(fields)
    db.insert_customer("Acme", "2026-09-01", wage, **kwargs)


def _tracker_order(db) -> list[str]:
    df = db.get_customer_ui_list("20260101", "20261231")
    return list(dict.fromkeys(df["customer_name"]))


def _acme_first_of_two(db):
    _acme_on_jira(db)
    db.insert_customer("Beta", "2026-01-01", 900)
    for name in ("Acme", "Beta"):
        db.insert_project(name, "Work")
    ids = db.get_current_customers()[["customer_id", "customer_name"]]  # by name
    db.save_sort_order([(int(i), n) for i, n in ids.itertuples(index=False)], {})
    assert _tracker_order(db) == ["Acme", "Beta"]


# ── a raise (Postgres) ──────────────────────────────────────────────────────


def _current(db, name="Acme") -> dict:
    """The customer's key, latest wage and settings."""
    customers = db.get_data_input_list()
    row = customers[customers.customer_name == name].iloc[0]
    details = db.get_current_customer_details().set_index("customer_name").loc[name]
    return {"customer_id": int(row.customer_id), "wage": int(row.wage),
            **{s: details[s] for s in ("color", "expected_work_pct", "tracker_project",
                                       "tracker_name")}}


@pytest.mark.postgres
def test_raise_keeps_the_settings_the_form_leaves_blank(db):
    _acme_on_jira(db)
    before = _current(db)

    _raise_via_add_form(db)

    after = _current(db)
    assert after["customer_id"] == before["customer_id"]  # the same customer...
    assert after["wage"] == 1200
    for setting in ("color", "expected_work_pct", "tracker_project", "tracker_name"):
        assert after[setting] == before[setting], setting  # ...with the same settings
    wages = db.fetch_query("select valid_from::text, valid_to::text, wage "
                           "from customer_wages order by valid_from")
    assert [tuple(r) for r in wages.itertuples(index=False)] == [  # ...and a new wage period
        ("2026-01-01", "2026-08-31", 1000), ("2026-09-01", None, 1200)]


@pytest.mark.postgres
def test_tracker_keeps_its_project_after_a_raise(db):
    """The consequence that mattered: the tracker connection's project."""
    _acme_on_jira(db)

    _raise_via_add_form(db)

    [conn] = db.get_tracker_connections().to_dict("records")
    assert (conn["tracker_project"], conn["integration_type"]) == ("PLAT", "jira")


@pytest.mark.postgres
def test_raise_can_still_change_settings_explicitly(db):
    _acme_on_jira(db)

    _raise_via_add_form(db, color="#00ff00", expected_work_pct=0)

    after = _current(db)
    assert after["color"] == "#00ff00"
    assert after["expected_work_pct"] == 0  # an explicit 0 is kept, not carried
    assert after["tracker_project"] == "PLAT"


@pytest.mark.postgres
def test_raise_keeps_the_customers_time_tracker_position(db):
    """In 5.x before the fix the new version got the default sort_order 999,
    so a raised customer jumped to the end of the Time Tracker."""
    _acme_first_of_two(db)

    _raise_via_add_form(db)

    assert _tracker_order(db) == ["Acme", "Beta"]


@pytest.mark.postgres
def test_new_customers_still_go_last(db):
    _acme_first_of_two(db)

    db.insert_customer("Aardvark", "2026-01-01", 500)
    db.insert_project("Aardvark", "Work")

    assert _tracker_order(db) == ["Acme", "Beta", "Aardvark"]


# ── the start-up repair (the 5.x importer's engine, SQLite) ─────────────────


def _latest_version(db, name="Acme") -> dict:
    return db.fetch_query(
        "select customer_id, wage, color, expected_work_pct, tracker_project, "
        "integration_type, tracker_id from customers "
        "where customer_name = ? and is_current = 1",
        (name,),
    ).to_dict("records")[0]


def _wipe_like_before_the_fix(db):
    """Recreate the pre-5.1.2 state: the latest version's settings cleared."""
    db.execute_query(
        "update customers set color = null, expected_work_pct = null, "
        "tracker_project = null where valid_to is null"
    )


def test_startup_restores_settings_cleared_by_an_earlier_raise(sqlite_db):
    db = sqlite_db
    _acme_on_jira(db)
    _raise_via_add_form(db)
    _wipe_like_before_the_fix(db)

    db.initialize_db()  # runs at every startup

    after = _latest_version(db)
    assert (after["color"], after["expected_work_pct"], after["tracker_project"]) == (
        "#ff0000", 40, "PLAT")
    assert after["wage"] == 1200  # only the settings are restored
    db.initialize_db()  # idempotent
    assert _latest_version(db)["color"] == "#ff0000"


def test_startup_restores_through_several_raises(sqlite_db):
    db = sqlite_db
    _acme_on_jira(db)
    _raise_via_add_form(db)
    _wipe_like_before_the_fix(db)
    db.insert_customer("Acme", "2026-10-01", 1400, color="")  # another raise, carries the blanks
    _wipe_like_before_the_fix(db)

    db.initialize_db()

    assert _latest_version(db)["tracker_project"] == "PLAT"  # from the first version


def test_startup_repair_leaves_settings_cleared_on_purpose(sqlite_db):
    """Editing a customer writes its settings to every version, so a deliberate
    clear leaves no older value behind to restore."""
    db = sqlite_db
    _acme_on_jira(db)
    _raise_via_add_form(db)
    db.update_customer("Acme", "Acme", color="", tracker_project="")

    db.initialize_db()

    after = _latest_version(db)
    assert not after["color"]
    assert after["tracker_project"] is None
    assert after["expected_work_pct"] == 40


def test_startup_restores_a_position_lost_to_an_earlier_raise(sqlite_db):
    db = sqlite_db
    _acme_first_of_two(db)
    _raise_via_add_form(db)
    db.execute_query(
        "update customers set sort_order = 999 "
        "where customer_name = 'Acme' and valid_to is null"
    )
    assert _tracker_order(db) == ["Beta", "Acme"]  # the pre-fix state

    db.initialize_db()

    assert _tracker_order(db) == ["Acme", "Beta"]
