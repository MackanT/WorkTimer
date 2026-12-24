"""The Postgres data layer (src/pg_database.py, v6 Phase 2) — beyond the
characterisation tests (tests/test_char_*.py): UTC storage with local dating,
the write path's snapshot and rounding rules, the query editor's row edit
(plan step 2), soft delete, the work-item cache, and one API instance per
user.
"""

from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal

import pandas as pd
import pytest

psycopg = pytest.importorskip("psycopg")

from src import clock  # noqa: E402
from src.pg_database import (  # noqa: E402
    END_BEFORE_START,
    START_IN_THE_FUTURE,
    STOP_BEFORE_START,
    InvalidEntry,
    InvalidStart,
    InvalidStop,
    PgDatabase,
)

pytestmark = pytest.mark.postgres


def _acme(db, *projects):
    db.insert_customer("Acme", "2026-01-01", 1000)
    for p in projects or ("Build",):
        db.insert_project("Acme", p)


def _pid(db, project, customer="Acme"):
    df = db.get_data_input_list()
    row = df[(df.customer_name == customer) & (df.project_name == project)]
    return int(row.iloc[0].customer_id), int(row.iloc[0].project_id)


def _entries(db):
    return db.fetch_query(
        """
        select key_time_entry as id, fk_project, started_at, ended_at, fk_date,
               duration_hours, wage_snapshot, cost, comment, bk_work_item, deleted_at
        from time_entries order by key_time_entry
        """).to_dict("records")


# ── time: stored in UTC, dated and shown in the user's zone ────────────────


def test_an_entry_after_local_midnight_is_dated_by_its_local_day(db):
    """v6_plan §4: 00:30 in Stockholm is 22:30 UTC the previous evening — the
    entry belongs to the local day."""
    _acme(db)
    db.insert_manual_time_row(*_pid(db, "Build"), "2026-07-01 00:30", "2026-07-01 01:30")

    [e] = _entries(db)
    assert e["fk_date"] == 20260701
    assert e["started_at"].isoformat() == "2026-06-30T22:30:00+00:00"
    [shown] = db.get_completed_entries(*_pid(db, "Build"), 20260701, 20260701)["start_time"]
    assert shown == "2026-07-01 00:30:00"


@pytest.mark.parametrize("day, hours", [
    ("2026-10-25", 4.0),  # clocks go back at 03:00 — 01:00→04:00 is four real hours
    ("2026-03-29", 2.0),  # clocks go forward at 02:00 — two real hours
])
def test_durations_across_a_dst_change_are_real_hours(db, day, hours):
    """Naive local times (5.x) would bill three hours both nights."""
    _acme(db)
    db.insert_manual_time_row(*_pid(db, "Build"), f"{day} 01:00", f"{day} 04:00")

    [e] = _entries(db)
    assert e["duration_hours"] == pytest.approx(hours)
    assert e["cost"] == pytest.approx(1000 * hours)


# ── NiceGUI's end before start (decision 46) and the autumn hour (45) ──────
#
# Sunday 25 October 2026 in Stockholm: 02:00–02:59 happens twice, first in
# summer time (00:00–00:59 UTC), then in winter time (01:00–01:59 UTC).


def _utc(entry, column):
    return entry[column].astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M")


def test_niceguis_stop_before_the_timers_start_is_refused(db):
    _acme(db)
    cid, pid = _pid(db, "Build")
    db.insert_timer_start_row(cid, pid, "2026-09-01 09:00")

    with pytest.raises(InvalidStop, match=STOP_BEFORE_START):
        db.insert_time_row(cid, pid, git_id=4812, comment="never",
                           end_time="2026-09-01 08:59")

    [e] = _entries(db)  # nothing written: the timer runs on, as it was
    assert (e["ended_at"], e["duration_hours"], e["comment"], e["bk_work_item"]) == (
        None, None, None, None)


@pytest.mark.parametrize("start, end, ended, minutes", [
    # Started 02:45 in the first pass: 02:30 is the second pass.
    ("first", "2026-10-25 02:30", "2026-10-25 01:30", 45),
    # Started 02:45 in the second pass: 02:50 is the second pass too.
    ("second", "2026-10-25 02:50", "2026-10-25 01:50", 5),
])
def test_niceguis_stop_in_the_repeated_hour_is_read_after_the_start(db, start, end, ended,
                                                                    minutes):
    _acme(db)
    cid, pid = _pid(db, "Build")
    # The API's start at the device's time: 00:45 or 01:45 UTC. (A typed
    # 02:45 is the later pass up to now, decision 47: the second, by now.)
    hour = 0 if start == "first" else 1
    db.start_timer(pid, datetime(2026, 10, 25, hour, 45, tzinfo=timezone.utc))

    db.insert_time_row(cid, pid, end_time=end)

    [e] = _entries(db)
    assert _utc(e, "ended_at") == ended
    assert e["duration_hours"] == pytest.approx(minutes / 60, abs=1e-4)  # numeric(10,4)
    assert e["cost"] == pytest.approx(round(1000 * minutes / 60, 2))


def test_niceguis_stop_now_in_the_second_pass_is_the_real_moment(db, monkeypatch):
    """A stop "now" is no typed time: it is now's own moment, fold and all.
    The clock says 02:10 in the second pass (01:10 UTC; clock.now_in hands it
    out naive with fold=1): a timer started at 01:30, before the change
    (23:30 UTC the day before), ran 1 h 40 min, not 40 min."""
    from src import clock

    _acme(db)
    cid, pid = _pid(db, "Build")
    db.insert_timer_start_row(cid, pid, "2026-10-25 01:30")
    second_pass = datetime(2026, 10, 25, 1, 10, tzinfo=timezone.utc)
    monkeypatch.setattr(clock, "now_in",
                        lambda tz: second_pass.astimezone(tz).replace(tzinfo=None))

    db.insert_time_row(cid, pid)

    [e] = _entries(db)
    assert (_utc(e, "started_at"), _utc(e, "ended_at")) == ("2026-10-24 23:30",
                                                            "2026-10-25 01:10")
    assert e["duration_hours"] == pytest.approx(5 / 3, abs=1e-4)  # numeric(10,4)


