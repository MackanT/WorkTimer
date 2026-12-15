"""Tests for pure utilities in src/helpers.py."""

from datetime import date, datetime, timezone
from zoneinfo import ZoneInfo

import pandas as pd

from src import clock, helpers

# Sunday 1 March 2026, 11:30 UTC: already Monday 2 March, 00:30, in Auckland.
AUCKLAND = ZoneInfo("Pacific/Auckland")
_INSTANT = datetime(2026, 3, 1, 11, 30, tzinfo=timezone.utc)


def _clock_at_the_instant(monkeypatch):
    """Every zone's "now" (clock.now_in, which now_local / today_local with a
    zone go through) is _INSTANT there."""
    monkeypatch.setattr(clock, "now_in", lambda tz: _INSTANT.astimezone(tz).replace(tzinfo=None))


def test_get_range_for_day():
    # The caller's date — the user's, read in their zone (spec D38).
    assert helpers.get_range_for("Day", date(2026, 3, 2)) == "2026-03-02 - 2026-03-02"


def test_get_range_for_unknown_is_empty():
    assert helpers.get_range_for("nope", date(2026, 3, 2)) == ""


def test_parse_date_range_variants():
    assert helpers.parse_date_range("2025-01-01 - 2025-01-31") == ("20250101", "20250131")
    assert helpers.parse_date_range("20250101 - 20250131") == ("20250101", "20250131")
    assert helpers.parse_date_range("garbage") == (None, None)
    assert helpers.parse_date_range("") == (None, None)


def test_extract_devops_id():
    assert helpers.extract_devops_id("Epic: 123 - Title") == 123
    assert helpers.extract_devops_id("no id here") is None
    assert helpers.extract_devops_id(None) is None


def test_extract_id_from_text_custom_pattern():
    assert helpers.extract_id_from_text("Task #456", pattern=r"#(\d+)") == 456


def test_extract_table_name():
    assert helpers.extract_table_name("select * from time where x=1") == "time"
    assert helpers.extract_table_name("select 1 where x=1") == "unknown_table"


def test_has_dataframe_data():
    assert helpers.has_dataframe_data(pd.DataFrame({"a": [1]}))
    assert not helpers.has_dataframe_data(pd.DataFrame())
    assert not helpers.has_dataframe_data(None)


class _Widget:
    def __init__(self, value):
        self.value = value


class _Chip:
    def __init__(self, text, selected):
        self.text = text
        self.selected = selected


def test_parse_widget_values_handles_chip_group():
    widgets = {
        "name": _Widget("x"),
        "tags": [_Chip("a", True), _Chip("b", False), _Chip("c", True)],
    }
    vals = helpers.parse_widget_values(widgets)
    assert vals["name"] == "x"
    assert vals["tags"] == ["a", "c"]


def test_check_input_chip_group_selection(monkeypatch):
    # check_input calls ui.notify on failure — stub it out (no client context in tests).
    monkeypatch.setattr(helpers.ui, "notify", lambda *a, **k: None)

    empty = {"tags": [_Chip("a", False)]}
    assert helpers.check_input(empty, ["tags"]) is False

    chosen = {"tags": [_Chip("a", True)]}
    assert helpers.check_input(chosen, ["tags"]) is True


def test_check_input_treats_zero_and_false_as_present(monkeypatch):
    monkeypatch.setattr(helpers.ui, "notify", lambda *a, **k: None)
    widgets = {"n": _Widget(0), "b": _Widget(False)}
    assert helpers.check_input(widgets, ["n", "b"]) is True


def test_assign_dynamic_options_fills_from_source():
    fields = [
        {"name": "c", "type": "select", "options": [], "options_source": "customer_data"}
    ]
    helpers.assign_dynamic_options(fields, {"customer_data": ["A", "B"]})
    assert fields[0]["options"] == ["A", "B"]


def test_a_date_field_gets_the_callers_today():
    """data_sources["today"] — the user's date, from the caller; the helper
    reads no clock."""
    fields = [{"name": "start_date", "type": "date", "options": [], "options_source": "today"}]
    helpers.assign_dynamic_options(fields, {"today": "2026-03-02"})
    assert fields[0]["options"] == ["2026-03-02"]


class _Field(_Widget):
    """A form field that takes change handlers, like a dynamic widget."""

    def __init__(self, value):
        super().__init__(value)
        self.handlers = []

    def on_value_change(self, handler):
        self.handlers.append(handler)

    def change_to(self, value):
        self.value = value
        for handler in self.handlers:
            handler(None)


def test_a_forms_template_fills_today_in_the_users_zone(monkeypatch):
    """{{today}} in the Board's form templates is the user's date (spec D39):
    filled when the template loads and kept when a dropdown re-renders its
    lines."""
    _clock_at_the_instant(monkeypatch)
    assert helpers.fill_template("{{today}} / {today}", {}, AUCKLAND) == "2026-03-02 / 2026-03-02"

    widgets = {"work_item_type": _Field("User Story"), "source": _Field("Email"),
               "description": _Field("")}
    widgets["description"]._template_info = {
        "templates": {"User Story": "**Created Date:** {{today}}\n**Source:** {{source}}"},
        "parent_fields": ["source"],
    }
    helpers.setup_template_handling(widgets, AUCKLAND)
    assert widgets["description"].value == "**Created Date:** 2026-03-02\n**Source:** Email"

    widgets["source"].change_to("Teams")
    assert widgets["description"].value == "**Created Date:** 2026-03-02\n**Source:** Teams"