def test_niceguis_stop_now_before_the_timers_start_is_refused(db, monkeypatch):
    """A start a little ahead (the API allows 2 minutes): a stop now before
    it is refused, and the timer runs on."""
    from src import clock

    _acme(db)
    cid, pid = _pid(db, "Build")
    db.insert_timer_start_row(cid, pid, "2026-09-01 09:01")
    monkeypatch.setattr(clock, "now_in", lambda tz: datetime(2026, 9, 1, 9, 0))

    with pytest.raises(InvalidStop, match=STOP_BEFORE_START):
        db.insert_time_row(cid, pid)

    [e] = _entries(db)
    assert (e["ended_at"], e["duration_hours"]) == (None, None)


SECOND_PASS = datetime(2026, 10, 25, 1, 10, tzinfo=timezone.utc)
"""02:10 in Stockholm, in the second pass of the autumn's repeated hour."""


def _in_the_users_zone(db, monkeypatch) -> None:
    """The session's TimeZone the user's zone (the pools set UTC), so the
    stored start comes back on the user's clock; and now is SECOND_PASS."""
    in_utc = db._tx

    @contextmanager
    def in_the_users_zone():
        with in_utc() as conn:
            conn.execute("set local time zone 'Europe/Stockholm'")
            yield conn

    monkeypatch.setattr(db, "_tx", in_the_users_zone)
    monkeypatch.setattr(clock, "now_in",
                        lambda tz: SECOND_PASS.astimezone(tz).replace(tzinfo=None))


def _twenty_minutes_from_the_first_pass(db) -> None:
    """The one entry ran from 02:50 in the first pass to 02:10 in the second."""
    [e] = _entries(db)
    assert (_utc(e, "started_at"), _utc(e, "ended_at")) == ("2026-10-25 00:50",
                                                            "2026-10-25 01:10")
    assert e["duration_hours"] == pytest.approx(1 / 3, abs=1e-4)  # numeric(10,4)
    assert e["cost"] == pytest.approx(333.33)


def test_niceguis_stop_now_is_compared_in_utc_whatever_the_sessions_zone(db, monkeypatch):
    """The pools set the session's TimeZone to UTC; with the user's own zone
    there instead, the stored start comes back on the user's clock, and
    compared as wall-clock times in one zone the fold would drop: 02:10 in
    the second pass is not before 02:50 in the first, but 20 minutes after
    it (as clock.end_instant compares, in UTC)."""
    _acme(db)
    cid, pid = _pid(db, "Build")
    db.start_timer(pid, datetime(2026, 10, 25, 0, 50, tzinfo=timezone.utc))  # 02:50, first pass
    _in_the_users_zone(db, monkeypatch)

    db.insert_time_row(cid, pid)

    _twenty_minutes_from_the_first_pass(db)


@pytest.mark.parametrize("stop", [
    {},  # now
    {"ended_at": SECOND_PASS},  # the device's time
    {"end_time": datetime(2026, 10, 25, 2, 10)},  # the dialog's, read after the start
], ids=["now", "the device's time", "the dialog's time"])
def test_the_apis_stop_is_compared_in_utc_whatever_the_sessions_zone(db, monkeypatch, stop):
    """stop_timer compares as insert_time_row does above: with the user's
    zone as the session's, a timer started at 02:50 in the first pass and
    stopped at 02:10 in the second is saved, 20 minutes long, not refused as
    a stop before its start."""
    _acme(db)
    _, pid = _pid(db, "Build")
    db.start_timer(pid, datetime(2026, 10, 25, 0, 50, tzinfo=timezone.utc))  # 02:50, first pass
    _in_the_users_zone(db, monkeypatch)

    stopped = db.stop_timer(pid, **stop)

    assert stopped.hours == pytest.approx(1 / 3, abs=1e-4)
    _twenty_minutes_from_the_first_pass(db)


def test_niceguis_manual_entry_ending_before_its_start_is_refused(db):
    _acme(db)

    with pytest.raises(InvalidEntry, match=END_BEFORE_START):
        db.insert_manual_time_row(*_pid(db, "Build"), "2026-09-01 10:00", "2026-09-01 09:59")

    assert _entries(db) == []


def test_niceguis_manual_entry_in_the_repeated_hour_is_read_after_the_start(db):
    """The start is typed too: read as the first pass (02:45 summer time),
    so 02:30 is the second pass, 45 minutes later."""
    _acme(db)

    db.insert_manual_time_row(*_pid(db, "Build"), "2026-10-25 02:45", "2026-10-25 02:30")

    [e] = _entries(db)
    assert (_utc(e, "started_at"), _utc(e, "ended_at")) == ("2026-10-25 00:45",
                                                            "2026-10-25 01:30")
    assert (e["duration_hours"], e["fk_date"]) == (pytest.approx(0.75), 20261025)


def test_niceguis_entry_edit_ending_before_its_start_is_refused(db):
    _acme(db)
    db.insert_manual_time_row(*_pid(db, "Build"), "2026-09-01 09:00", "2026-09-01 10:00")
    [before] = _entries(db)

    with pytest.raises(InvalidEntry, match=END_BEFORE_START):
        db.update_time_entry(before["id"], start_time="2026-09-01 10:00",
                             end_time="2026-09-01 09:59", comment="never")
    with pytest.raises(InvalidEntry, match=END_BEFORE_START):  # the end alone, too
        db.update_time_entry(before["id"], end_time="2026-09-01 08:59")

    assert _entries(db) == [before]


def test_niceguis_entry_edit_in_the_repeated_hour_is_read_after_the_start(db):
    _acme(db)
    db.insert_manual_time_row(*_pid(db, "Build"), "2026-10-25 01:00", "2026-10-25 01:30")
    [e] = _entries(db)

    db.update_time_entry(e["id"], start_time="2026-10-25 02:45", end_time="2026-10-25 02:30")

    [e] = _entries(db)
    assert (_utc(e, "started_at"), _utc(e, "ended_at")) == ("2026-10-25 00:45",
                                                            "2026-10-25 01:30")
    assert (e["duration_hours"], e["cost"]) == (pytest.approx(0.75), 750)


# ── NiceGUI's Start from past time (decisions 47 and 48) ───────────────────


def _frozen(monkeypatch, instant: datetime) -> None:
    """Now is `instant` (UTC), on the user's clock."""
    monkeypatch.setattr(clock, "now_in", lambda tz: instant.astimezone(tz).replace(tzinfo=None))


@pytest.mark.parametrize("now, started", [
    # Now 02:40 in the second pass: 02:30's second pass, 10 minutes ago.
    ("2026-10-25 01:40", "2026-10-25 01:30"),
    # Now 02:29 in the second pass: its second pass, 1 minute ahead (within the limit).
    ("2026-10-25 01:29", "2026-10-25 01:30"),
    # Now 02:50 in the first pass: the second pass would be ahead, so the first.
    ("2026-10-25 00:50", "2026-10-25 00:30"),
], ids=["second pass, in the past", "second pass, a minute ahead", "first pass"])
def test_niceguis_start_in_the_repeated_hour_is_the_later_pass_up_to_now(db, monkeypatch, now,
                                                                       started):
    _acme(db)
    cid, pid = _pid(db, "Build")
    _frozen(monkeypatch, datetime.fromisoformat(f"{now}+00:00"))

    db.insert_timer_start_row(cid, pid, "2026-10-25 02:30")

    [e] = _entries(db)
    assert (_utc(e, "started_at"), e["ended_at"], e["fk_date"]) == (started, None, 20261025)
    [shown] = db.get_running_timer_rows()
    assert shown.start_time == "2026-10-25 02:30:00"


def test_niceguis_start_more_than_two_minutes_ahead_is_refused(db, monkeypatch):
    """The API's limit and message (decision 48): 10 minutes ahead starts
    nothing, 1 minute ahead starts."""
    _acme(db)
    cid, pid = _pid(db, "Build")
    _frozen(monkeypatch, datetime(2026, 9, 1, 7, 0, tzinfo=timezone.utc))  # 09:00 in Stockholm

    with pytest.raises(InvalidStart, match=START_IN_THE_FUTURE):
        db.insert_timer_start_row(cid, pid, "2026-09-01 09:10")
    assert START_IN_THE_FUTURE == "The start is in the future"
    assert _entries(db) == [] and db.get_running_timer_rows() == []

    db.insert_timer_start_row(cid, pid, "2026-09-01 09:01")

    [e] = _entries(db)
    assert (_utc(e, "started_at"), e["ended_at"]) == ("2026-09-01 07:01", None)


def test_niceguis_start_ahead_in_both_passes_of_the_autumn_hour_is_refused(db, monkeypatch):
    """Now 01:50 before the change (23:50 UTC): 02:30 is ahead either way."""
    _acme(db)
    cid, pid = _pid(db, "Build")
    _frozen(monkeypatch, datetime(2026, 10, 24, 23, 50, tzinfo=timezone.utc))

    with pytest.raises(InvalidStart, match=START_IN_THE_FUTURE):
        db.insert_timer_start_row(cid, pid, "2026-10-25 02:30")
    assert _entries(db) == []


def test_an_added_entrys_start_keeps_the_first_pass(db, monkeypatch):
    """Adding an entry starts no timer: its typed start is the first pass,
    whatever now is (decision 47), in NiceGUI and the API alike."""
    _acme(db)
    cid, pid = _pid(db, "Build")
    _frozen(monkeypatch, datetime(2026, 10, 25, 1, 40, tzinfo=timezone.utc))  # 02:40, second pass

    db.insert_manual_time_row(cid, pid, "2026-10-25 02:30", "2026-10-25 02:35")
    db.add_time_entry(pid, datetime(2026, 10, 25, 2, 30), datetime(2026, 10, 25, 2, 35))

    assert [(_utc(e, "started_at"), _utc(e, "ended_at")) for e in _entries(db)] == [
        ("2026-10-25 00:30", "2026-10-25 00:35")] * 2


def test_times_follow_the_users_timezone(db):
    db.execute_query("update users set timezone = 'America/New_York'")
    _acme(db)
    db.insert_manual_time_row(*_pid(db, "Build"), "2026-07-01 09:00", "2026-07-01 10:00")

    [e] = _entries(db)
    assert e["started_at"].isoformat() == "2026-07-01T13:00:00+00:00"
    [shown] = db.get_completed_entries(*_pid(db, "Build"), 20260701, 20260701)["start_time"]
    assert shown == "2026-07-01 09:00:00"


# ── the write path ──────────────────────────────────────────────────────────


def test_cost_is_computed_from_the_exact_duration_and_rounded_once(db):
    """20 minutes at 1000/h: 333.333… → 333.33, not 0.33 h × 1000 = 330."""
    _acme(db)
    db.insert_manual_time_row(*_pid(db, "Build"), "2026-09-01 09:00", "2026-09-01 09:20")

    [e] = db.fetch_query("select cost, duration_hours from time_entries").to_dict("records")
    assert e["cost"] == 333.33
    assert e["duration_hours"] == pytest.approx(0.3333)


def test_an_entry_before_the_first_wage_period_uses_the_first_wage(db):
    _acme(db)
    db.insert_manual_time_row(*_pid(db, "Build"), "2025-06-02 09:00", "2025-06-02 10:00")

    assert _entries(db)[0]["wage_snapshot"] == 1000


def test_a_raise_must_start_after_the_current_wage_began(db, pg_schema_db):
    _acme(db)
    with pytest.raises(ValueError, match="must start after 2026-01-01"):
        db.insert_customer("Acme", "2026-01-01", 1200)
    with psycopg.connect(pg_schema_db) as admin:
        wages = admin.execute("select wage, valid_from, valid_to from customer_wages").fetchall()
    assert [(w, str(f), t) for w, f, t in wages] == [(1000, "2026-01-01", None)]


def test_unrelated_edits_never_re_price_history(db, pg_schema_db):
    """A wage correction after the fact reaches an entry only when the entry
    itself moves to another day — not through a comment edit."""
    _acme(db)
    db.insert_manual_time_row(*_pid(db, "Build"), "2026-09-01 09:00", "2026-09-01 10:00")
    with psycopg.connect(pg_schema_db) as admin:
        admin.execute("update customer_wages set wage = 1100")
    [e] = _entries(db)

    db.update_time_entry(e["id"], comment="noted")
    assert _entries(db)[0]["cost"] == 1000

    db.update_time_entry(e["id"], start_time="2026-09-02 09:00", end_time="2026-09-02 10:00")
    assert (_entries(db)[0]["wage_snapshot"], _entries(db)[0]["cost"]) == (1100, 1100)


def test_deleting_an_entry_keeps_it_as_history(db):
    _acme(db)
    db.insert_manual_time_row(*_pid(db, "Build"), "2026-09-01 09:00", "2026-09-01 10:00")
    db.delete_time_entry(_entries(db)[0]["id"])

    [e] = _entries(db)
    assert e["deleted_at"] is not None
    assert db.report_totals("2026-09-01", "2026-09-30").iloc[0]["n"] == 0


def test_discarding_a_running_timer(db):
    _acme(db)
    cid, pid = _pid(db, "Build")
    db.insert_timer_start_row(cid, pid, "2026-09-01 09:00")

    db.delete_time_row(cid, pid)

    assert db.get_running_timers().empty
    assert _entries(db)[0]["deleted_at"] is not None


# ── the query editor's row edit (plan step 2) ───────────────────────────────


def _row_save(db, key, **fields):
    db.update_data_from_query(table_name="time", pk_data=("time_id", key), **fields)


def test_a_row_edit_re_prices_the_entry(db):
    """Without SQLite's trigger, a plain UPDATE of the times would leave the
    cost stale — a silently wrong invoice. The row edit uses the write path."""
    _acme(db, "Build", "Support")
    db.insert_manual_time_row(*_pid(db, "Build"), "2026-09-01 09:00", "2026-09-01 10:00")
    key = _entries(db)[0]["id"]

    row = db.get_query_edit_data("time", key).iloc[0]
    assert (row["start_time"], row["end_time"], row["project_name"]) == (
        "2026-09-01 09:00:00", "2026-09-01 10:00:00", "Build")

    _row_save(db, key, project_name="Support", start_time="2026-09-01 09:00:00",
              end_time="2026-09-01 12:30:00", comment="fixed", git_id=0)

    [e] = _entries(db)
    assert (e["duration_hours"], e["cost"]) == (3.5, 3500)
    assert (e["fk_project"], e["comment"], e["bk_work_item"]) == (_pid(db, "Support")[1], "fixed", None)


def test_a_row_edit_naming_an_unknown_project_changes_nothing(db):
    _acme(db)
    db.insert_manual_time_row(*_pid(db, "Build"), "2026-09-01 09:00", "2026-09-01 10:00")
    before = _entries(db)

    with pytest.raises(ValueError, match="No project named 'Nope'"):
        _row_save(db, before[0]["id"], project_name="Nope", end_time="2026-09-01 12:00")

    assert _entries(db) == before


def test_customer_and_project_row_edits_touch_only_their_fields(db):
    _acme(db)
    cid, pid = _pid(db, "Build")

    db.update_data_from_query(table_name="customers", pk_data=("customer_id", cid),
                              expected_work_pct=60, color="#abcdef")
    db.update_data_from_query(table_name="projects", pk_data=("project_id", pid), git_id=4242)

    assert db.get_query_edit_data("customers", cid).to_dict("records") == [
        {"expected_work_pct": 60.0, "color": "#abcdef"}]
    assert db.get_query_edit_data("projects", pid).iloc[0]["git_id"] == 4242
    with pytest.raises(ValueError, match="Invalid column"):
        db.update_data_from_query(table_name="customers", pk_data=("customer_id", cid),
                                  customer_name="Renamed")
    with pytest.raises(ValueError, match="not editable"):
        db.get_query_edit_data("trackers", 1)


# ── the work-item cache ─────────────────────────────────────────────────────


def _items(**rows):
    return pd.DataFrame([{"customer_name": c, "id": i, "title": t, "state": "New",
                          "board_column_done": 0, "changed_date": "2026-09-01T10:00:00Z"}
                         for c, i, t in rows.values()])


def test_syncs_upsert_and_replace_the_cache(db):
    for name in ("Acme", "Beta"):
        db.insert_customer(name, "2026-01-01", 1000)
    db.update_devops_data(_items(a=("Acme", 5, "a"), b=("Beta", 5, "b"),
                                 ghost=("Gone Ltd", 9, "x")), mode="replace")
    db.update_devops_data(_items(a=("Acme", 5, "a v2"), c=("Acme", 6, "c")), mode="merge")

    df = db.get_visible_devops_items()
    assert list(zip(df["customer_name"], df["id"], df["title"])) == [
        ("Acme", 5, "a v2"), ("Acme", 6, "c"), ("Beta", 5, "b")]  # the unknown customer: skipped

    db.update_devops_data(_items(b=("Beta", 7, "only")), mode="replace")
    assert db.get_visible_devops_items()["id"].tolist() == [7]


def test_a_write_through_hits_only_the_named_customers_item(db):
    """Work-item ids are unique per tracker organisation, not across customers."""
    for name in ("Acme", "Beta"):
        db.insert_customer(name, "2026-01-01", 1000)
    db.update_devops_data(_items(a=("Acme", 5, "a"), b=("Beta", 5, "b")), mode="replace")

    db.update_devops_item_fields(5, {"state": "Done", "board_column_done": 1, "id": 99},
                                 customer_name="Acme")

    df = db.get_visible_devops_items()
    assert list(zip(df["customer_name"], df["state"], df["board_column_done"])) == [
        ("Acme", "Done", 1), ("Beta", "New", 0)]


# ── currency: the customer's, fixed once time is logged (v6_plan §4) ────────


def _acme_and_euro(db):
    _acme(db)
    db.insert_customer("Euro GmbH", "2026-01-01", 100, currency=" eur ")
    db.insert_project("Euro GmbH", "Audit")


def test_a_customer_is_in_sek_unless_told_otherwise(db):
    _acme_and_euro(db)

    details = db.get_current_customer_details()
    assert dict(zip(details["customer_name"], details["currency"])) == {
        "Acme": "SEK", "Euro GmbH": "EUR"}
    with pytest.raises(ValueError, match="three-letter"):
        db.insert_customer("Bad", "2026-01-01", 1, currency="EURO")


def test_the_currency_is_fixed_once_the_customer_has_time(db):
    _acme(db)
    db.update_customer("Acme", "Acme", currency="EUR")  # no time yet
    db.insert_manual_time_row(*_pid(db, "Build"), "2026-09-01 09:00", "2026-09-01 10:00")

    db.update_customer("Acme", "Acme Ltd", currency="EUR")  # unchanged: a rename goes through
    with pytest.raises(ValueError, match="fixed once it has time entries"):
        db.update_customer("Acme Ltd", "Acme Ltd", currency="SEK")
    db.insert_customer("Acme Ltd", "2026-10-01", 1200, currency="SEK")  # a raise keeps it
    assert db.get_current_customer_details()["currency"].tolist() == ["EUR"]


def test_money_is_reported_per_currency_never_summed(db):
    _acme_and_euro(db)
    db.insert_manual_time_row(*_pid(db, "Build"), "2026-09-01 09:00", "2026-09-01 10:30")
    db.insert_manual_time_row(*_pid(db, "Audit", "Euro GmbH"), "2026-09-02 09:00", "2026-09-02 11:00")

    amounts = db.report_amounts("2026-09-01", "2026-09-30")
    assert [tuple(r) for r in amounts[["currency", "h", "c", "cth"]].itertuples(index=False)] == [
        ("EUR", 2.0, 200.0, 2.0), ("SEK", 1.5, 1500.0, 1.5)]
    assert db.report_amounts("2026-09-01", "2026-09-30", ["Euro GmbH"])["currency"].tolist() == ["EUR"]
    # untagged time rounds as one unit per currency, not one across both
    units = db.report_hours_for_rounding("2026-09-01", "2026-09-30", [], "work_item")
    assert sorted(zip(units["currency"], units["h"])) == [("EUR", 2.0), ("SEK", 1.5)]


def test_the_time_tracker_knows_each_customers_currency(db):
    _acme_and_euro(db)

    df = db.get_customer_ui_list("20260901", "20260930")
    assert dict(zip(df["customer_name"], df["currency"])) == {"Acme": "SEK", "Euro GmbH": "EUR"}


def test_the_time_trackers_customers_carry_their_colour(db):
    """get_time_tracker_customers, the API's cards: each enabled customer's
    colour as stored, None without one (spec next-ui-build-2 decision 29)."""
    db.insert_customer("Acme", "2026-01-01", 1000, color="#e11d48")
    db.insert_customer("Beta", "2026-01-01", 800)
    db.insert_customer("Gone", "2026-01-01", 700, color="#0ea5e9")
    db.disable_customer("Gone")

    assert [(c.customer_name, c.color) for c in db.get_time_tracker_customers()] == [
        ("Acme", "#e11d48"), ("Beta", None)]


# ── trackers ────────────────────────────────────────────────────────────────


def test_tracker_tokens_round_trip_through_the_key_in_secrets_dir(db, tmp_path):
    db.insert_tracker("Ops", "devops", org_url="ops", pat_token="secret-pat")

    assert db.get_trackers().iloc[0]["pat_token"].startswith("enc:")
    assert db.get_tracker_credentials("Ops") == ("devops", "ops", "secret-pat")
    assert (tmp_path / ".pat_key").exists()


# ── hourly rates: from any date, re-pricing that span ──────────────────────


def _rates(db):
    df = db.fetch_query("select valid_from::text, valid_to::text, wage from customer_wages "
                        "order by valid_from")
    return [tuple(None if pd.isna(v) else v for v in r) for r in df.itertuples(index=False)]


def _log(db, *days, project="Build", customer="Acme"):
    for day in days:
        db.insert_manual_time_row(*_pid(db, project, customer), f"{day} 09:00", f"{day} 11:00")


def test_a_rate_set_back_in_time_re_prices_only_its_span(db):
    _acme(db)  # 1000 from 2026-01-01
    _log(db, "2026-08-03", "2026-09-02", "2026-10-05")
    db.set_customer_rate("Acme", 1200, "2026-10-01")

    plan = db.set_customer_rate("Acme", 1100, "2026-09-01")  # until the October change

    assert _rates(db) == [("2026-01-01", "2026-08-31", 1000), ("2026-09-01", "2026-09-30", 1100),
                          ("2026-10-01", None, 1200)]
    assert [(e["wage_snapshot"], e["cost"]) for e in _entries(db)] == [
        (1000, 2000), (1100, 2200), (1200, 2400)]
    assert (plan["entries"], plan["first_day"], plan["last_day"]) == (
        1, date(2026, 9, 2), date(2026, 9, 2))
    assert (plan["cost_before"], plan["cost_after"]) == (Decimal("2000.00"), Decimal("2200.00"))
    assert plan["effects"] == [(0, 0, 0), (1, Decimal("2000.00"), Decimal("2200.00")), (0, 0, 0)]


def test_the_preview_changes_nothing(db):
    _acme(db)
    _log(db, "2026-09-02")

    plan = db.preview_customer_rate("Acme", 1500, "2026-09-01")

    assert plan["before"] == [(date(2026, 1, 1), None, 1000)]
    assert plan["after"] == [(date(2026, 1, 1), date(2026, 8, 31), 1000), (date(2026, 9, 1), None, 1500)]
    assert (plan["entries"], plan["cost_after"], plan["currency"]) == (1, Decimal("3000.00"), "SEK")
    assert "changes" not in plan
    assert _rates(db) == [("2026-01-01", None, 1000)]
    assert _entries(db)[0]["cost"] == 2000


def test_setting_the_rate_from_before_a_change_again_removes_it(db):
    _acme(db)
    _log(db, "2026-09-02")
    db.set_customer_rate("Acme", 1200, "2026-09-01")

    db.set_customer_rate("Acme", 1000, "2026-09-01")

    assert _rates(db) == [("2026-01-01", None, 1000)]
    assert _entries(db)[0]["cost"] == 2000


def test_a_rate_from_before_the_first_one_starts_the_history(db):
    _acme(db)
    _log(db, "2025-12-15")  # before the first rate: priced at it

    db.set_customer_rate("Acme", 900, "2025-12-01")

    assert _rates(db) == [("2025-12-01", "2025-12-31", 900), ("2026-01-01", None, 1000)]
    assert _entries(db)[0]["wage_snapshot"] == 900


def test_a_rate_merges_with_the_next_one_when_they_are_equal():
    from src.pg_database import _with_rate

    periods = [(date(2026, 1, 1), date(2026, 8, 31), 1000), (date(2026, 9, 1), None, 1200)]

    assert _with_rate(periods, date(2026, 8, 1), 1200) == [
        (date(2026, 1, 1), date(2026, 7, 31), 1000), (date(2026, 8, 1), None, 1200)]


def test_re_pricing_keeps_the_bonus_rate_and_reaches_a_running_timer(db):
    db.insert_bonus("2026-01-01", 10)
    _acme(db)
    _log(db, "2026-09-02")
    db.insert_timer_start_row(*_pid(db, "Build"), "2026-09-03 09:00")

    db.set_customer_rate("Acme", 1500, "2026-09-01")

    done, running = _entries(db)
    assert (done["wage_snapshot"], done["cost"]) == (1500, 3000)
    assert db.fetch_query("select user_bonus from time_entries order by key_time_entry")[
        "user_bonus"].iloc[0] == 300
    assert running["wage_snapshot"] == 1500 and pd.isna(running["cost"])
    db.insert_time_row(*_pid(db, "Build"), end_time="2026-09-03 10:00")
    assert _entries(db)[1]["cost"] == 1500  # stopped at the new rate


def test_only_the_customers_live_entries_change(db):
    _acme(db)
    db.insert_customer("Beta", "2026-01-01", 800)
    db.insert_project("Beta", "Ops")
    _log(db, "2026-09-02", "2026-09-03")
    _log(db, "2026-09-02", project="Ops", customer="Beta")
    db.delete_time_entry(_entries(db)[1]["id"])

    plan = db.set_customer_rate("Acme", 1500, "2026-09-01")

    assert plan["entries"] == 1
    assert [e["wage_snapshot"] for e in _entries(db)] == [1500, 1000, 800]


def test_a_back_dated_raise_re_prices_the_time_logged_since(db):
    """Adding the customer again with a new wage (the 5.x raise) goes the
    same way: from its date, the new wage — also for time already logged."""
    _acme(db)
    _log(db, "2026-08-03", "2026-09-02")

    db.insert_customer("Acme", "2026-09-01", 1200)

    assert [e["wage_snapshot"] for e in _entries(db)] == [1000, 1200]
    assert _rates(db) == [("2026-01-01", "2026-08-31", 1000), ("2026-09-01", None, 1200)]


def test_the_update_form_sets_the_rate_with_the_rest(db):
    _acme(db)
    _log(db, "2026-09-02")

    db.update_customer("Acme", "Acme AB", color="#123456", wage=1500, rate_from="2026-09-01")

    assert _rates(db) == [("2026-01-01", "2026-08-31", 1000), ("2026-09-01", None, 1500)]
    assert _entries(db)[0]["cost"] == 3000
    assert db.get_current_customer_names()["customer_name"].tolist() == ["Acme AB"]


def test_an_update_with_the_rate_left_as_it_was_changes_no_rate(db):
    """The form prefills the rate in force today — not a later one already
    set — so saving it untouched (a rename, say) changes no rate."""
    _acme(db)
    later = date.today() + timedelta(days=30)
    db.set_customer_rate("Acme", 1300, later.isoformat())
    [prefill] = db.get_current_customer_details()["wage"].tolist()

    db.update_customer("Acme", "Acme", wage=prefill, rate_from=date.today().isoformat())

    assert prefill == 1000
    assert _rates(db) == [("2026-01-01", (later - timedelta(days=1)).isoformat(), 1000),
                          (later.isoformat(), None, 1300)]


def test_a_negative_rate_or_an_unknown_customer_is_refused(db):
    _acme(db)

    with pytest.raises(ValueError, match="negative"):
        db.set_customer_rate("Acme", -1, "2026-09-01")
    with pytest.raises(ValueError, match="No customer"):
        db.preview_customer_rate("Nobody", 100, "2026-09-01")
    assert _rates(db) == [("2026-01-01", None, 1000)]


def test_a_rate_change_reaches_only_the_users_own_customer(db, pg_schema_db, tmp_path):
    with psycopg.connect(pg_schema_db) as admin:
        user2 = admin.execute("insert into users (bk_user) values ('second') "
                              "returning key_user").fetchone()[0]
    other = PgDatabase(db.pools, db.log_engine, user_key=user2, secrets_dir=str(tmp_path))
    _acme(db)
    other.insert_customer("Acme", "2026-01-01", 500)

    other.set_customer_rate("Acme", 700, "2026-01-01")

    assert db.get_data_input_list()["wage"].tolist() == [1000]
    assert other.get_data_input_list()["wage"].tolist() == [700]


# ── pasted time (the Excel import) ─────────────────────────────────────────


def _pasted(*rows):
    """Entries as src/paste_import.parse makes them: (day, customer, project,
    hours[, comment])."""
    from src.paste_import import Entry

    return [Entry(n, date.fromisoformat(day), customer, project, Decimal(str(hours)), None, None,
                  rest[0] if rest else "")
            for n, (day, customer, project, hours, *rest) in enumerate(rows, start=2)]


def test_a_paste_creates_its_customers_projects_and_entries(db):
    _acme(db)  # 1000 from 2026-01-01
    entries = _pasted(("2026-03-02", "acme ", "Build", 2, "Review"),
                      ("2026-03-02", "Beta AB", "General", 1.5),
                      ("2026-03-04", "Beta AB", "Ops", 3),
                      ("2025-11-03", "Old Corp", "General", 4))

    check = db.check_pasted_entries(entries)
    result = db.import_pasted_entries(entries, rates={"Beta AB": 950}, inactive={"Old Corp"})

    assert check["acme "] == {"name": "Acme", "exists": True, "enabled": True,
                              "new_projects": [], "already_here": 0}
    assert check["Beta AB"]["new_projects"] == ["General", "Ops"] and not check["Beta AB"]["exists"]
    assert (result["entries"], result["skipped"]) == (4, 0)
    assert result["customers"] == ["Beta AB", "Old Corp"]
    assert result["projects"] == ["Beta AB / General", "Beta AB / Ops", "Old Corp / General"]
    rows = db.fetch_query(
        "select c.customer_name, p.project_name, te.started_at, te.wage_snapshot, te.cost, "
        "te.comment, c.is_enabled from time_entries te join projects p on p.key_project = "
        "te.fk_project join customers c on c.key_customer = p.fk_customer "
        "order by te.key_time_entry").to_dict("records")
    assert [(r["customer_name"], r["project_name"], r["wage_snapshot"], r["cost"])
            for r in rows] == [("Acme", "Build", 1000, 2000), ("Beta AB", "General", 950, 1425),
                               ("Beta AB", "Ops", 950, 2850), ("Old Corp", "General", 0, 0)]
    # Hours only: from 08:00 local (07:00 UTC in March), one after another.
    assert [r["started_at"].isoformat() for r in rows[:2]] == [
        "2026-03-02T07:00:00+00:00", "2026-03-02T09:00:00+00:00"]
    assert rows[0]["comment"] == "Review" and rows[3]["is_enabled"] is False
    assert sorted(_rates(db)) == [("2025-11-03", None, 0), ("2026-01-01", None, 1000),
                                  ("2026-03-02", None, 950)]


def test_pasting_the_same_table_again_adds_nothing(db):
    entries = _pasted(("2026-03-02", "Acme", "Build", 1, "Call"),
                      ("2026-03-02", "Acme", "Build", 1, "Call"),  # two calls that day
                      ("2026-03-03", "Acme", "Build", 2))
    db.import_pasted_entries(entries, rates={"Acme": 1000})

    again = db.import_pasted_entries(entries + _pasted(("2026-03-04", "Acme", "Build", 1)))

    assert db.check_pasted_entries(entries)["Acme"]["already_here"] == 3
    assert (again["entries"], again["skipped"]) == (1, 3)
    assert len(_entries(db)) == 4


def test_an_import_is_undone_as_a_whole(db):
    first = db.import_pasted_entries(_pasted(("2026-03-02", "Acme", "Build", 1),
                                             ("2026-03-03", "Acme", "Build", 2)),
                                     rates={"Acme": 1000})
    db.import_pasted_entries(_pasted(("2026-03-04", "Acme", "Build", 3)))

    imports = db.get_imports()
    removed = db.undo_import(first["import_batch"])

    assert imports["entries"].tolist() == [1, 2]  # newest first
    assert removed == 2
    assert [pd.notna(e["deleted_at"]) for e in _entries(db)] == [True, True, False]
    assert db.get_imports()["entries"].tolist() == [1, 0]
    assert db.get_current_customer_names()["customer_name"].tolist() == ["Acme"]  # stays
    db.import_pasted_entries(_pasted(("2026-03-02", "Acme", "Build", 1)))  # undone: not "here"
    assert len([e for e in _entries(db) if pd.isna(e["deleted_at"])]) == 2


def test_an_imports_customers_are_counted_its_removed_entries_too(db):
    """Spec next-ui-build-6 D4: Earlier imports' "· 2 customers"."""
    first = db.import_pasted_entries(_pasted(("2026-03-02", "Acme", "Build", 1),
                                             ("2026-03-03", "Beta AB", "Ops", 2),
                                             ("2026-03-04", "acme", "Ops", 1)))
    db.import_pasted_entries(_pasted(("2026-03-05", "Acme", "Build", 3)))

    before = db.get_imports()
    db.undo_import(first["import_batch"])

    assert list(before.columns) == ["import_batch", "imported_at", "entries", "first_day",
                                    "last_day", "customers"]
    assert before[["entries", "customers"]].values.tolist() == [[1, 1], [3, 2]]
    assert db.get_imports()[["entries", "customers"]].values.tolist() == [[1, 1], [0, 2]]


def test_imported_entries_are_in_the_backup(db, tmp_path):
    import gzip
    import json

    result = db.import_pasted_entries(_pasted(("2026-03-02", "Acme", "Build", 1)))

    with gzip.open(db.backup_to(str(tmp_path / "export.json.gz")), "rt", encoding="utf-8") as f:
        [entry] = json.load(f)["tables"]["time_entries"]
    assert entry["import_batch"] == result["import_batch"]


def test_an_import_reaches_only_the_users_own_data(db, pg_schema_db, tmp_path):
    with psycopg.connect(pg_schema_db) as admin:
        user2 = admin.execute("insert into users (bk_user) values ('second') "
                              "returning key_user").fetchone()[0]
    other = PgDatabase(db.pools, db.log_engine, user_key=user2, secrets_dir=str(tmp_path))
    _acme(db)
    mine = db.import_pasted_entries(_pasted(("2026-03-02", "Acme", "Build", 1)))

    theirs = other.import_pasted_entries(_pasted(("2026-03-02", "Acme", "Build", 1)))

    assert theirs["customers"] == ["Acme"]  # their own Acme, not mine
    assert other.undo_import(mine["import_batch"]) == 0
    assert other.get_imports()["import_batch"].tolist() == [theirs["import_batch"]]


# ── several tracker projects per customer ───────────────────────────────────


def _linked(db):
    db.insert_tracker("Ops", "devops", org_url="ops", pat_token="pat")
    db.insert_customer("Acme", "2026-01-01", 1000, tracker_name="Ops", tracker_project="Platform")


def test_a_customers_extra_tracker_projects_are_saved_and_connected(db):
    _linked(db)

    db.update_customer("Acme", "Acme", extra_tracker_projects=["Mobile", "Platform", " Data ", "Mobile"])

    [row] = db.get_current_customer_details().to_dict("records")
    [connection] = db.get_tracker_connections().to_dict("records")
    assert row["extra_tracker_projects"] == ["Mobile", "Data"]  # the main one left out, once each
    assert connection["extra_tracker_projects"] == ["Mobile", "Data"]
    db.update_customer("Acme", "Acme", color="#123456")  # not given: unchanged
    assert db.get_current_customer_details().iloc[0]["extra_tracker_projects"] == ["Mobile", "Data"]
    db.update_customer("Acme", "Acme", extra_tracker_projects=[])
    assert db.get_current_customer_details().iloc[0]["extra_tracker_projects"] == []


def test_cached_work_items_keep_their_project(db):
    _linked(db)
    item = {"customer_name": "Acme", "type": "User Story", "id": 1, "title": "A", "state": "New",
            "parent_id": None, "board_column": "New", "board_column_done": 0, "assigned_to": "",
            "changed_date": "2026-09-01T10:00:00", "priority": None, "description": ""}

    db.update_devops_data(pd.DataFrame([{**item, "project": "Mobile"},
                                        {**item, "id": 2, "project": None}]), mode="replace")

    items = db.get_visible_devops_items()
    assert items["project"].tolist() == ["Mobile", None]


def test_the_projects_travel_in_a_backup(db):
    _linked(db)
    db.update_customer("Acme", "Acme", extra_tracker_projects=["Mobile"])

    [customer] = db.export_data()["tables"]["customers"]

    assert (customer["tracker_project"], customer["extra_tracker_projects"]) == ("Platform", ["Mobile"])


# ── one instance per user ───────────────────────────────────────────────────


def test_each_user_sees_only_their_own_data(db, pg_schema_db, tmp_path):
    with psycopg.connect(pg_schema_db) as admin:
        user2 = admin.execute("insert into users (bk_user) values ('second') "
                              "returning key_user").fetchone()[0]
    other = PgDatabase(db.pools, db.log_engine, user_key=user2, secrets_dir=str(tmp_path))
    _acme(db)
    db.insert_manual_time_row(*_pid(db, "Build"), "2026-09-01 09:00", "2026-09-01 10:00")

    assert other.get_customer_ui_list("20260101", "20261231").empty
    assert other.report_totals("2026-01-01", "2026-12-31").iloc[0]["n"] == 0
    other.insert_customer("Acme", "2026-01-01", 500)  # the same name is free for them
    assert db.get_data_input_list()["wage"].tolist() == [1000]
    assert other.get_data_input_list()["wage"].tolist() == [500]


# ── backup: the user's data (plan step 8) ───────────────────────────────────


def test_a_backup_is_an_export_of_the_users_own_data(db, pg_schema_db, tmp_path):
    import gzip
    import json

    _acme(db, "Build")
    db.insert_tracker("Ops", "devops", org_url="ops", pat_token="secret-pat")
    db.insert_manual_time_row(*_pid(db, "Build"), "2026-09-01 09:00", "2026-09-01 09:20")
    db.insert_manual_time_row(*_pid(db, "Build"), "2026-09-02 09:00", "2026-09-02 10:00")
    db.delete_time_entry(_entries(db)[1]["id"])
    with psycopg.connect(pg_schema_db) as admin:
        admin.execute("insert into users (bk_user) values ('second')")
        admin.execute("insert into customers (fk_user, customer_name) values (2, 'Theirs')")

    path = db.backup_to(str(tmp_path / "export.json.gz"))

    with gzip.open(path, "rt", encoding="utf-8") as f:
        export = json.load(f)
    assert (export["format"], export["format_version"], export["user"]["bk_user"]) == (
        "worktimer-v6-export", 1, "local")
    tables = export["tables"]
    assert "tasks" not in tables  # WorkTimer no longer has them (6.4.0)
    assert [c["customer_name"] for c in tables["customers"]] == ["Acme"]  # not 'Theirs'
    assert {r["fk_user"] for rows in tables.values() for r in rows} == {1}
    first, deleted = tables["time_entries"]
    assert (first["cost"], first["duration_hours"]) == ("333.33", "0.3333")  # exact
    assert first["started_at"] == "2026-09-01T07:00:00+00:00"
    assert deleted["deleted_at"] is not None  # history is kept
    assert tables["trackers"][0]["pat_token"].startswith("enc:")
    assert tables["customer_wages"][0]["wage"] == 1000
