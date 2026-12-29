"""The v6 data layer on Postgres (docs/v6_implementation.md, Phase 2).

The same public API as the SQLite ``Database`` in src/database.py, on the
schema in migrations/. Return shapes keep today's column names (aliased in
SQL) and types — floats for money and hours, local ``YYYY-MM-DD HH:MM:SS``
strings for times — so no page changes during the port. The Phase 0
characterisation tests are the oracle: they run against both classes.

Every call is one transaction for this instance's user (``Pools.transaction``);
row-level security scopes every statement to that user.

Time entries (plan step 1) are written through one path: a start snapshots the
wage and bonus in force on the entry's local date; a stop or an edit computes
the exact duration and rounds cost and user bonus once, to öre. Editing keeps
the snapshots unless the entry moves to another day — an unrelated edit must
never re-price history. Times arrive and leave as the user's local wall-clock
time (``users.timezone``) and are stored in UTC.
"""

import gzip
import json
import os
import re
import threading
import uuid
from collections import Counter
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from textwrap import dedent
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from zoneinfo import ZoneInfo

import pandas as pd
from psycopg import errors as pg_errors
from psycopg.pq import TransactionStatus
from psycopg.types.numeric import FloatLoader

from . import clock
from .pat_crypto import decrypt_pat, encrypt_pat, is_encrypted
from .pg_connection import LOCAL_USER, Pools

_CENT = Decimal("0.01")
_MICROS_PER_HOUR = Decimal(3_600_000_000)
# SQL for the user's local time: pages get today's "YYYY-MM-DD HH:MM:SS" strings.
_USER_TZ = "(select timezone from users where key_user = app_user())"
_LOCAL_TODAY = f"(now() at time zone {_USER_TZ})::date"


def _local(column: str) -> str:
    return f"to_char({column} at time zone {_USER_TZ}, 'YYYY-MM-DD HH24:MI:SS')"


def _parse_local(value: str) -> datetime:
    """A local wall-clock time in any format the UI sends."""
    for fmt in ("%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M", "%Y-%m-%d %H:%M:%S"):
        try:
            return datetime.strptime(value, fmt)
        except ValueError:
            continue
    raise ValueError(f"Unrecognized datetime format: {value!r}")


def _date_key(local: datetime) -> int:
    return int(local.strftime("%Y%m%d"))


def _work_item(git_id) -> int | None:
    """"No work item" is NULL — 5.x also stored it as 0."""
    return int(git_id) if git_id else None


def _work_item_label(item: str) -> str:
    """SQL for a work item's label, with the work_items cache joined as `w`:
    "<ref> - <title>", the id (the column `item`) alone when the item isn't
    cached. The exports and the new front end's Reports label items so."""
    return f"concat_ws(' - ', coalesce(w.display_ref, {item}::text), w.title)"


def _clean_expiry(token_expires) -> date | None:
    """A token-expiry form value: empty → None; anything but YYYY-MM-DD is an
    error at save time, not a warning that silently never comes."""
    value = str(token_expires or "").strip()
    if not value:
        return None
    try:
        return date.fromisoformat(value[:10])
    except ValueError:
        raise ValueError(f"Token expiry '{value}' is not a date (use YYYY-MM-DD)")


def _currency(value) -> str | None:
    """A currency form value: empty → None; otherwise an ISO 4217 code."""
    code = str(value or "").strip().upper()
    if not code:
        return None
    if not re.fullmatch(r"[A-Z]{3}", code):
        raise ValueError(f"Currency '{value}' is not a three-letter code (like SEK or EUR)")
    return code


_CUSTOMER_ORDER = 'c.sort_order, c.customer_name collate "C"'  # the Time Tracker's order


@dataclass(frozen=True)
class TrackerCustomer:
    """An enabled customer as the Time Tracker lists it: a typed row for the
    new front end's API (spec next-ui-build-1 B1)."""

    customer_id: int
    customer_name: str
    currency: str
    color: str | None
    """The colour as stored (the Data Input dialog's picker: #rrggbb), or None."""


@dataclass(frozen=True)
class RunningTimerRow:
    """A running timer: a typed row for the new front end's API (spec
    next-ui-build-1, ticket 06). The keys check_running_timers reads
    (time_id, customer_name, project_name, start_epoch) are fields of the
    same names: it takes `dataclasses.asdict(row)`."""

    time_id: int
    customer_id: int
    customer_name: str
    project_id: int
    project_name: str
    start_time: str
    """The start on the user's clock, YYYY-MM-DD HH:MM:SS."""
    start_epoch: float
    """The start in seconds since 1970-01-01 UTC."""


@dataclass(frozen=True)
class StoppedEntryRow:
    """A time entry stop_timer ended: a typed row for the new front end's API
    (spec next-ui-build-1, ticket 07)."""

    time_id: int
    project_id: int
    """The project it is logged under: another one when the stop moved it."""
    start_time: str
    """The start on the user's clock, YYYY-MM-DD HH:MM:SS."""
    end_time: str
    """The stop on the user's clock, YYYY-MM-DD HH:MM:SS."""
    hours: float


@dataclass(frozen=True)
class TimeEntryRow:
    """A finished time entry: a typed row for the new front end's API (spec
    next-ui-build-2, ticket 06)."""

    time_id: int
    project_id: int
    start_time: str
    """The start on the user's clock, YYYY-MM-DD HH:MM:SS."""
    end_time: str
    """The end on the user's clock, YYYY-MM-DD HH:MM:SS."""
    hours: float
    comment: str | None
    work_item_id: int | None
    """The tracker work item it is for, or None."""


@dataclass(frozen=True)
class ProjectChoice:
    """A project a running timer can be logged under when it stops."""

    project_id: int
    project_name: str


@dataclass(frozen=True)
class ProjectInfo:
    """One of a customer's projects, enabled or not: a typed row for the new
    front end's project form (spec next-ui-build-2, ticket 02)."""

    project_id: int
    customer_id: int
    project_name: str
    enabled: bool
    work_item_id: int | None
    """Its default work item (Git ID), or None."""


@dataclass(frozen=True)
class AddedProject:
    """What add_project did: added a project, or enabled a disabled one again."""

    project_id: int
    enabled_again: bool


@dataclass(frozen=True)
class CustomerInfo:
    """A customer, enabled or not: a typed row for the new front end (spec
    next-ui-build-2, ticket 03)."""

    customer_id: int
    customer_name: str
    enabled: bool
    color: str | None
    """The colour as stored, or None (decision 49, Q22: Add customer's
    disabled rows show it)."""


@dataclass(frozen=True)
class RatePeriod:
    """One period of a customer's hourly rate: from a day until the next
    change, valid_to its last day (None: still in force)."""

    valid_from: date
    valid_to: date | None
    wage: int


@dataclass(frozen=True)
class CustomerDetails:
    """A customer as the new front end's customer form shows it (spec
    next-ui-build-2, ticket 04): its settings, its tracker and its rate
    periods, oldest first."""

    customer_id: int
    customer_name: str
    enabled: bool
    color: str | None
    """The colour as stored, or None."""
    expected_work_pct: float | None
    currency: str
    tracker_name: str | None
    tracker_project: str | None
    extra_tracker_projects: tuple[str, ...]
    """The tracker projects linked beyond the main one."""
    rates: tuple[RatePeriod, ...]


@dataclass(frozen=True)
class ChangedCustomer:
    """What change_customer did: the customer as it is then, whether the
    change touched what the user's tracker connection is made of, and how
    many time entries its rate change re-priced."""

    customer: CustomerDetails
    tracker_changed: bool
    entries_repriced: int = 0
    """The finished time entries a rate change re-priced (0 without one)."""


@dataclass(frozen=True)
class RatePlan:
    """What setting a customer's hourly rate from a day does, or did: a typed
    row for the new front end's customer form (spec next-ui-build-2, ticket
    05), from the plan preview_customer_rate and set_customer_rate work with."""

    customer_id: int
    currency: str
    wage: int
    valid_from: date
    before: tuple[RatePeriod, ...]
    """The rate periods as they are (or were), oldest first."""
    after: tuple[RatePeriod, ...]
    """The rate periods after the change, oldest first."""
    entries: int
    """The finished time entries re-priced: those dated where the rate
    changes, whose own rate was another. A running timer has no cost yet: it
    takes the new rate, and is priced at it when it stops."""
    first_day: date | None
    """The first re-priced entry's date, None without any."""
    last_day: date | None
    cost_before: Decimal
    """The re-priced entries' cost before the change, in the customer's currency."""
    cost_after: Decimal
    """Their cost after it."""


@dataclass(frozen=True)
class BonusPeriod:
    """One period of the user's bonus: from a day until the next change,
    valid_to its last day (None: still in force). A day outside every period
    has no bonus."""

    valid_from: date
    valid_to: date | None
    percent: Decimal
    """The bonus in percent of what the user bills: 10 for 10 %."""


@dataclass(frozen=True)
class BonusAmount:
    """The bonus of the entries a bonus change re-prices, in one currency
    (their customers'): money is never totalled across currencies."""

    currency: str
    entries: int
    """The finished entries re-priced in it."""
    before: Decimal
    """Their user_bonus before the change."""
    after: Decimal
    """Their user_bonus after it."""


@dataclass(frozen=True)
class BonusPlan:
    """What a bonus change does, or did: a typed row for the new front end's
    Bonus drawer (spec next-ui-build-3, ticket 08; decision 42), from
    preview_bonus_change, change_bonus and remove_bonus_change."""

    percent: Decimal
    """The bonus from valid_from on, in percent; for a removal the earlier
    period's, which takes the removed one's days."""
    valid_from: date
    before: tuple[BonusPeriod, ...]
    """The bonus periods as they are (or were), newest first."""
    after: tuple[BonusPeriod, ...]
    """The bonus periods after the change, newest first."""
    entries: int
    """The finished time entries re-priced: those dated where the bonus
    changes, whose own bonus was another. A running timer takes the new bonus
    and is priced at it when it stops, so it is not counted (build 2's C17)."""
    first_day: date | None
    """The first re-priced entry's date, None without any."""
    last_day: date | None
    amounts: tuple[BonusAmount, ...]
    """Their bonus before and after, per currency, in currency order."""


@dataclass(frozen=True)
class BonusHistory:
    """The user's bonus as the Bonus drawer shows it (spec next-ui-build-3,
    ticket 08): today's, and every period."""

    current: BonusPeriod | None
    """The period that covers today on the user's calendar (users.timezone):
    the bonus a timer started today takes (_snapshots). None when no period
    does: no bonus yet, the last one has ended, or the first starts later."""
    periods: tuple[BonusPeriod, ...]
    """Every period, newest first: a later one than today's comes first."""


@dataclass(frozen=True)
class TrackerInfo:
    """One of the user's trackers as the new front end shows it (spec
    next-ui-build-3 C1, C9): never its token (decision 40), only whether one
    is stored and when it expires."""

    tracker_name: str
    integration_type: str
    """devops, jira or demo."""
    address: str | None
    """The Azure DevOps organisation or the Jira site, as stored; None for none."""
    has_token: bool
    """A token is stored and the data folder's key reads it: False for one a
    backup restored without its `.pat_key` holds, so the form asks for it."""
    token_expires: date | None
    customers: tuple[str, ...]
    """The user's enabled customers on it, in the Time Tracker's order."""
    disabled_customers: tuple[str, ...]
    """The user's disabled customers on it, in the Time Tracker's order: a
    delete takes it off them too (decision 49, Q21)."""
    email: str | None
    """Jira's account email: the part before the ":" of its decrypted
    credentials, never the token; None for other types, or without one the
    key reads."""


@dataclass(frozen=True)
class RemovedTracker:
    """A tracker remove_tracker deleted, and the customers it was taken off."""

    tracker_name: str
    customers: tuple[str, ...]
    """Its customers, enabled or not, in the Time Tracker's order: none of
    them has a tracker now."""


@dataclass(frozen=True)
class TrackerUse:
    """A tracker and what the user's enabled customers on it use: their
    names (a ready engine lists projects per customer) and their tracker
    projects, main and more, by name."""

    tracker_name: str
    integration_type: str
    customers: tuple[str, ...]
    projects: tuple[str, ...]


@dataclass(frozen=True)
class ReportCustomerRow:
    """A customer, enabled or not, as the new front end's Reports knows it
    (spec next-ui-build-4 D2): its colour, currency and expected work %."""

    customer_id: int
    customer_name: str
    color: str | None
    """The colour as stored, or None."""
    currency: str
    expected_work_pct: float | None
    """Its share of a full-time target in percent, or None when it has none."""
    enabled: bool


@dataclass(frozen=True)
class ReportProjectRow:
    """A project's time in a report range (spec next-ui-build-4 D2, D3), for
    a project with entries there. Money is in the customer's currency."""

    customer_id: int
    customer_name: str
    currency: str
    project_id: int
    project_name: str
    hours: float
    """Running timers counted up to now."""
    amount: Decimal
    """The completed entries' cost, plus each running timer's hours so far at
    its own rate (wage_snapshot)."""
    bonus: Decimal
    """The completed entries' user_bonus, plus each running timer's hours so
    far × its rate × its bonus_pct_snapshot, the way a stop prices it."""


@dataclass(frozen=True)
class ReportDayRow:
    """A customer's hours on one day of a report range: the (local) day the
    entries start on, running timers counted up to now."""

    day: date
    customer_id: int
    hours: float


@dataclass(frozen=True)
class ReportCounts:
    """How many entries a report range has, and on how many days."""

    entries: int
    """Running timers included."""
    active_days: int
    """The distinct (local) days the entries start on."""


@dataclass(frozen=True)
class ReportWorkItemRow:
    """A work item's hours in a report range, for one customer."""

    work_item_id: int
    customer_id: int
    label: str
    """"<ref> - <title>" from the work_items cache as export_entries builds
    it, the id alone when the item isn't cached."""
    hours: float


@dataclass(frozen=True)
class ReportRows:
    """Everything one report reads (spec next-ui-build-4 D2, D3), all of it
    in one transaction (PgDatabase.report_rows): Postgres' now() is that
    transaction's start, so a running timer counts the same hours in every
    part."""

    customers: list[ReportCustomerRow]
    """Every customer, enabled or not, by name."""
    projects: list[ReportProjectRow]
    """The range's project rows."""
    prev_projects: list[ReportProjectRow]
    """The comparison range's."""
    counts: ReportCounts
    prev_counts: ReportCounts
    days: list[ReportDayRow]
    """The range's hours per day and customer."""
    work_items: list[ReportWorkItemRow]
    """The range's top 10 work items."""


class TimerConflict(ValueError):
    """start_timer or stop_timer refused: start_timer when the project has a
    running timer or it (or its customer) is disabled, stop_timer when no
    timer runs on it. start_timer starts only, never stops; stop_timer stops
    only, never starts."""


class InvalidStop(ValueError):
    """stop_timer refused the stop's values: a stop before the timer's start,
    or a move to a project that is not another of the same customer's.
    NiceGUI's insert_time_row refuses a stop before the start with it too
    (decision 46)."""


class InvalidStart(ValueError):
    """NiceGUI's insert_timer_start_row refused the typed start: more than 2
    minutes ahead of now, with the API's message (decision 48)."""


class InvalidEntry(ValueError):
    """add_time_entry or edit_finished_entry refused the entry's times: an
    end before its start. NiceGUI's insert_manual_time_row and
    update_time_entry refuse one with it too (decision 46)."""


class EntryConflict(ValueError):
    """edit_finished_entry or delete_finished_entry refused: the entry is a
    running timer's, which the stop dialog stops or discards."""


class ProjectConflict(ValueError):
    """add_project or change_project refused: the name is another project's
    of the same customer (for add_project an enabled one's: a disabled one is
    enabled again), or add_project's or enable_project_again's customer is
    disabled."""


class DisableConflict(ValueError):
    """disable_idle_project or disable_idle_customer refused: a timer runs on
    the project, or on one of the customer's projects (decision 33)."""


class CustomerConflict(ValueError):
    """add_customer or change_customer refused the name: another customer of
    the user's has it, enabled or not (decision 32)."""


class InvalidCustomer(ValueError):
    """add_customer, change_customer or preview_rate_change refused a value: a
    tracker the user does not have, or a negative rate."""


class RateConflict(ValueError):
    """remove_rate_change refused: no rate period starts on that day, or it is
    the customer's first, which has no earlier rate to take its place."""


class BonusConflict(ValueError):
    """preview_bonus_change or change_bonus refused the change: a date on or
    before the latest bonus period's start, or the percent the bonus already
    is; remove_bonus_change refused: no bonus period starts on that day, or it
    is the first, which has no earlier bonus to take its place."""


class InvalidBonus(ValueError):
    """preview_bonus_change or change_bonus refused a percent outside 0 to 100."""


class TrackerConflict(ValueError):
    """add_tracker or change_tracker refused the name: another tracker of the
    user's has it."""


class InvalidTracker(ValueError):
    """add_tracker or change_tracker refused a value: no name, a type that is
    not Azure DevOps or Jira (add_tracker), an Azure DevOps tracker without its
    organisation, a Jira one without its site, account email or API token, a
    new tracker without its token, or a change that keeps a stored token the
    data folder's key can't read. Its message never holds the token."""


class TokenNotEncrypted(RuntimeError):
    """add_tracker or change_tracker could not encrypt the token (the
    server's setup: no `cryptography`, or no usable `.pat_key`), so nothing
    was saved. Raised before the database sees the token: the schema refuses
    a plain one, and its refusal would quote the row, token and all."""


STOP_BEFORE_START = "Stop time can't be before the timer's start"
START_IN_THE_FUTURE = "The start is in the future"
"""A start from past time more than 2 minutes ahead of now: the API's 422
(src/api/routes_timers.py) and NiceGUI's InvalidStart (decision 48)."""
MOVE_TO_OTHER_CUSTOMER = "A timer can only move to another project of the same customer"
END_BEFORE_START = "The end is before the start"
ENTRY_TIMER_RUNS = "The entry's timer is still running. Stop it first."


def _timer_runs_text(project_name: str) -> str:
    """Why a disable was refused: the timer running on `project_name`."""
    return f"A timer runs on {project_name}. Stop it first."


def _customer_exists_text(name: str, enabled: bool) -> str:
    """Why add_customer refused `name` (decision 32): an enabled customer's
    rate changes through Update customer, a disabled one is enabled again."""
    if enabled:
        return f"{name} already exists. To change its rate, use Update customer in its menu."
    return f"{name} is disabled. Enable it again instead of adding it."


def _customer_taken_text(name: str, enabled: bool) -> str:
    """Why change_customer refused `name`: another customer has it."""
    return f"Another customer is named {name}." if enabled else \
        f"A disabled customer is named {name}."


TRACKER_TYPES = ("devops", "jira")
"""The tracker types add_tracker makes; the Demo tracker is only seeded."""
TRACKER_NEEDS_NAME = "A tracker needs a name"
TRACKER_TYPE_UNKNOWN = "A tracker is Azure DevOps or Jira"
DEVOPS_NEEDS_ORGANISATION = "An Azure DevOps tracker needs its organisation"
JIRA_NEEDS_SITE = "A Jira tracker needs its site"
JIRA_NEEDS_EMAIL = "A Jira tracker needs the account email"
JIRA_NEEDS_TOKEN = "A Jira tracker needs its API token"
NEW_TRACKER_NEEDS_TOKEN = "A new tracker needs its token"
TOKEN_NOT_ENCRYPTED = "The token can't be encrypted here, so the tracker was not saved"
STORED_TOKEN_UNREADABLE = "Paste the token again: the stored one can't be read here."
UNREADABLE_TOKEN_WARNING = (
    "A stored tracker token can't be read with this data folder's .pat_key (a backup "
    "restored without its key?): its tracker asks for the token again")
"""The one WARNING a process logs when it meets such a token (_quiet_token)."""

_unreadable_token_warned = False
"""UNREADABLE_TOKEN_WARNING was logged in this process."""
_unreadable_token_lock = threading.Lock()


class _QuietLog:
    """The log decrypt_pat gets for a read that may meet a token the key
    can't read: its errors are noted, not logged, so a list read per request
    logs none (the caller warns once per process, _warn_unreadable_token);
    its other lines go to `log`."""

    def __init__(self, log):
        self._log = log
        self.errors: list[str] = []

    def error(self, msg, *args, **kwargs):
        self.errors.append(str(msg) % args if args else str(msg))

    def warning(self, msg, *args, **kwargs):
        self._log.warning(msg, *args, **kwargs)

    def info(self, msg, *args, **kwargs):
        self._log.info(msg, *args, **kwargs)

    def debug(self, msg, *args, **kwargs):
        self._log.debug(msg, *args, **kwargs)


def _warn_unreadable_token(log, why: list[str]) -> None:
    """UNREADABLE_TOKEN_WARNING with what decrypt_pat said, once per process."""
    global _unreadable_token_warned
    with _unreadable_token_lock:
        if _unreadable_token_warned:
            return
        _unreadable_token_warned = True
    log.warning(f"{UNREADABLE_TOKEN_WARNING} ({why[0]})" if why else UNREADABLE_TOKEN_WARNING)


def _tracker_exists_text(name: str) -> str:
    """Why add_tracker or change_tracker refused `name` (the mockup's words)."""
    return f"A tracker named {name} exists already."


def _text(value) -> str:
    """A form value as stored: spaces around it dropped, "" for none."""
    return str(value or "").strip()


def _tracker_address(kind: str, address) -> str:
    """The organisation (Azure DevOps) or site (Jira) as stored, or
    InvalidTracker without one."""
    text = _text(address)
    if not text:
        raise InvalidTracker(JIRA_NEEDS_SITE if kind == "jira" else DEVOPS_NEEDS_ORGANISATION)
    return text


def _tracker_expiry(token_expires) -> date | None:
    """A token's expiry as stored (None clears it), or InvalidTracker."""
    if token_expires is None or isinstance(token_expires, date):
        return token_expires
    try:
        return _clean_expiry(token_expires)
    except ValueError as e:
        raise InvalidTracker(str(e)) from None


def jira_parts(credentials: str) -> tuple[str, str]:
    """(email, API token) of Jira's decrypted "email:token" credentials;
    ("", "") for anything else, so a token stored without its email is never
    taken for an email."""
    if ":" not in (credentials or ""):
        return "", ""
    email, _, token = credentials.partition(":")
    return email.strip(), token.strip()


def _tracker_project(value) -> str | None:
    """A tracker project as stored: spaces around it dropped, None for none."""
    text = str(value or "").strip()
    return text or None


def _extra_projects(values, main: str | None) -> list[str]:
    """More tracker projects as stored: each once, in order, without blanks
    and without the main one (as update_customer keeps them)."""
    extras = (str(p).strip() for p in values or () if p and str(p).strip())
    return list(dict.fromkeys(p for p in extras if p != main))


def _tracker_settings(tracker, project, extras) -> tuple:
    """A customer's tracker, tracker project and more tracker projects as
    add_customer and change_customer store them: the projects only with a
    tracker, the main one as _tracker_project keeps it, the more ones as
    _extra_projects does. change_customer compares a customer's stored ones
    this way too, so values NiceGUI kept as typed count as what they are."""
    if tracker is None:
        return None, None, []
    main = _tracker_project(project)
    return tracker, main, _extra_projects(extras, main)


class _KeepColor:
    def __repr__(self) -> str:
        return "KEEP_COLOR"


KEEP_COLOR = _KeepColor()
"""change_customer's colour when the change leaves it as it is: a stored one
that is not #rrggbb too, which the API shows as none (spec C14)."""


def _code_only(query: str) -> str:
    """`query` with string literals, quoted identifiers, comments and
    dollar-quoted bodies blanked out — the SQL structure that is left."""
    out, i, n = [], 0, len(query)
    while i < n:
        if query.startswith("--", i):
            end = query.find("\n", i)
            i = n if end < 0 else end
        elif query.startswith("/*", i):
            depth, i = 1, i + 2
            while i < n and depth:
                if query.startswith("/*", i):
                    depth, i = depth + 1, i + 2
                elif query.startswith("*/", i):
                    depth, i = depth - 1, i + 2
                else:
                    i += 1
        elif query[i] in "'\"":
            quote, i = query[i], i + 1
            while i < n and not (query[i] == quote and query[i + 1:i + 2] != quote):
                i += 2 if query[i] == quote else 1
            i += 1
        elif m := re.match(r"\$([A-Za-z_]\w*)?\$", query[i:]):
            end = query.find(m.group(0), i + len(m.group(0)))
            i = n if end < 0 else end + len(m.group(0))
        else:
            out.append(query[i])
            i += 1
            continue
        out.append(" ")
    return "".join(out)


_USER_QUERY_START = re.compile(r"\s*\(*\s*(select|with|values|table)\b", re.IGNORECASE)


def _user_select(query: str) -> str:
    """`query`, trailing semicolons dropped, if it is one SELECT (or WITH,
    VALUES, TABLE); otherwise a ValueError worded for the user. This only
    words the refusal: the read-only role, the READ ONLY transaction and the
    one-statement protocol are what enforce it."""
    code = _code_only(query).strip()
    while code.endswith(";"):
        code = code[:-1].rstrip()
    if not code:
        raise ValueError("Write a query first")
    if ";" in code:
        raise ValueError("Run one statement at a time")
    if not _USER_QUERY_START.match(code):
        raise ValueError("Only SELECT queries run here — the query editor reads, it doesn't write")
    text = query.strip()
    while text.endswith(";"):
        text = text[:-1].rstrip()
    return text


def _shown(value):
    """A result value as the grid shows it: times as the user's local wall
    clock (the query ran in the user's zone)."""
    if isinstance(value, datetime):
        return value.strftime("%Y-%m-%d %H:%M:%S")
    return value


def _money(started: datetime, ended: datetime, wage: int, bonus: Decimal):
    """(duration_hours, cost, user_bonus): the exact duration, and money
    computed from it and rounded once."""
    hours = Decimal((ended - started) // timedelta(microseconds=1)) / _MICROS_PER_HOUR
    cost = (Decimal(wage) * hours).quantize(_CENT, ROUND_HALF_UP)
    user_bonus = (Decimal(bonus) * Decimal(wage) * hours).quantize(_CENT, ROUND_HALF_UP)
    return hours, cost, user_bonus


def _public(plan: dict) -> dict:
    """A rate plan without the internals only the write needs."""
    return {k: v for k, v in plan.items() if k not in ("key", "changes", "days")}


def _typed_plan(plan: dict) -> RatePlan:
    """A rate plan as the new front end gets it: the finished entries it
    re-prices counted, a running timer (a change without a cost) not."""
    days = [day for (_, cost, _, _), day in zip(plan["changes"], plan["days"])
            if cost is not None]
    return RatePlan(
        customer_id=int(plan["key"]), currency=plan["currency"], wage=plan["wage"],
        valid_from=plan["valid_from"],
        before=tuple(RatePeriod(f, t, int(w)) for f, t, w in plan["before"]),
        after=tuple(RatePeriod(f, t, int(w)) for f, t, w in plan["after"]),
        entries=len(days), first_day=min(days, default=None), last_day=max(days, default=None),
        cost_before=Decimal(plan["cost_before"]), cost_after=Decimal(plan["cost_after"]))


def _rate_values(wage, valid_from, refusal=ValueError) -> tuple[int, date]:
    """(wage, its first day) from a form's values; `refusal` for a negative rate."""
    wage = int(round(float(wage)))
    if wage < 0:
        raise refusal("An hourly rate can't be negative")
    return wage, date.fromisoformat(str(valid_from)[:10])


_MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")


def _day_text(day: date) -> str:
    """A day as the new front end shows one: "5 Nov 2026" (no locale involved)."""
    return f"{day.day} {_MONTHS[day.month - 1]} {day.year}"


def _repriced(plan: dict) -> str:
    return f"; {plan['entries']} time entries re-priced" if plan["entries"] else ""


def _day(date_key: int) -> date:
    return date(date_key // 10000, date_key // 100 % 100, date_key % 100)


def _period_of(periods: list[tuple], day: date) -> int:
    """The index of the period whose rate applies on `day`, as _snapshots
    looks it up: the period holding the day, else the first."""
    for i, (start, end, _) in enumerate(periods):
        if start <= day and (end is None or day <= end):
            return i
    return 0


def _rate_on(periods: list[tuple], day: date) -> int:
    """The rate in force on `day` (0 without any period)."""
    return periods[_period_of(periods, day)][2] if periods else 0


def _with_rate(periods: list[tuple], start: date, wage: int) -> list[tuple]:
    """`periods` — (valid_from, valid_to or None, wage), oldest first — with
    `wage` in force from `start` until the next change after it: a period it
    cuts into ends the day before, one starting that day is replaced, and
    neighbours with the same rate merge."""
    later = [p for p in periods if p[0] > start]
    end = later[0][0] - timedelta(days=1) if later else None
    earlier = [(f, t if t is not None and t < start else start - timedelta(days=1), w)
               for f, t, w in periods if f < start]
    merged = []
    for f, t, w in sorted([*earlier, (start, end, wage), *later]):
        if merged and merged[-1][2] == w and merged[-1][1] == f - timedelta(days=1):
            merged[-1] = (merged[-1][0], t, w)
        else:
            merged.append((f, t, w))
    return merged


_BONUS_STEP = Decimal("0.0001")
"""bonuses.bonus_pct is a fraction, numeric(5,4): 0.1000 for 10 %."""


def _bonus_values(percent, valid_from) -> tuple[Decimal, date]:
    """(the bonus as the column holds it, its first day) from a form's
    values; InvalidBonus for a percent outside 0 to 100."""
    try:
        value = Decimal(str(percent))
    except InvalidOperation:
        value = Decimal("NaN")
    if not value.is_finite() or not 0 <= value <= 100:
        raise InvalidBonus("A bonus is a percent from 0 to 100.")
    return (value / 100).quantize(_BONUS_STEP, ROUND_HALF_UP), \
        date.fromisoformat(str(valid_from)[:10])


def _percent(fraction) -> Decimal:
    """A stored bonus (0.1000) in percent (10.00)."""
    return (Decimal(fraction) * 100).quantize(_CENT)


def _percent_text(fraction) -> str:
    """A stored bonus as the new front end shows one: "10" for 0.1000,
    "12.5" for 0.1250."""
    return format((Decimal(fraction) * 100).normalize(), "f")


def _bonus_period_on(periods: list[tuple], day: date) -> tuple | None:
    """The bonus period holding `day`, as _snapshots looks it up; None for none."""
    return next((p for p in periods if p[0] <= day and (p[1] is None or day <= p[1])), None)


def _bonus_on(periods: list[tuple], day: date) -> Decimal:
    """The bonus in force on `day`, as _snapshots looks it up: the period
    holding the day, else none (0)."""
    period = _bonus_period_on(periods, day)
    return period[2] if period else Decimal(0)


def _typed_bonus_period(period: tuple) -> BonusPeriod:
    first, end, bonus = period
    return BonusPeriod(first, end, _percent(bonus))


def _typed_bonus_periods(periods: list[tuple]) -> tuple[BonusPeriod, ...]:
    """(valid_from, valid_to, bonus_pct) periods, oldest first, as typed rows,
    newest first."""
    return tuple(_typed_bonus_period(p) for p in reversed(periods))


def _typed_bonus_plan(plan: dict) -> BonusPlan:
    """A bonus plan as the new front end gets it: the finished entries it
    re-prices counted, with their bonus per currency; a running timer (a
    change without a user_bonus) not."""
    totals: dict[str, list] = {}
    for currency, _, old, new in plan["finished"]:
        total = totals.setdefault(currency, [0, Decimal(0), Decimal(0)])
        total[0] += 1
        total[1] += old
        total[2] += new
    days = [day for _, day, _, _ in plan["finished"]]
    return BonusPlan(
        percent=_percent(plan["bonus"]), valid_from=plan["valid_from"],
        before=_typed_bonus_periods(plan["before"]), after=_typed_bonus_periods(plan["after"]),
        entries=len(days), first_day=min(days, default=None), last_day=max(days, default=None),
        amounts=tuple(BonusAmount(currency, n, before, after)
                      for currency, (n, before, after) in sorted(totals.items())))


def _bonus_repriced(plan: BonusPlan) -> str:
    return f"; {plan.entries} time entries re-priced" if plan.entries else ""


class PgDatabase:
    backend = "postgres"

    def __init__(self, pools: Pools, log_engine, user_key: int = LOCAL_USER,
                 secrets_dir: str = "data"):
        self.pools = pools
        self.log_engine = log_engine
        self.user_key = user_key
        # pat_crypto keeps the Fernet key (.pat_key) beside "the database
        # file"; for Postgres that is secrets_dir — data/, as in 5.x.
        self.db_file = os.path.join(secrets_dir, "postgres")
        self._timezone_names: list[str] | None = None  # get_timezone_names()

    # ── plumbing ────────────────────────────────────────────────────────────

    def _tx(self):
        return self.pools.transaction(self.user_key)

    @staticmethod
    def _df(conn, query: str, params=None) -> pd.DataFrame:
        cur = conn.cursor()
        cur.adapters.register_loader("numeric", FloatLoader)  # today's floats
        cur.execute(query, params)
        columns = [c.name for c in cur.description] if cur.description else []
        return pd.DataFrame(cur.fetchall(), columns=columns)

    @staticmethod
    def _one(conn, query: str, params=None):
        row = conn.execute(query, params).fetchone()
        return row[0] if row else None

    @staticmethod
    def _timezone(conn) -> ZoneInfo:
        return ZoneInfo(conn.execute(
            "select timezone from users where key_user = app_user()").fetchone()[0])

    def initialize_db(self) -> None:
        """The schema comes from migrations (src/migrator.py). At startup:
        this user's default saved queries — the query editor's presets —
        are added or brought up to date (the editor can't change them)."""
        with self._tx() as conn:
            self._seed_default_queries(conn)

    def _seed_default_queries(self, conn) -> None:
        for name, text in self.DEFAULT_QUERIES.items():
            row = conn.execute(
                "select key_saved_query, is_default from saved_queries "
                "where query_name = %s and deleted_at is null", (name,)).fetchone()
            if row is None:
                conn.execute("insert into saved_queries (query_name, query_sql, is_default) "
                             "values (%s, %s, true)", (name, text))
            elif row[1]:
                conn.execute("update saved_queries set query_sql = %s "
                             "where key_saved_query = %s and query_sql is distinct from %s",
                             (text, row[0], text))

    def close(self) -> None:
        self.pools.close()

    def fetch_query(self, query: str, params=None) -> pd.DataFrame:
        with self._tx() as conn:
            return self._df(conn, query, params)

    def execute_query(self, query: str, params=None) -> None:
        with self._tx() as conn:
            conn.execute(query, params)

    # ── the user's time zone (6.4.0, D21) ───────────────────────────────────

    def get_timezone_names(self) -> list[str]:
        """The zones a user can pick: clock.zone_names() that this Postgres
        knows too — a newer Debian moved old aliases such as Asia/Calcutta to
        tzdata-legacy, which Python may still list. Read once per instance."""
        if self._timezone_names is None:
            with self._tx() as conn:
                known = {row[0] for row in conn.execute("select name from pg_timezone_names")}
            self._timezone_names = [name for name in clock.zone_names() if name in known]
        return list(self._timezone_names)

    def get_user_timezone(self) -> str:
        """The signed-in user's time zone, an IANA name (users.timezone)."""
        with self._tx() as conn:
            return self._one(conn, "select timezone from users where key_user = app_user()")

    def set_user_timezone(self, name: str) -> str:
        """Set the signed-in user's time zone; returns its name. ValueError for
        a zone the app doesn't offer, before the database is reached, and for
        one this Postgres doesn't know (every local time would fail on it).
        Existing entries keep their dates: fk_date is stored, not derived."""
        zone = clock.user_zone(name)
        with self._tx() as conn:
            if not self._one(conn, "select exists (select from pg_timezone_names where name = %s)",
                             (zone.key,)):
                raise ValueError(f"The database does not know the time zone '{zone.key}'")
            if conn.execute("update users set timezone = %s where key_user = app_user()",
                            (zone.key,)).rowcount != 1:
                raise ValueError("No signed-in user to set the time zone for")
        return zone.key

    # ── time entries: the one write path ────────────────────────────────────

    @staticmethod
    def _hold_bonuses(conn) -> None:
        """The user's bonuses held for a write that takes a bonus snapshot or
        computes a user_bonus (a start, a stop, an added or edited entry, a
        rate's re-pricing), until it commits: the user's row for share. A
        bonus change or removal holds that row for no key update
        (_lock_bonuses), so the two take turns: when the bonus write comes
        first, this write waits and then reads its periods and the snapshot
        it gave; when this write comes first, the bonus write waits and then
        reads what this one wrote, a stop's user_bonus and a start's new
        entry, and re-prices them. Writes that only share it do not wait for
        each other. This is the least locking that holds both ways: the bonus
        writes reading their entries for update instead would hold back a
        stop, but not a start, whose new entry they cannot see before it
        commits. Taken again in one transaction it changes nothing; taken
        before the write locks an entry (stop_timer, edit_finished_entry),
        since a bonus write holding the row may be waiting for that entry."""
        conn.execute("select key_user from users where key_user = app_user() for share")

    @staticmethod
    def _hold_rates(conn, key_project: int | None = None, *,
                    key_customer: int | None = None) -> None:
        """The rates of the project's customer (or of the customer
        `key_customer`) held for a write that ends an entry, computes its
        cost or takes its wage snapshot (a stop, an added entry, an edit of
        its times, NiceGUI's Start from past time in insert_timer_start_row,
        a pasted import in import_pasted_entries, once per customer it
        finds here), until it commits: the user's bonuses first
        (_hold_bonuses), then the customer's row for share. A rate change or
        removal locks that row for update before it reads the customer's
        entries (_rate_plan_for), so the two take turns: when the rate write
        comes first, this write waits and then reads the entry's new wage
        snapshot; when this write comes first, the rate write waits and then
        re-prices what it wrote (a stopped entry's cost and user_bonus
        instead of clearing them as a running timer's, a started or
        imported entry's wage snapshot). Writes that only share it do not
        wait for each other. It keeps the lock order the code uses, so no
        deadlock is added: the user's row, then the customer's, then the
        project's, then the entry's. It is therefore taken before the write
        locks or updates an entry, or adds a project to the customer, since
        a rate write holding the customer may be waiting for that entry.
        (start_timer takes the user's row last, in _snapshots: only a bonus
        write holds that row against it, and a bonus write locks no customer
        or project.)"""
        PgDatabase._hold_bonuses(conn)
        if key_customer is not None:
            conn.execute("select key_customer from customers where key_customer = %s "
                         "for share", (key_customer,))
            return
        conn.execute("select key_customer from customers where key_customer = "
                     "(select fk_customer from projects where key_project = %s) for share",
                     (key_project,))

    @staticmethod
    def _hold_entry_rates(conn, key_time_entry: int) -> None:
        """The rates of the entry's customer held, as _hold_rates holds a
        project's (only the bonuses when there is no such entry)."""
        PgDatabase._hold_rates(conn, PgDatabase._one(
            conn, "select fk_project from time_entries where key_time_entry = %s",
            (int(key_time_entry),)))

    @staticmethod
    def _snapshots(conn, key_project: int, day: date) -> tuple[int, Decimal]:
        """(wage, bonus) in force on `day`. Before a customer's first wage
        period the first wage applies; with no bonus period, no bonus. The
        user's bonuses are held first (_hold_bonuses), so a bonus write at
        the same time cannot leave the entry with the snapshot it replaced."""
        PgDatabase._hold_bonuses(conn)
        wage = conn.execute(
            """
            select w.wage
            from customer_wages w
            join projects p on p.fk_customer = w.fk_customer
            where p.key_project = %(project)s
            order by (%(day)s between w.valid_from and coalesce(w.valid_to, 'infinity')) desc,
                     w.valid_from
            limit 1
            """,
            {"project": key_project, "day": day},
        ).fetchone()
        bonus = conn.execute(
            """
            select bonus_pct from bonuses
            where deleted_at is null
              and %s between valid_from and coalesce(valid_to, 'infinity')
            """,
            (day,),
        ).fetchone()
        return (wage[0] if wage else 0), (bonus[0] if bonus else Decimal(0))

    def _start(self, conn, key_project: int, start: datetime, tz: ZoneInfo,
               git_id=None, comment=None) -> int:
        """A new entry started at `start`, naive on the clock of `tz`, with
        the snapshots of its day; its key. Its fold is kept: the second pass
        of the autumn's repeated hour is stored as that moment."""
        wage, bonus = self._snapshots(conn, key_project, start.date())
        return self._one(
            conn,
            """
            insert into time_entries (fk_project, started_at, fk_date, wage_snapshot,
                                      bonus_pct_snapshot, bk_work_item, comment)
            values (%s, %s, %s, %s, %s, %s, %s)
            returning key_time_entry
            """,
            (key_project, start.replace(tzinfo=tz), _date_key(start), wage, bonus,
             _work_item(git_id), comment),
        )

    @staticmethod
    def _stop(conn, key_time_entry: int, ended: datetime, **changes) -> None:
        """End (or re-price) an entry from its stored start and snapshots;
        `changes` are further columns to set in the same update. The user's
        bonuses are held before the snapshot is read (_hold_bonuses): a bonus
        write at the same time either comes first, and the entry is priced
        at the snapshot it gave, or waits and re-prices the ended entry. Its
        callers hold the customer's rates first (_hold_rates), before any
        lock on the entry, so a rate change or removal takes turns with it
        the same way."""
        PgDatabase._hold_bonuses(conn)
        started, wage, bonus = conn.execute(
            "select started_at, wage_snapshot, bonus_pct_snapshot from time_entries "
            "where key_time_entry = %s", (key_time_entry,)).fetchone()
        hours, cost, user_bonus = _money(started, ended, wage or 0, bonus or 0)
        columns = {"ended_at": ended, "duration_hours": hours, "cost": cost,
                   "user_bonus": user_bonus, **changes}
        assignments = ", ".join(f"{c} = %({c})s" for c in columns)
        conn.execute(
            f"update time_entries set {assignments} where key_time_entry = %(key)s",
            {**columns, "key": key_time_entry},
        )

    def insert_time_row(
        self, customer_id: int, project_id: int, git_id: int = None,
        comment: str = None, new_project_id: int = None, end_time: str = None,
    ):
        """Toggle the project's timer: start one at now, or stop the running
        one — optionally at `end_time`, and re-assigned to `new_project_id`.
        A typed `end_time` (local) is read after the timer's start
        (clock.end_instant: in the autumn's repeated hour, the second pass
        when the first is before the start, decision 45); a stop now is now's
        own moment (clock.now_in keeps its fold). InvalidStop(STOP_BEFORE_START)
        for a stop before the start, and nothing is written (decision 46).
        Both are compared as UTC moments, as end_instant compares them: two
        times in one zone compare by their wall clocks, dropping the fold,
        and the stored start comes back in the session's zone. The user's
        bonuses and the customer's rates are held first (_hold_rates: the
        user's row, then the customer's), so a bonus or rate write at the
        same time takes turns with the stop or the start."""
        with self._tx() as conn:
            self._hold_rates(conn, int(project_id))
            tz = self._timezone(conn)
            now = clock.now_in(tz).replace(microsecond=0)
            running = conn.execute(
                "select key_time_entry, started_at from time_entries "
                "where fk_project = %s and ended_at is null and deleted_at is null "
                "order by key_time_entry desc limit 1",
                (project_id,),
            ).fetchone()
            if running is None:
                self._start(conn, project_id, now, tz)
                self.log_engine.info(f"Starting timer for project {project_id}")
                return
            running, started = running
            # Only a typed time needs the rule: `now` is naive but keeps its
            # fold (the second pass of the autumn hour), which end_instant drops.
            ended = (clock.end_instant(_parse_local(end_time), tz, started) if end_time
                     else now.replace(tzinfo=tz).astimezone(timezone.utc))
            if ended < started.astimezone(timezone.utc):
                raise InvalidStop(STOP_BEFORE_START)
            moving = new_project_id is not None and int(new_project_id) != int(project_id)
            changes = {"comment": comment, "bk_work_item": _work_item(git_id)}
            if moving:
                changes["fk_project"] = int(new_project_id)
            self._stop(conn, running, ended, **changes)
            self.log_engine.info(
                f"Ending timer for project {project_id}"
                + (f" (re-assigned to {new_project_id})" if moving else ""))

    def insert_timer_start_row(self, customer_id: int, project_id: int, start_time: str):
        """Start a timer at an explicit (local) time instead of now: NiceGUI's
        Start from past time. The typed start is read at now
        (clock.start_instant: in the autumn's repeated hour, the second pass
        when that is not more than 2 minutes ahead of now, decision 47), as
        the API's start reads it. InvalidStart(START_IN_THE_FUTURE) for a
        start more than 2 minutes ahead of now (the API's limit, decision
        48), and nothing is written. The user's bonuses and the customer's
        rates are held first (_hold_rates: the user's row, then the
        customer's), before the snapshots are read, so a bonus or rate
        write at the same time takes turns with the start: one that comes
        first gives the new entry the rate in force on its start day, and
        one that comes second waits and re-prices the new entry."""
        with self._tx() as conn:
            self._hold_rates(conn, int(project_id))
            tz = self._timezone(conn)
            now = clock.now_utc()
            started = clock.start_instant(_parse_local(start_time), tz, now)
            if started - now > clock.AHEAD_LIMIT:
                raise InvalidStart(START_IN_THE_FUTURE)
            # Naive on the user's clock, its fold kept: _start reads it in tz.
            self._start(conn, project_id, started.astimezone(tz).replace(tzinfo=None), tz)

    def start_timer(self, project_id: int, started_at: datetime | None = None
                    ) -> RunningTimerRow:
        """Start the project's timer at now, or at `started_at` (an aware
        instant: the device's time of a replayed start), and return it. Starts
        only, never stops, unlike the toggling insert_time_row: TimerConflict
        when the project has a running timer or it or its customer is
        disabled, LookupError when the user has no such project. The
        customer's row and then the project's are locked first (the order
        add_project and change_project lock in): two starts at once cannot
        both find the project idle, and a disable of the project or its
        customer at the same time (disable_idle_project, disable_idle_customer)
        either comes first, and the start finds it disabled, or waits for the
        start and finds its timer."""
        with self._tx() as conn:
            conn.execute("select key_customer from customers where key_customer = "
                         "(select fk_customer from projects where key_project = %s) for update",
                         (int(project_id),))
            found = conn.execute(
                """
                select p.project_name, p.is_enabled and c.is_enabled
                from projects p join customers c on c.key_customer = p.fk_customer
                where p.key_project = %s
                for update of p
                """,
                (int(project_id),),
            ).fetchone()
            if found is None:
                raise LookupError(f"No project {project_id}")
            name, enabled = found
            if not enabled:
                raise TimerConflict(f"{name} is disabled")
            if self._one(conn, "select exists (select from time_entries where fk_project = %s "
                               "and ended_at is null and deleted_at is null)", (int(project_id),)):
                raise TimerConflict(f"A timer is already running on {name}")
            tz = self._timezone(conn)
            if started_at is None:
                start = clock.now_in(tz)
            else:
                if started_at.tzinfo is None:  # a naive time would be read on the server's clock
                    raise ValueError("started_at must be timezone-aware")
                start = started_at.astimezone(tz).replace(tzinfo=None)
            key = self._start(conn, int(project_id), start.replace(microsecond=0), tz)
            self.log_engine.info(f"Starting timer for project {project_id}")
            return self._running_timer_rows(conn, key)[0]

    def stop_timer(self, project_id: int, ended_at: datetime | None = None,
                   comment: str | None = None, new_project_id: int | None = None,
                   git_id: int | None = None, end_time: datetime | None = None
                   ) -> StoppedEntryRow:
        """Stop the project's running timer at now, at `ended_at` (an aware
        instant: the device's time of a replayed stop) or at `end_time` (the
        stop dialog's time, naive on the user's clock, which wins over
        `ended_at`: read after the timer's start by clock.end_instant, so in
        the autumn's repeated hour it is the second pass when the first is
        before the start, decision 45), with `comment`, and logged under
        `new_project_id` when that is given: another project of the same
        customer, whose wage is the customer's, so the entry's snapshots
        hold. With `git_id` (the work item, as insert_time_row's) the entry is
        for that work item, stored in the same transaction as the stop;
        without it the entry's work item stays as it is. Stops only, never
        starts, unlike the toggling insert_time_row: LookupError when the
        user has no such project, TimerConflict when no timer runs on it,
        InvalidStop for a stop before the timer's start or a move to any
        other project. The stop and the start are compared as UTC moments,
        as insert_time_row compares them: two times in one zone compare by
        their wall clocks, dropping the autumn hour's fold, and the stored
        start comes back in the session's zone. The user's bonuses and the
        customer's rates are held first (_hold_rates: the user's row, then
        the customer's; a bonus write or a rate change at the same time takes
        turns with the stop), then the running entry is locked, so two stops
        at once end it once."""
        if ended_at is not None and ended_at.tzinfo is None:
            raise ValueError("ended_at must be timezone-aware")
        if end_time is not None and end_time.tzinfo is not None:
            raise ValueError("end_time is a naive time on the user's clock")
        with self._tx() as conn:
            # Before the entry's lock, which a bonus or rate write may wait for.
            self._hold_rates(conn, int(project_id))
            found = conn.execute(
                "select project_name, fk_customer from projects where key_project = %s",
                (int(project_id),)).fetchone()
            if found is None:
                raise LookupError(f"No project {project_id}")
            name, customer = found
            running = conn.execute(
                """
                select key_time_entry, started_at from time_entries
                where fk_project = %s and ended_at is null and deleted_at is null
                order by key_time_entry desc limit 1
                for update
                """,
                (int(project_id),),
            ).fetchone()
            if running is None:
                raise TimerConflict(f"No timer is running on {name}")
            key, started = running
            tz = self._timezone(conn)
            if end_time is not None:
                ended_at = clock.end_instant(end_time, tz, started)
            ended = (ended_at or clock.now_utc()).astimezone(timezone.utc).replace(microsecond=0)
            if ended < started.astimezone(timezone.utc):
                raise InvalidStop(STOP_BEFORE_START)
            changes = {"comment": comment}
            if git_id is not None:
                changes["bk_work_item"] = _work_item(git_id)
            moving = new_project_id is not None and int(new_project_id) != int(project_id)
            if moving:
                target = self._one(conn, "select fk_customer from projects where key_project = %s",
                                   (int(new_project_id),))
                if target != customer:
                    raise InvalidStop(MOVE_TO_OTHER_CUSTOMER)
                changes["fk_project"] = int(new_project_id)
            self._stop(conn, key, ended, **changes)
            self.log_engine.info(
                f"Ending timer for project {project_id}"
                + (f" (re-assigned to {new_project_id})" if moving else ""))
            time_id, project, start_time, end_time, hours = conn.execute(
                f"""
                select key_time_entry, fk_project, {_local('started_at')},
                       {_local('ended_at')}, duration_hours::float8
                from time_entries where key_time_entry = %s
                """,
                (key,),
            ).fetchone()
            return StoppedEntryRow(int(time_id), int(project), start_time, end_time, float(hours))

    def insert_manual_time_row(
        self, customer_id: int, project_id: int, start_time: str, end_time: str,
        git_id: int = None, comment: str = None,
    ):
        """A complete entry with explicit (local) start and end. The end is
        read after the start (clock.end_instant: in the autumn's repeated
        hour, the second pass when the first is before the start, decision
        45). InvalidEntry(END_BEFORE_START) for an end before the start, and
        nothing is written (decision 46). The user's bonuses and the
        customer's rates are held first (_hold_rates), so a bonus or rate
        write at the same time takes turns with it."""
        with self._tx() as conn:
            self._hold_rates(conn, int(project_id))
            tz = self._timezone(conn)
            start = _parse_local(start_time)
            started = start.replace(tzinfo=tz)
            ended = clock.end_instant(_parse_local(end_time), tz, started)
            if ended < started:
                raise InvalidEntry(END_BEFORE_START)
            key = self._start(conn, project_id, start, tz, git_id, comment)
            self._stop(conn, key, ended)

    def add_time_entry(self, project_id: int, start: datetime, end: datetime,
                       comment: str | None = None, git_id: int | None = None) -> TimeEntryRow:
        """A finished entry on the enabled project from `start` to `end`, and
        the entry as saved: the new front end's Add time entry (spec
        next-ui-build-2, ticket 06; decision 34), typed and by key (C5), so
        NiceGUI keeps insert_manual_time_row as it is. `start` and `end` are
        naive times on the user's clock (C4), read in their zone. The entry
        belongs to the start's date and takes that day's wage and bonus, also
        when it ends on a later day, as insert_manual_time_row's; with
        `comment` (empty: none) and for the work item `git_id`. The end is
        read after the start as insert_manual_time_row reads it (decision
        45). No overlap check (parity). InvalidEntry for an end before the
        start; LookupError when the user has no such project, or it or its
        customer is disabled. The user's bonuses and the customer's rates
        are held first (_hold_rates), so a bonus or rate write at the same
        time takes turns with it."""
        if start.tzinfo is not None or end.tzinfo is not None:
            raise ValueError("start and end are naive times on the user's clock")
        start, end = start.replace(microsecond=0), end.replace(microsecond=0)
        with self._tx() as conn:
            self._hold_rates(conn, int(project_id))
            enabled = self._one(
                conn,
                "select p.is_enabled and c.is_enabled from projects p "
                "join customers c on c.key_customer = p.fk_customer where p.key_project = %s",
                (int(project_id),))
            if not enabled:  # None: not the user's; False: it or its customer is disabled
                raise LookupError(f"No project {project_id}")
            tz = self._timezone(conn)
            started = start.replace(tzinfo=tz)
            # In the autumn's repeated hour, the second pass when the first is
            # before the start (decision 45). Compared as instants, between
            # which the duration counts: on the night the clocks go forward,
            # 02:30 (an hour that is skipped) lies after 03:10.
            ended = clock.end_instant(end, tz, started)
            if ended < started:
                raise InvalidEntry(END_BEFORE_START)
            key = self._start(conn, int(project_id), start, tz, git_id, comment or None)
            self._stop(conn, key, ended)
            self.log_engine.info(f"Added a time entry to project {project_id}")
            return self._time_entry_row(conn, key)

    _TIME_ENTRY_ROW = (f"key_time_entry, fk_project, {_local('started_at')}, "
                       f"{_local('ended_at')}, duration_hours::float8, comment, bk_work_item")
    """The columns of a TimeEntryRow, in its order."""

    @staticmethod
    def _typed_entry(row) -> TimeEntryRow:
        time_id, project, start_time, end_time, hours, comment, work_item = row
        return TimeEntryRow(int(time_id), int(project), start_time, end_time, float(hours),
                            comment, None if work_item is None else int(work_item))

    def _time_entry_row(self, conn, key: int) -> TimeEntryRow:
        return self._typed_entry(conn.execute(
            f"select {self._TIME_ENTRY_ROW} from time_entries where key_time_entry = %s",
            (key,)).fetchone())

    @staticmethod
    def _lock_finished_entry(conn, time_id: int) -> int:
        """The finished entry `time_id`, locked against a stop or another edit
        at the same time; its key. LookupError when the user has no such
        entry (or it is deleted), EntryConflict when it is a running timer's."""
        found = conn.execute(
            "select key_time_entry, ended_at from time_entries "
            "where key_time_entry = %s and deleted_at is null for update",
            (int(time_id),)).fetchone()
        if found is None:
            raise LookupError(f"No time entry {time_id}")
        key, ended = found
        if ended is None:
            raise EntryConflict(ENTRY_TIMER_RUNS)
        return int(key)

    def finished_entries(self, project_id: int, first: date, last: date) -> list[TimeEntryRow]:
        """The project's finished entries dated from `first` to `last` (the
        days they belong to: their starts' days), newest first: the new front
        end's Manage entries (spec next-ui-build-2, ticket 08; decision 34),
        typed (C5), so NiceGUI keeps get_completed_entries as it is. Any of
        the user's projects, enabled or not; LookupError when the user has no
        such project."""
        with self._tx() as conn:
            if not self._one(conn, "select exists (select from projects where key_project = %s)",
                             (int(project_id),)):
                raise LookupError(f"No project {project_id}")
            rows = conn.execute(
                f"""
                select {self._TIME_ENTRY_ROW} from time_entries
                where fk_project = %s and ended_at is not null and deleted_at is null
                  and fk_date between %s and %s
                order by started_at desc, key_time_entry desc
                """,
                (int(project_id), _date_key(first), _date_key(last))).fetchall()
            return [self._typed_entry(row) for row in rows]

    def edit_finished_entry(self, time_id: int, start: datetime, end: datetime,
                            comment: str | None = None) -> TimeEntryRow:
        """The finished entry `time_id` from `start` to `end` with `comment`
        (empty or None: none), and the entry as saved: Manage entries' Edit
        (spec next-ui-build-2, ticket 08; decision 34), typed and refusing
        what NiceGUI's update_time_entry lets through (C5), which stays as it
        is. `start` and `end` are naive times on the user's clock (C4), read
        in their zone. Its project and work item stay; it is re-priced as
        _edit_time_entry re-prices: from the new times at its own wage and
        bonus, or at the new day's when the start moves to another day, which
        the entry then belongs to. The end is read after the start as
        add_time_entry reads it (decision 45). InvalidEntry for an end before
        the start (from _edit_time_entry); EntryConflict for a running timer's
        entry; LookupError when the user has no such entry. The user's
        bonuses and the customer's rates are held before the entry is locked
        (_hold_entry_rates: the user's row, then the customer's, then the
        entry's)."""
        if start.tzinfo is not None or end.tzinfo is not None:
            raise ValueError("start and end are naive times on the user's clock")
        start, end = start.replace(microsecond=0), end.replace(microsecond=0)
        with self._tx() as conn:
            # Before the entry's lock, which a bonus or rate write may wait for.
            self._hold_entry_rates(conn, time_id)
            key = self._lock_finished_entry(conn, time_id)
            self._edit_time_entry(conn, key, start_time=f"{start:%Y-%m-%d %H:%M:%S}",
                                  end_time=f"{end:%Y-%m-%d %H:%M:%S}", comment=comment or "")
            self.log_engine.info(f"Edited time entry {key}")
            return self._time_entry_row(conn, key)

    def delete_finished_entry(self, time_id: int) -> TimeEntryRow:
        """Delete the finished entry `time_id`, and answer it as it was:
        Manage entries' Delete (spec next-ui-build-2, ticket 08), typed and
        refusing a running timer's entry (C5), so NiceGUI keeps
        delete_time_entry as it is. EntryConflict for a running timer's entry
        (the stop dialog discards those); LookupError when the user has no
        such entry, or it is deleted already."""
        with self._tx() as conn:
            key = self._lock_finished_entry(conn, time_id)
            row = self._time_entry_row(conn, key)
            conn.execute("update time_entries set deleted_at = now() where key_time_entry = %s",
                         (key,))
            self.log_engine.info(f"Deleted time entry {key}")
            return row

    def delete_time_row(self, customer_id: int, project_id: int) -> int | None:
        """Discard the project's running timer; returns its entry's key, or
        None when no timer ran on the project."""
        with self._tx() as conn:
            return self._one(
                conn,
                """
                update time_entries set deleted_at = now()
                where key_time_entry = (
                    select key_time_entry from time_entries
                    where fk_project = %s and ended_at is null and deleted_at is null
                    order by key_time_entry desc limit 1
                )
                returning key_time_entry
                """,
                (project_id,),
            )

    def update_time_entry(
        self, time_id: int, start_time: str = None, end_time: str = None,
        comment: str = None, git_id: int = None,
    ) -> None:
        """Edit only the given fields; the cost follows the new times.
        InvalidEntry(END_BEFORE_START) for an end before the start, and
        nothing is written (decision 46)."""
        with self._tx() as conn:
            self._edit_time_entry(conn, int(time_id), start_time, end_time, comment, git_id)

    def _edit_time_entry(self, conn, key: int, start_time=None, end_time=None,
                         comment=None, git_id=None, project: int = None) -> None:
        """The edit half of the write path ("Manage entries" and the query
        editor's row edit). Snapshots stay unless the entry moves to another
        day; a completed entry is re-priced from its (new) times. A new end is
        read after the entry's (new) start (clock.end_instant: in the
        autumn's repeated hour, the second pass when the first is before the
        start, decision 45); InvalidEntry(END_BEFORE_START) when the entry
        would end before it starts, before anything is written. The user's
        bonuses and the customer's rates are held before the entry is read
        (_hold_entry_rates), so a bonus or rate write at the same time cannot
        leave it priced at a bonus or rate it replaced; a caller that locks
        the entry first holds them before that lock (edit_finished_entry)."""
        self._hold_entry_rates(conn, key)
        row = conn.execute(
            "select fk_project, started_at, ended_at, fk_date, wage_snapshot, bonus_pct_snapshot "
            "from time_entries where key_time_entry = %s and deleted_at is null", (key,)).fetchone()
        if row is None:
            return
        key_project, started, ended, fk_date, wage, bonus = row
        tz = self._timezone(conn)
        changes = {}
        if comment is not None:
            changes["comment"] = comment or None
        if git_id is not None:
            changes["bk_work_item"] = _work_item(git_id)
        if project is not None and project != key_project:
            changes["fk_project"] = key_project = project
        if start_time is not None:
            start = _parse_local(start_time)
            started = start.replace(tzinfo=tz)
            changes.update(started_at=started, fk_date=_date_key(start))
            if _date_key(start) != fk_date:  # another day: that day's wage and bonus
                wage, bonus = self._snapshots(conn, key_project, start.date())
                changes.update(wage_snapshot=wage, bonus_pct_snapshot=bonus)
        if end_time is not None:
            ended = clock.end_instant(_parse_local(end_time), tz, started)
            changes["ended_at"] = ended
        if not changes:
            return
        if ended is not None:  # re-priced in the same statement: no half-edited row
            if ended < started:
                raise InvalidEntry(END_BEFORE_START)
            hours, cost, user_bonus = _money(started, ended, wage or 0, bonus or 0)
            changes.update(duration_hours=hours, cost=cost, user_bonus=user_bonus)
        assignments = ", ".join(f"{c} = %({c})s" for c in changes)
        conn.execute(f"update time_entries set {assignments} where key_time_entry = %(key)s",
                     {**changes, "key": key})

    def delete_time_entry(self, time_id: int) -> None:
        with self._tx() as conn:
            conn.execute("update time_entries set deleted_at = now() "
                         "where key_time_entry = %s", (int(time_id),))

    # ── customers ───────────────────────────────────────────────────────────

    @staticmethod
    def _tracker_key(conn, tracker_name: str):
        key = PgDatabase._one(conn, "select key_tracker from trackers where tracker_name = %s",
                              (tracker_name,))
        if key is None:
            raise ValueError(f"No tracker named '{tracker_name}'")
        return key

    def insert_customer(
        self, customer_name: str, start_date: str, wage: int, org_url: str = None,
        pat_token: str = None, valid_from: str = None, tracker_project: str = None,
        expected_work_pct: float = None, color: str = None, integration_type: str = None,
        tracker_name: str = None, currency: str = None,
    ):
        """A new customer (in `currency`, SEK when blank) — or, for an existing
        name, a wage change from `start_date`: the current period closes the
        day before. Settings passed blank keep their values; a wage change
        never changes the currency."""
        start = date.fromisoformat(str(start_date)[:10])
        wage = int(round(float(wage)))
        currency = _currency(currency) or "SEK"
        with self._tx() as conn:
            tracker = self._tracker_key(conn, tracker_name) if tracker_name else None
            key = self._one(conn, "select key_customer from customers where customer_name = %s",
                            (customer_name,))
            if key is None:
                key = self._one(
                    conn,
                    "insert into customers (customer_name, color, fk_tracker, tracker_project, "
                    "expected_work_pct, currency) values (%s, %s, %s, %s, %s, %s) "
                    "returning key_customer",
                    (customer_name, color or None, tracker, tracker_project or None,
                     expected_work_pct, currency),
                )
                self.log_engine.info(f"Inserted new customer '{customer_name}'")
            else:
                changes = {"is_enabled": True}
                if tracker is not None:
                    changes["fk_tracker"] = tracker
                if tracker_project:
                    changes["tracker_project"] = tracker_project
                if expected_work_pct is not None:
                    changes["expected_work_pct"] = expected_work_pct
                if color:
                    changes["color"] = color
                assignments = ", ".join(f"{c} = %({c})s" for c in changes)
                conn.execute(f"update customers set {assignments} where key_customer = %(key)s",
                             {**changes, "key": key})
                current = self._one(conn, "select valid_from from customer_wages "
                                          "where fk_customer = %s and valid_to is null", (key,))
                if current is not None and start <= current:
                    raise ValueError(
                        f"A wage change for '{customer_name}' must start after "
                        f"{current:%Y-%m-%d}, when the current wage began")
                plan = self._rate_plan(conn, customer_name, wage, start)
                self._apply_rate_plan(conn, plan)
                self.log_engine.info(f"New wage {wage} for '{customer_name}' from {start}"
                                     f"{_repriced(plan)}")
                return
            conn.execute("insert into customer_wages (fk_customer, wage, valid_from) "
                         "values (%s, %s, %s)", (key, wage, start))

    def update_customer(
        self, customer_name: str, new_customer_name: str, org_url: str = None,
        pat_token: str = None, tracker_project: str = None, expected_work_pct: float = None,
        color: str = None, integration_type: str = None, tracker_name: str = None,
        currency: str = None, wage=None, rate_from=None, extra_tracker_projects=None,
    ):
        """Rename and edit settings. None leaves a setting unchanged; "" clears
        it. The tracker type comes from the linked tracker. The currency can
        change only while the customer has no time entries (v6_plan §4).
        `wage` from `rate_from` is set as set_customer_rate does — a no-op when
        that is already the rate from then until the next change.
        `extra_tracker_projects`: the tracker projects linked beyond the main
        one (a list; [] unlinks them all)."""
        currency = _currency(currency)
        with self._tx() as conn:
            if wage not in (None, "") and rate_from:
                plan = self._rate_plan(conn, customer_name, wage, rate_from)
                self._apply_rate_plan(conn, plan)
                if plan["after"] != plan["before"] or plan["entries"]:
                    self.log_engine.info(
                        f"Rate {plan['wage']} {plan['currency']} for '{customer_name}' "
                        f"from {plan['valid_from']}{_repriced(plan)}")
            changes = {"customer_name": new_customer_name}
            if currency is not None:
                current = conn.execute(
                    "select c.currency, exists (select from time_entries te join projects p "
                    "on p.key_project = te.fk_project where p.fk_customer = c.key_customer) "
                    "from customers c where c.customer_name = %s", (customer_name,)).fetchone()
                if current and current[0] != currency:
                    if current[1]:
                        raise ValueError(
                            f"The currency of '{customer_name}' is fixed once it has time "
                            f"entries (it is {current[0]})")
                    changes["currency"] = currency
            if tracker_name is not None:
                changes["fk_tracker"] = self._tracker_key(conn, tracker_name) if tracker_name else None
            if tracker_project is not None:
                changes["tracker_project"] = tracker_project or None
            if extra_tracker_projects is not None:
                main = tracker_project or self._one(
                    conn, "select tracker_project from customers where customer_name = %s",
                    (customer_name,))
                extras = [str(p).strip() for p in extra_tracker_projects
                          if p and str(p).strip()]
                changes["extra_tracker_projects"] = list(dict.fromkeys(
                    p for p in extras if p != main))
            if expected_work_pct is not None:
                changes["expected_work_pct"] = expected_work_pct
            if color is not None:
                changes["color"] = color or None
            assignments = ", ".join(f"{c} = %({c})s" for c in changes)
            conn.execute(f"update customers set {assignments} where customer_name = %(name)s",
                         {**changes, "name": customer_name})

    # ── hourly rates ────────────────────────────────────────────────────────

    def preview_customer_rate(self, customer_name: str, wage, valid_from) -> dict:
        """What set_customer_rate would change, without changing it: the rate
        periods before and after, and the time entries it re-prices."""
        with self._tx() as conn:
            return _public(self._rate_plan(conn, customer_name, wage, valid_from))

    def set_customer_rate(self, customer_name: str, wage, valid_from) -> dict:
        """`wage` becomes the customer's hourly rate from `valid_from` until the
        next change after it — back-dated or not. Entries dated in that span
        are re-priced at it: the one exception to entries keeping the rate
        they were logged at (v6_plan §3) is changing the rate for their dates."""
        with self._tx() as conn:
            plan = self._rate_plan(conn, customer_name, wage, valid_from)
            self._apply_rate_plan(conn, plan)
        self.log_engine.info(f"Rate {plan['wage']} {plan['currency']} for '{customer_name}' "
                             f"from {plan['valid_from']}{_repriced(plan)}")
        return _public(plan)

    def _rate_plan(self, conn, customer_name: str, wage, valid_from) -> dict:
        wage, start = _rate_values(wage, valid_from)
        key = self._one(conn, "select key_customer from customers where customer_name = %s",
                        (customer_name,))
        if key is None:
            raise ValueError(f"No customer named '{customer_name}'")
        return self._rate_plan_for(conn, key, wage, start)

    @staticmethod
    def _rate_plan_for(conn, key: int, wage: int, start: date) -> dict:
        """What `wage` from `start` changes for the customer `key`: its rate
        periods before and after, and each time entry it re-prices (the
        `changes` the write makes, with their `days`). A re-priced entry's
        user_bonus is computed from its bonus snapshot, so the user's bonuses
        are held before the entries are read (_hold_bonuses). Then the
        customer's row is locked for update (a preview takes it too, for its
        short transaction): a write that ends one of the customer's entries,
        computes its cost or takes its wage snapshot holds that row for share
        (_hold_rates), so the two take turns. When that write comes first,
        the plan waits for it and reads what it wrote, so a stopped entry is
        re-priced, not cleared as a running timer's, and a started or
        imported one is re-priced too; when the plan comes first, the write
        waits and reads the new wage snapshot. The entries are locked only by
        the update that re-prices them (_apply_rate_plan), after both rows.
        change_customer and remove_rate_change lock the customer's row
        before this, so theirs is the customer's, the user's, then the
        entries'; that adds no deadlock, as only a bonus write holds the
        user's row against them, and a bonus write locks no customer."""
        PgDatabase._hold_bonuses(conn)
        customer_name, currency = conn.execute(
            "select customer_name, currency from customers where key_customer = %s for update",
            (key,)).fetchone()
        before = [tuple(p) for p in conn.execute(
            "select valid_from, valid_to, wage from customer_wages where fk_customer = %s "
            "order by valid_from", (key,))]
        after = _with_rate(before, start, wage)
        changes, days = [], []
        cost_before = cost_after = Decimal(0)
        # Per period after the change: (entries re-priced, their cost before, after).
        effects = [[0, Decimal(0), Decimal(0)] for _ in after]
        for entry, date_key, started, ended, old_wage, bonus, cost in conn.execute(
                "select te.key_time_entry, te.fk_date, te.started_at, te.ended_at, "
                "te.wage_snapshot, te.bonus_pct_snapshot, te.cost "
                "from time_entries te join projects p on p.key_project = te.fk_project "
                "where p.fk_customer = %s and te.deleted_at is null", (key,)):
            day = _day(date_key)
            new_wage = _rate_on(after, day)
            if new_wage == _rate_on(before, day) or new_wage == old_wage:
                continue  # the rate for its day is unchanged, or already its own
            effect = effects[_period_of(after, day)]
            effect[0] += 1
            new_cost = new_bonus = None
            if ended is not None:  # a running timer is priced when it stops
                _, new_cost, new_bonus = _money(started, ended, new_wage, bonus or 0)
                cost_before += cost or 0
                cost_after += new_cost
                effect[1] += cost or 0
                effect[2] += new_cost
            changes.append((new_wage, new_cost, new_bonus, entry))
            days.append(day)
        return {
            "key": key, "customer_name": customer_name, "currency": currency,
            "wage": wage, "valid_from": start, "before": before, "after": after,
            "changes": changes, "days": days, "entries": len(changes),
            "effects": [tuple(e) for e in effects],
            "first_day": min(days, default=None), "last_day": max(days, default=None),
            "cost_before": cost_before, "cost_after": cost_after,
        }

    @staticmethod
    def _apply_rate_plan(conn, plan: dict) -> None:
        # Periods that stay keep their rows; valid_from is unique per customer.
        for valid_from, _, _ in (p for p in plan["before"] if p not in plan["after"]):
            conn.execute("delete from customer_wages where fk_customer = %s and valid_from = %s",
                         (plan["key"], valid_from))
        new = [(plan["key"], *p) for p in plan["after"] if p not in plan["before"]]
        with conn.cursor() as cur:
            if new:
                cur.executemany(
                    "insert into customer_wages (fk_customer, valid_from, valid_to, wage) "
                    "values (%s, %s, %s, %s)", new)
            if plan["changes"]:
                cur.executemany(
                    "update time_entries set wage_snapshot = %s, cost = %s, user_bonus = %s "
                    "where key_time_entry = %s", plan["changes"])

    def disable_customer(self, customer_name: str):
        self.execute_query("update customers set is_enabled = false where customer_name = %s",
                           (customer_name,))

    def enable_customer(self, customer_name: str):
        self.execute_query("update customers set is_enabled = true where customer_name = %s",
                           (customer_name,))

    # ── projects ────────────────────────────────────────────────────────────

    def insert_project(self, customer_name: str, project_name: str, git_id: int = None) -> bool:
        """A new project of an enabled customer, or its disabled project of
        that name enabled again (its default work item kept). True when it
        enabled one again, False when it added one. ValueError when the
        customer already has an enabled project of that name (spec
        next-ui-build-2 decision 36; it used to log a warning, and the form
        said "added!"), or when no enabled customer has the name."""
        with self._tx() as conn:
            customer = self._one(conn, "select key_customer from customers "
                                       "where customer_name = %s and is_enabled", (customer_name,))
            if customer is None:
                raise ValueError(f"No active customer named '{customer_name}'")
            existing = conn.execute(
                "select key_project, is_enabled from projects "
                "where fk_customer = %s and project_name = %s", (customer, project_name)).fetchone()
            if existing is None:
                conn.execute("insert into projects (fk_customer, project_name, bk_work_item) "
                             "values (%s, %s, %s)", (customer, project_name, _work_item(git_id)))
                return False
            if existing[1]:
                raise ValueError(f"{project_name} already exists")
            conn.execute("update projects set is_enabled = true where key_project = %s",
                         (existing[0],))
            return True

    def update_project(self, customer_name: str, project_name: str, new_project_name: str,
                       new_git_id: int = None):
        """None leaves the default work item unchanged; 0 clears it."""
        changes = {"project_name": new_project_name}
        if new_git_id is not None:
            changes["bk_work_item"] = _work_item(new_git_id)
        assignments = ", ".join(f"{c} = %({c})s" for c in changes)
        self.execute_query(
            f"""
            update projects set {assignments}
            where project_name = %(project)s and fk_customer = (
                select key_customer from customers
                where customer_name = %(customer)s and is_enabled
            )
            """,
            {**changes, "project": project_name, "customer": customer_name},
        )

    def _set_project_enabled(self, customer_name: str, project_name: str, enabled: bool):
        self.execute_query(
            """
            update projects set is_enabled = %(enabled)s
            where project_name = %(project)s and fk_customer = (
                select key_customer from customers
                where customer_name = %(customer)s and is_enabled
            )
            """,
            {"enabled": enabled, "project": project_name, "customer": customer_name},
        )

    def disable_project(self, customer_name: str, project_name: str):
        self._set_project_enabled(customer_name, project_name, False)

    def enable_project(self, customer_name: str, project_name: str):
        self._set_project_enabled(customer_name, project_name, True)

    # The new front end's project form (spec next-ui-build-2, ticket 02): by
    # key and typed (C5), so NiceGUI keeps calling insert_project and
    # update_project as they are.

    _PROJECT_INFO = "key_project, fk_customer, project_name, is_enabled, bk_work_item"

    @staticmethod
    def _project_info(row) -> ProjectInfo:
        key, customer, name, enabled, work_item = row
        return ProjectInfo(int(key), int(customer), name, bool(enabled),
                           None if work_item is None else int(work_item))

    def get_customer_projects(self, customer_id: int) -> list[ProjectInfo]:
        """Every project of the customer, enabled or not, in the Time
        Tracker's order: the names the project form checks as you type, and
        each one's default work item. LookupError when the user has no such
        customer."""
        with self._tx() as conn:
            if self._one(conn, "select key_customer from customers where key_customer = %s",
                         (int(customer_id),)) is None:
                raise LookupError(f"No customer {customer_id}")
            rows = conn.execute(
                f"select {self._PROJECT_INFO} from projects where fk_customer = %s "
                'order by sort_order, project_name collate "C"', (int(customer_id),)).fetchall()
        return [self._project_info(row) for row in rows]

    def add_project(self, customer_id: int, project_name: str,
                    work_item_id: int | None = None) -> AddedProject:
        """A new project of the enabled customer, with its default work item,
        or the customer's disabled project of that name enabled again, its own
        default work item kept (as insert_project). ProjectConflict "<name>
        already exists" for an enabled project of that name, and when the
        customer is disabled; LookupError when the user has no such customer.
        The customer's row is locked first, so two adds of one name at once
        cannot both add it."""
        with self._tx() as conn:
            found = conn.execute("select customer_name, is_enabled from customers "
                                 "where key_customer = %s for update",
                                 (int(customer_id),)).fetchone()
            if found is None:
                raise LookupError(f"No customer {customer_id}")
            customer_name, enabled = found
            if not enabled:
                raise ProjectConflict(f"{customer_name} is disabled")
            existing = conn.execute(
                "select key_project, is_enabled from projects "
                "where fk_customer = %s and project_name = %s",
                (int(customer_id), project_name)).fetchone()
            if existing is None:
                key = self._one(conn, "insert into projects (fk_customer, project_name, "
                                      "bk_work_item) values (%s, %s, %s) returning key_project",
                                (int(customer_id), project_name, _work_item(work_item_id)))
                self.log_engine.info(f"Added project {project_name} to {customer_name}")
                return AddedProject(int(key), enabled_again=False)
            key, project_enabled = existing
            if project_enabled:
                raise ProjectConflict(f"{project_name} already exists")
            conn.execute("update projects set is_enabled = true where key_project = %s", (key,))
            self.log_engine.info(f"Enabled project {project_name} of {customer_name} again")
            return AddedProject(int(key), enabled_again=True)

    def change_project(self, project_id: int, project_name: str,
                       work_item_id: int | None) -> ProjectInfo:
        """The project renamed and its default work item set, None clearing
        it (update_project leaves it as it is on None), and the project as it
        is then. ProjectConflict when another project of its customer, enabled
        or not, has the name; LookupError when the user has no such project.
        Its customer's row is locked first, as add_project's."""
        with self._tx() as conn:
            customer = self._one(conn, "select fk_customer from projects where key_project = %s",
                                 (int(project_id),))
            if customer is None:
                raise LookupError(f"No project {project_id}")
            customer_name = self._one(conn, "select customer_name from customers "
                                            "where key_customer = %s for update", (customer,))
            taken = conn.execute(
                "select is_enabled from projects "
                "where fk_customer = %s and project_name = %s and key_project <> %s",
                (customer, project_name, int(project_id))).fetchone()
            if taken is not None:
                raise ProjectConflict(f"{project_name} already exists" if taken[0] else
                                      f"A disabled project of {customer_name} is named "
                                      f"{project_name}")
            row = conn.execute(
                f"update projects set project_name = %s, bk_work_item = %s "
                f"where key_project = %s returning {self._PROJECT_INFO}",
                (project_name, _work_item(work_item_id), int(project_id))).fetchone()
            return self._project_info(row)

    # The new front end's Disable (spec next-ui-build-2, ticket 03; decision
    # 33): by key, and refused while a timer runs, the check and the disable
    # in one transaction (C5), so NiceGUI keeps disable_project and
    # disable_customer as they are. A start at the same time cannot slip in
    # between: start_timer locks the customer's row and the project's, as
    # these lock what they disable.

    _RUNNING = "te.ended_at is null and te.deleted_at is null"

    def disable_idle_project(self, project_id: int) -> ProjectInfo:
        """The project disabled (off the Time Tracker; Add project, NiceGUI's
        Data Input page and enable_project_again enable it again), and as it
        is then. DisableConflict "A timer runs on <name>. Stop it first."
        while one runs on it; LookupError when the user has no such project.
        A disabled project stays disabled."""
        with self._tx() as conn:
            row = conn.execute(f"select {self._PROJECT_INFO} from projects "
                               f"where key_project = %s for update",
                               (int(project_id),)).fetchone()
            if row is None:
                raise LookupError(f"No project {project_id}")
            project = self._project_info(row)
            if self._one(conn, f"select exists (select from time_entries te "
                               f"where te.fk_project = %s and {self._RUNNING})",
                         (project.project_id,)):
                raise DisableConflict(_timer_runs_text(project.project_name))
            row = conn.execute(f"update projects set is_enabled = false where key_project = %s "
                               f"returning {self._PROJECT_INFO}",
                               (project.project_id,)).fetchone()
            self.log_engine.info(f"Disabled project {project.project_name}")
            return self._project_info(row)

    def disable_idle_customer(self, customer_id: int) -> CustomerInfo:
        """The customer disabled (it and its projects are off the Time
        Tracker; Add customer, NiceGUI's Data Input page and
        enable_customer_again enable it again), and as it is then.
        DisableConflict "A timer runs on <project>. Stop it first." while one
        runs on any of its projects, enabled or not (the first by name);
        LookupError when the user has no such customer."""
        with self._tx() as conn:
            found = conn.execute("select customer_name, color from customers "
                                 "where key_customer = %s for update",
                                 (int(customer_id),)).fetchone()
            if found is None:
                raise LookupError(f"No customer {customer_id}")
            customer_name, color = found
            running = self._one(
                conn,
                f"""
                select p.project_name
                from time_entries te join projects p on p.key_project = te.fk_project
                where p.fk_customer = %s and {self._RUNNING}
                order by p.project_name collate "C"
                limit 1
                """,
                (int(customer_id),))
            if running is not None:
                raise DisableConflict(_timer_runs_text(running))
            conn.execute("update customers set is_enabled = false where key_customer = %s",
                         (int(customer_id),))
            self.log_engine.info(f"Disabled customer {customer_name}")
            return CustomerInfo(int(customer_id), customer_name, enabled=False,
                                color=color or None)

    # The new front end's Enable again (spec next-ui-build-3, ticket 04;
    # decision 43): Add project's list of disabled projects and the customer
    # ⋮'s "Enable a project", by key and typed (C4), so NiceGUI keeps its
    # enable_project as it is. Customers come back through
    # enable_customer_again.

    def enable_project_again(self, project_id: int) -> ProjectInfo:
        """The disabled project back on the Time Tracker, its default work
        item and time as they were, and as it is then; an enabled one stays
        as it is. ProjectConflict "<customer> is disabled" when its customer
        is (as add_project refuses it, and NiceGUI's enable_project changes
        nothing then); LookupError when the user has no such project. The
        customer's row is locked first, as add_project's, so a disable of the
        customer at the same time comes before or after it."""
        with self._tx() as conn:
            customer = self._one(conn, "select fk_customer from projects where key_project = %s",
                                 (int(project_id),))
            if customer is None:
                raise LookupError(f"No project {project_id}")
            customer_name, customer_enabled = conn.execute(
                "select customer_name, is_enabled from customers "
                "where key_customer = %s for update", (customer,)).fetchone()
            if not customer_enabled:
                raise ProjectConflict(f"{customer_name} is disabled")
            row = conn.execute(f"select {self._PROJECT_INFO} from projects "
                               f"where key_project = %s for update",
                               (int(project_id),)).fetchone()
            project = self._project_info(row)
            if project.enabled:
                return project
            row = conn.execute(f"update projects set is_enabled = true where key_project = %s "
                               f"returning {self._PROJECT_INFO}",
                               (project.project_id,)).fetchone()
        self.log_engine.info(f"Enabled project {project.project_name} of {customer_name} again")
        return self._project_info(row)

    def get_disabled_projects(self) -> list[ProjectInfo]:
        """The disabled projects of the enabled customers, in the Time
        Tracker's order (the customers', then each one's projects'): the
        customer ⋮'s "Enable a project"."""
        with self._tx() as conn:
            rows = conn.execute(
                "select p.key_project, p.fk_customer, p.project_name, p.is_enabled, "
                "p.bk_work_item "
                "from projects p join customers c on c.key_customer = p.fk_customer "
                "where c.is_enabled and not p.is_enabled "
                f'order by {_CUSTOMER_ORDER}, p.sort_order, p.project_name collate "C"'
            ).fetchall()
        return [self._project_info(row) for row in rows]

    # The new front end's customer form (spec next-ui-build-2, ticket 04;
    # decisions 31 and 32): by key and typed (C5), so NiceGUI keeps
    # insert_customer, update_customer and enable_customer as they are. The
    # currency never changes here: a new customer is in SEK, as
    # insert_customer makes one.

    def get_customer_list(self) -> list[CustomerInfo]:
        """Every customer, enabled or not, in the Time Tracker's order, with
        its colour: the names the customer form checks as you type, and Add
        customer's disabled rows with their dots."""
        with self._tx() as conn:
            rows = conn.execute(
                "select c.key_customer, c.customer_name, c.is_enabled, c.color "
                f"from customers c order by {_CUSTOMER_ORDER}").fetchall()
        return [CustomerInfo(int(key), name, bool(enabled), color or None)
                for key, name, enabled, color in rows]

    @staticmethod
    def _customer_details(conn, customer_id: int) -> CustomerDetails | None:
        """The customer with its tracker and rate periods, or None."""
        row = conn.execute(
            "select c.key_customer, c.customer_name, c.is_enabled, c.color, "
            "c.expected_work_pct, c.currency, t.tracker_name, c.tracker_project, "
            "c.extra_tracker_projects "
            "from customers c left join trackers t on t.key_tracker = c.fk_tracker "
            "where c.key_customer = %s", (int(customer_id),)).fetchone()
        if row is None:
            return None
        key, name, enabled, color, expected, currency, tracker, project, extras = row
        rates = conn.execute("select valid_from, valid_to, wage from customer_wages "
                             "where fk_customer = %s order by valid_from", (key,)).fetchall()
        return CustomerDetails(
            customer_id=int(key), customer_name=name, enabled=bool(enabled),
            color=color or None,
            expected_work_pct=None if expected is None else float(expected),
            currency=currency, tracker_name=tracker, tracker_project=project or None,
            extra_tracker_projects=tuple(extras or ()),
            rates=tuple(RatePeriod(f, t, int(w)) for f, t, w in rates))

    def get_customer_details(self, customer_id: int) -> CustomerDetails:
        """The customer form's customer: its settings, tracker and rate
        periods. LookupError when the user has no such customer."""
        with self._tx() as conn:
            details = self._customer_details(conn, customer_id)
        if details is None:
            raise LookupError(f"No customer {customer_id}")
        return details

    def _tracker_of(self, conn, tracker_name: str | None):
        """The key of the user's tracker `tracker_name` (None for none), or
        InvalidCustomer when they have no tracker of that name."""
        if tracker_name is None:
            return None
        key = self._one(conn, "select key_tracker from trackers where tracker_name = %s",
                        (tracker_name,))
        if key is None:
            raise InvalidCustomer(f"No tracker named {tracker_name}")
        return key

    def add_customer(self, customer_name: str, wage: int, valid_from,
                     color: str | None = None, expected_work_pct: float | None = None,
                     tracker_name: str | None = None,
                     tracker_project: str | None = None,
                     extra_tracker_projects: list[str] | None = None) -> CustomerDetails:
        """A new customer in SEK with its first hourly rate `wage` from
        `valid_from`, its colour, expected work % and tracker (its tracker
        project and more tracker projects only with a tracker, the more ones
        each once and without the main one), and the customer as it is then.

        Any name a customer of the user's has is refused with
        CustomerConflict (decision 32): an enabled one's says "X already
        exists. To change its rate, use Update customer in its menu." (where
        insert_customer would have changed its rate), a disabled one's that it
        is disabled (enable_customer_again brings it back). InvalidCustomer
        for a tracker the user does not have or a negative rate."""
        wage = int(wage)
        if wage < 0:
            raise InvalidCustomer("An hourly rate can't be negative")
        start = date.fromisoformat(str(valid_from)[:10])
        try:
            with self._tx() as conn:
                taken = conn.execute("select is_enabled from customers where customer_name = %s",
                                     (customer_name,)).fetchone()
                if taken is not None:
                    raise CustomerConflict(_customer_exists_text(customer_name, bool(taken[0])))
                tracker, main, extras = _tracker_settings(
                    self._tracker_of(conn, tracker_name), tracker_project, extra_tracker_projects)
                key = self._one(
                    conn,
                    "insert into customers (customer_name, currency, color, fk_tracker, "
                    "tracker_project, extra_tracker_projects, expected_work_pct) "
                    "values (%s, 'SEK', %s, %s, %s, %s, %s) returning key_customer",
                    (customer_name, color or None, tracker, main, extras, expected_work_pct))
                conn.execute("insert into customer_wages (fk_customer, wage, valid_from) "
                             "values (%s, %s, %s)", (key, wage, start))
                details = self._customer_details(conn, key)
        except pg_errors.UniqueViolation:
            # Another request added the name a moment before: refused as if it had come first.
            raise CustomerConflict(_customer_exists_text(customer_name, True)) from None
        self.log_engine.info(f"Added customer {customer_name}")
        return details

    def change_customer(self, customer_id: int, customer_name: str,
                        color: str | None | _KeepColor,
                        expected_work_pct: float | None, tracker_name: str | None,
                        tracker_project: str | None,
                        extra_tracker_projects: list[str],
                        wage: int | None = None, rate_from=None) -> ChangedCustomer:
        """The customer renamed and its colour, expected work %, tracker,
        tracker project and more tracker projects set, None clearing each (as
        update_customer's "" does; its None leaves a setting as it is), and
        KEEP_COLOR leaving the colour as stored. The currency stays as it is.
        As add_customer keeps them, the tracker project and more tracker
        projects are kept only with a tracker, the more ones each once and
        without the main one.

        With `wage` and `rate_from`, that rate applies from that day until the
        next change after it, in the same transaction, as set_customer_rate
        sets it (the entries dated in that span re-priced; nothing when it is
        already the rate then); without them the rates stay as they are.

        `tracker_changed` says the change touched the user's tracker
        connection: a customer with a tracker, before or after, whose tracker,
        tracker project or more tracker projects changed, the stored ones
        normalised as the new ones are (_tracker_settings: spaces around a
        stored tracker project, or a more one stored twice, are no change), or
        which was renamed (the connections are per customer name);
        `entries_repriced` how many finished entries the rate re-priced.
        CustomerConflict when another customer, enabled or not, has the name,
        also one that took it after the check (a save racing this one);
        InvalidCustomer for a tracker the user does not have or a negative
        rate; LookupError when the user has no such customer. Its row is
        locked first, so a stop, an added, started or imported entry or an
        edit of one of its entries at the same time (_hold_rates) takes turns
        with the rate."""
        rate = None if wage is None else _rate_values(wage, rate_from, InvalidCustomer)
        with self._tx() as conn:
            old = conn.execute(
                "select customer_name, fk_tracker, tracker_project, extra_tracker_projects "
                "from customers where key_customer = %s for update",
                (int(customer_id),)).fetchone()
            if old is None:
                raise LookupError(f"No customer {customer_id}")
            taken = conn.execute(
                "select is_enabled from customers "
                "where customer_name = %s and key_customer <> %s",
                (customer_name, int(customer_id))).fetchone()
            if taken is not None:
                raise CustomerConflict(_customer_taken_text(customer_name, bool(taken[0])))
            tracker, main, extras = _tracker_settings(
                self._tracker_of(conn, tracker_name), tracker_project, extra_tracker_projects)
            changes = {"customer_name": customer_name, "expected_work_pct": expected_work_pct,
                       "fk_tracker": tracker, "tracker_project": main,
                       "extra_tracker_projects": extras}
            if color is not KEEP_COLOR:
                changes["color"] = color or None
            assignments = ", ".join(f"{column} = %({column})s" for column in changes)
            try:
                conn.execute(f"update customers set {assignments} where key_customer = %(key)s",
                             {**changes, "key": int(customer_id)})
            except pg_errors.UniqueViolation:
                # Another save took the name after the check above: refused as if it had come
                # first. The name is the only unique value this update can change.
                raise CustomerConflict(_customer_taken_text(customer_name, True)) from None
            plan = None
            if rate is not None:
                plan = self._rate_plan_for(conn, int(customer_id), *rate)
                self._apply_rate_plan(conn, plan)
            details = self._customer_details(conn, customer_id)
        old_name, old_tracker, old_main, old_extras = old
        on_a_tracker = old_tracker is not None or tracker is not None
        tracker_changed = on_a_tracker and (
            _tracker_settings(old_tracker, old_main, old_extras) != (tracker, main, extras)
            or old_name != customer_name)
        self.log_engine.info(f"Updated customer {customer_name}")
        repriced = 0
        if plan is not None and (plan["after"] != plan["before"] or plan["entries"]):
            repriced = _typed_plan(plan).entries
            self.log_engine.info(f"Rate {plan['wage']} {plan['currency']} for '{customer_name}' "
                                 f"from {plan['valid_from']}{_repriced(plan)}")
        return ChangedCustomer(details, tracker_changed, repriced)

    def preview_rate_change(self, customer_id: int, wage: int, valid_from) -> RatePlan:
        """What change_customer's rate would do, without doing it, as
        preview_customer_rate tells it (spec next-ui-build-2, ticket 05): the
        rate periods before and after `wage` from `valid_from`, and the
        finished entries it re-prices. InvalidCustomer for a negative rate;
        LookupError when the user has no such customer."""
        wage, start = _rate_values(wage, valid_from, InvalidCustomer)
        with self._tx() as conn:
            if self._one(conn, "select key_customer from customers where key_customer = %s",
                         (int(customer_id),)) is None:
                raise LookupError(f"No customer {customer_id}")
            return _typed_plan(self._rate_plan_for(conn, int(customer_id), wage, start))

    def remove_rate_change(self, customer_id: int, valid_from) -> RatePlan:
        """The rate change on `valid_from` removed: the earlier period's rate
        applies from that day until the next change, as set_customer_rate
        sets it (the entries dated in that span re-priced), and what that did.
        RateConflict when no period starts that day, or for the first period,
        which has no earlier rate; LookupError when the user has no such
        customer. Its row is locked first, so a stop, an added, started or
        imported entry or an edit of one of its entries at the same time
        (_hold_rates) takes turns with the removal."""
        start = date.fromisoformat(str(valid_from)[:10])
        with self._tx() as conn:
            name = self._one(conn, "select customer_name from customers "
                                   "where key_customer = %s for update", (int(customer_id),))
            if name is None:
                raise LookupError(f"No customer {customer_id}")
            starts = [tuple(p) for p in conn.execute(
                "select valid_from, wage from customer_wages where fk_customer = %s "
                "order by valid_from", (int(customer_id),))]
            index = next((i for i, (first, _) in enumerate(starts) if first == start), None)
            if index is None:
                raise RateConflict(f"No rate change starts on {_day_text(start)}.")
            if index == 0:
                raise RateConflict("The first rate can't be removed: no earlier rate "
                                   "takes its place.")
            plan = self._rate_plan_for(conn, int(customer_id), starts[index - 1][1], start)
            self._apply_rate_plan(conn, plan)
        self.log_engine.info(f"Removed the rate change on {start} for '{name}': rate "
                             f"{plan['wage']} {plan['currency']}{_repriced(plan)}")
        return _typed_plan(plan)

    def enable_customer_again(self, customer_id: int) -> CustomerInfo:
        """The disabled customer back on the Time Tracker, with its projects,
        settings and rates as they were (decision 32: no rate change), and as
        it is then; an enabled one stays as it is. LookupError when the user
        has no such customer."""
        with self._tx() as conn:
            row = conn.execute("update customers set is_enabled = true "
                               "where key_customer = %s returning customer_name, color",
                               (int(customer_id),)).fetchone()
        if row is None:
            raise LookupError(f"No customer {customer_id}")
        name, color = row
        self.log_engine.info(f"Enabled customer {name} again")
        return CustomerInfo(int(customer_id), name, enabled=True, color=color or None)

    # ── bonuses ─────────────────────────────────────────────────────────────

    def insert_bonus(self, start_date: str, bonus_percent: int) -> None:
        """A new bonus rate from `start_date`; the open period closes the day before."""
        start = date.fromisoformat(str(start_date)[:10])
        with self._tx() as conn:
            conn.execute("update bonuses set valid_to = %s "
                         "where valid_to is null and deleted_at is null",
                         (start - timedelta(days=1),))
            conn.execute("insert into bonuses (bonus_pct, valid_from) values (%s, %s)",
                         (round(min(bonus_percent / 100, 1), 3), start))

    # The new front end's Bonus drawer (spec next-ui-build-3, ticket 08;
    # decision 42, C4): NiceGUI keeps insert_bonus above, which re-prices
    # nothing. A change here works like a rate change (_rate_plan_for): each
    # entry whose day gets another bonus is re-priced from its own wage
    # snapshot.

    def get_bonus(self) -> BonusHistory:
        """The user's bonus: the period that covers today on their calendar
        (clock.today_local in users.timezone), the bonus a timer started now
        takes, and every period, newest first. At most one period is open (no
        valid_to), and none overlap (the table's exclusion constraint)."""
        with self._tx() as conn:
            periods = self._bonus_periods(conn)
            today = clock.today_local(self._timezone(conn))
        current = _bonus_period_on(periods, today)
        return BonusHistory(current=_typed_bonus_period(current) if current else None,
                            periods=_typed_bonus_periods(periods))

    def preview_bonus_change(self, percent, valid_from) -> BonusPlan:
        """What change_bonus would do, without doing it: the bonus periods
        before and after `percent` from `valid_from`, and the finished entries
        it re-prices with their bonus before and after, per currency.
        BonusConflict and InvalidBonus as change_bonus."""
        bonus, start = _bonus_values(percent, valid_from)
        with self._tx() as conn:
            return _typed_bonus_plan(self._bonus_change_plan(conn, bonus, start))

    def change_bonus(self, percent, valid_from) -> BonusPlan:
        """`percent` becomes the user's bonus from `valid_from` on, back-dated
        or not, and what that did: the latest period ends the day before, and
        each entry dated from then whose bonus that changes gets the new
        bonus_pct_snapshot and a user_bonus from its own wage snapshot; a
        running timer gets the snapshot, and its user_bonus when it stops.
        BonusConflict for a date on or before the latest period's start
        ("Pick a date after 5 Nov 2026, when 10 % started.", or "starts."
        when that period starts after today on the user's calendar) and for
        the percent the open period already has; InvalidBonus for a percent
        outside 0 to 100. With no bonus yet any date starts the first period.
        A start, a stop or another write of an entry's bonus at the same time
        takes turns with it (_lock_bonuses, _hold_bonuses): it either comes
        first and is re-priced here, or waits and takes the new bonus."""
        bonus, start = _bonus_values(percent, valid_from)
        with self._tx() as conn:
            self._lock_bonuses(conn)
            plan = self._bonus_change_plan(conn, bonus, start)
            self._apply_bonus_plan(conn, plan)
        typed = _typed_bonus_plan(plan)
        self.log_engine.info(f"Bonus {_percent_text(bonus)} % from {start}"
                             f"{_bonus_repriced(typed)}")
        return typed

    def remove_bonus_change(self, valid_from) -> BonusPlan:
        """The bonus change on `valid_from` removed, and what that did: the
        period before it takes its days (up to its end, or open when it was
        the open one), the entries dated where the bonus changes re-priced as
        change_bonus re-prices them. Only the removed change's days change:
        when the period before ends earlier than the day before the removed
        one starts (a gap, as imported 5.x data can have), the gap keeps no
        bonus, and the removed change's days get the earlier bonus as a
        period of their own. The removed period is kept as history (deleted_at).
        BonusConflict when no period starts that day, or for the first
        period, which has no earlier bonus. Takes turns with a start, a stop
        or another write of an entry's bonus at the same time, as
        change_bonus does."""
        start = date.fromisoformat(str(valid_from)[:10])
        with self._tx() as conn:
            self._lock_bonuses(conn)
            before = self._bonus_periods(conn)
            index = next((i for i, (first, _, _) in enumerate(before) if first == start), None)
            if index is None:
                raise BonusConflict(f"No bonus change starts on {_day_text(start)}.")
            if index == 0:
                raise BonusConflict("The first bonus can't be removed: no earlier bonus "
                                    "takes its place.")
            (first, earlier_end, bonus), (_, end, _) = before[index - 1], before[index]
            if earlier_end == start - timedelta(days=1):  # the period before runs on
                after = [*before[:index - 1], (first, end, bonus), *before[index + 1:]]
            else:  # a gap before the removed change: it stays without a bonus
                after = [*before[:index], (start, end, bonus), *before[index + 1:]]
            plan = self._bonus_plan_for(conn, before, after, bonus, start)
            self._apply_bonus_plan(conn, plan)
        typed = _typed_bonus_plan(plan)
        self.log_engine.info(f"Removed the bonus change on {start}: bonus "
                             f"{_percent_text(bonus)} %{_bonus_repriced(typed)}")
        return typed

    @staticmethod
    def _bonus_periods(conn) -> list[tuple]:
        """The user's bonus periods, (valid_from, valid_to or None, bonus_pct), oldest first."""
        return [tuple(p) for p in conn.execute(
            "select valid_from, valid_to, bonus_pct from bonuses where deleted_at is null "
            "order by valid_from")]

    @staticmethod
    def _lock_bonuses(conn) -> None:
        """A bonus write's turn, taken before it reads anything: the bonuses
        have no parent row, so the user's own row is held, for no key update.
        Two bonus writes take turns on it, and so do a bonus write and a
        write that takes a bonus snapshot or computes a user_bonus, which
        holds the row for share (_hold_bonuses): whichever comes second
        waits, then reads what the first wrote. Inserts that only reference
        the row (key share) are not held up."""
        conn.execute("select key_user from users where key_user = app_user() "
                     "for no key update")

    def _bonus_change_plan(self, conn, bonus: Decimal, start: date) -> dict:
        """What `bonus` from `start` changes: the latest period ends the day
        before (when it runs that far) and a new open one starts. A start on
        or before the latest period's is refused, naming that period as one
        that "started", or that "starts" when it begins after today on the
        user's calendar."""
        before = self._bonus_periods(conn)
        after = [(start, None, bonus)]
        if before:
            first, end, latest = before[-1]
            if start <= first:
                today = clock.today_local(self._timezone(conn))
                begins = "started" if first <= today else "starts"
                raise BonusConflict(f"Pick a date after {_day_text(first)}, when "
                                    f"{_percent_text(latest)} % {begins}.")
            if end is None and bonus == latest:
                raise BonusConflict(f"Your bonus is {_percent_text(latest)} % already.")
            if end is None or end >= start:
                end = start - timedelta(days=1)
            after = [*before[:-1], (first, end, latest), *after]
        return self._bonus_plan_for(conn, before, after, bonus, start)

    @staticmethod
    def _bonus_plan_for(conn, before: list[tuple], after: list[tuple], bonus: Decimal,
                        start: date) -> dict:
        """What the bonus periods `after` instead of `before` change: each of
        the user's entries whose day gets another bonus than it had, and than
        its own snapshot (`changes`, the write's), and of those the finished
        ones' (currency, day, user_bonus before, after) (`finished`)."""
        changed = set(before) ^ set(after)
        changes, finished = [], []
        if changed:  # no day before the first changed period gets another bonus
            since = _date_key(min(first for first, _, _ in changed))
            for entry, date_key, started, ended, wage, own, user_bonus, currency in conn.execute(
                    "select te.key_time_entry, te.fk_date, te.started_at, te.ended_at, "
                    "te.wage_snapshot, te.bonus_pct_snapshot, te.user_bonus, c.currency "
                    "from time_entries te join projects p on p.key_project = te.fk_project "
                    "join customers c on c.key_customer = p.fk_customer "
                    "where te.deleted_at is null and te.fk_date >= %s", (since,)):
                day = _day(date_key)
                new = _bonus_on(after, day)
                if new == _bonus_on(before, day) or new == own:
                    continue  # the bonus for its day is unchanged, or already its own
                new_bonus = None
                if ended is not None:  # a running timer gets its user_bonus when it stops
                    _, _, new_bonus = _money(started, ended, wage or 0, new)
                    finished.append((currency, day, user_bonus or Decimal(0), new_bonus))
                changes.append((new, new_bonus, entry))
        return {"bonus": bonus, "valid_from": start, "before": before, "after": after,
                "changes": changes, "finished": finished}

    @staticmethod
    def _apply_bonus_plan(conn, plan: dict) -> None:
        # A period's valid_from is unique among the live ones (no overlaps):
        # a removed one is kept as history first, then ends move, then a new
        # one starts, so the exclusion constraint holds after each statement.
        # A period that keeps its first day but gets another bonus (a removal
        # after a gap) is a removed one and a new one.
        before = {first: rest for first, *rest in plan["before"]}
        after = {first: rest for first, *rest in plan["after"]}
        kept = {first for first in before.keys() & after.keys()
                if before[first][1] == after[first][1]}
        for first in sorted(before.keys() - kept):
            conn.execute("update bonuses set deleted_at = now() "
                         "where deleted_at is null and valid_from = %s", (first,))
        for first in sorted(kept):
            if before[first] != after[first]:
                conn.execute("update bonuses set valid_to = %s "
                             "where deleted_at is null and valid_from = %s",
                             (after[first][0], first))
        for first in sorted(after.keys() - kept):
            end, bonus = after[first]
            conn.execute("insert into bonuses (bonus_pct, valid_from, valid_to) "
                         "values (%s, %s, %s)", (bonus, first, end))
        if plan["changes"]:
            with conn.cursor() as cur:
                cur.executemany(
                    "update time_entries set bonus_pct_snapshot = %s, user_bonus = %s "
                    "where key_time_entry = %s", plan["changes"])

    # ── reads ───────────────────────────────────────────────────────────────

    def get_customer_name(self, customer_id: int) -> str:
        with self._tx() as conn:
            return self._one(conn, "select customer_name from customers where key_customer = %s",
                             (customer_id,)) or ""

    def get_project_name(self, project_id: int) -> str:
        with self._tx() as conn:
            return self._one(conn, "select project_name from projects where key_project = %s",
                             (project_id,)) or ""

    def get_data_input_list(self) -> pd.DataFrame:
        """Every customer (with its latest wage) and its projects."""
        return self.fetch_query(
            """
            select c.customer_name,
                   c.key_customer               as customer_id,
                   p.project_name,
                   p.key_project                as project_id,
                   coalesce(p.bk_work_item, 0)  as git_id,
                   w.wage,
                   p.is_enabled::integer        as p_current,
                   c.is_enabled::integer        as c_current
            from customers c
            left join lateral (
                select wage from customer_wages
                where fk_customer = c.key_customer
                order by valid_from desc limit 1
            ) w on true
            left join projects p on p.fk_customer = c.key_customer
            order by c.key_customer, p.key_project
            """
        )

    def get_customer_ui_list(self, start_date: str, end_date: str) -> pd.DataFrame:
        """The Time Tracker: every enabled project of every enabled customer
        with its hours and bonus (in the customer's currency) between two
        YYYYMMDD dates — running timers counted up to now — in the user's order."""
        return self.fetch_query(
            """
            with totals as (
                select te.fk_project,
                       sum(coalesce(te.duration_hours,
                                    extract(epoch from now() - te.started_at) / 3600)) as total_time,
                       sum(coalesce(te.user_bonus,
                                    extract(epoch from now() - te.started_at) / 3600
                                    * te.wage_snapshot * te.bonus_pct_snapshot)) as user_bonus
                from time_entries te
                where te.deleted_at is null and te.fk_date between %s and %s
                group by te.fk_project
            )
            select c.key_customer                         as customer_id,
                   c.customer_name,
                   p.key_project                          as project_id,
                   p.project_name,
                   round(coalesce(t.total_time, 0), 2)    as total_time,
                   round(coalesce(t.user_bonus, 0), 2)    as user_bonus,
                   c.currency,
                   c.sort_order                           as customer_sort_order,
                   p.sort_order                           as project_sort_order
            from projects p
            join customers c on c.key_customer = p.fk_customer and c.is_enabled
            left join totals t on t.fk_project = p.key_project
            where p.is_enabled
            order by c.sort_order, c.customer_name collate "C",
                     p.sort_order, p.project_name collate "C"
            """,
            (int(start_date), int(end_date)),
        )

    # ── the Time Tracker ────────────────────────────────────────────────────

    def get_time_tracker_customers(self) -> list[TrackerCustomer]:
        """Every enabled customer with its currency and colour, those without
        projects too, in the Time Tracker's order: the user's saved order, then
        by name. get_customer_ui_list leaves out a customer without projects;
        the API's cards take each customer's place, currency and colour from
        here."""
        with self._tx() as conn:
            rows = conn.execute(
                "select c.key_customer, c.customer_name, c.currency, c.color from customers c "
                f"where c.is_enabled order by {_CUSTOMER_ORDER}").fetchall()
        return [TrackerCustomer(int(key), name, currency, color)
                for key, name, currency, color in rows]

    def save_sort_order(self, customer_order: list, project_orders: dict) -> None:
        """customer_order: [(customer_id, name)]; project_orders: {customer_id:
        [(project_id, name)]} — each list in display order. One transaction:
        when saving fails it raises and nothing is saved (spec next-ui-build-2
        decision 36; it used to log and return False, which the page took as
        saved)."""
        with self._tx() as conn:
            for position, (customer_id, _) in enumerate(customer_order):
                conn.execute("update customers set sort_order = %s where key_customer = %s",
                             (position, customer_id))
            for projects in project_orders.values():
                for position, (project_id, _) in enumerate(projects):
                    conn.execute("update projects set sort_order = %s where key_project = %s",
                                 (position, project_id))

    def get_current_customers(self) -> pd.DataFrame:
        """Enabled customers — id, name, colour, expected work % — by name."""
        return self.fetch_query(
            'select key_customer as customer_id, customer_name, color, expected_work_pct '
            'from customers where is_enabled order by customer_name collate "C"')

    def get_current_customers_in_sort_order(self) -> pd.DataFrame:
        """Enabled customers — id, name, colour, sort position (so) — in the
        user's order, then by name."""
        return self.fetch_query(
            'select key_customer as customer_id, customer_name, color, sort_order as so '
            'from customers where is_enabled order by so, customer_name collate "C"')

    def get_current_projects_for_customer(self, customer_id: int) -> pd.DataFrame:
        """A customer's enabled projects (project_id, project_name), by name."""
        return self.fetch_query(
            'select key_project as project_id, project_name from projects '
            'where fk_customer = %s and is_enabled order by project_name collate "C"',
            (customer_id,))

    def get_stop_projects(self, project_id: int) -> list[ProjectChoice]:
        """The projects a timer running on `project_id` can be logged under
        when it stops: its customer's enabled projects in the Time Tracker's
        order, and the project itself, enabled or not (the stop dialog's
        project select, spec next-ui-build-1 ticket 07). LookupError when the
        user has no such project."""
        with self._tx() as conn:
            customer = self._one(conn, "select fk_customer from projects where key_project = %s",
                                 (int(project_id),))
            if customer is None:
                raise LookupError(f"No project {project_id}")
            rows = conn.execute(
                """
                select key_project, project_name from projects
                where fk_customer = %s and (is_enabled or key_project = %s)
                order by sort_order, project_name collate "C"
                """,
                (customer, int(project_id)),
            ).fetchall()
            return [ProjectChoice(int(key), name) for key, name in rows]

    def get_customer_project_info(self, customer_id: int, project_id: int) -> pd.DataFrame:
        """customer_name, project_name and default work item (git_id) of a
        customer/project pair; empty if they don't belong together."""
        return self.fetch_query(
            """
            select c.customer_name, p.project_name, coalesce(p.bk_work_item, 0) as git_id
            from customers c join projects p on p.fk_customer = c.key_customer
            where c.key_customer = %s and p.key_project = %s
            """,
            (customer_id, project_id))

    def get_logged_project_info(self, customer_id: int, project_id: int) -> pd.DataFrame:
        """customer_name, project_name and default work item (git_id) of a
        pair that has time entries; empty when it has none."""
        return self.fetch_query(
            """
            select c.customer_name, p.project_name, coalesce(p.bk_work_item, 0) as git_id
            from customers c join projects p on p.fk_customer = c.key_customer
            where c.key_customer = %s and p.key_project = %s
              and exists (select from time_entries te
                          where te.fk_project = p.key_project and te.deleted_at is null)
            """,
            (customer_id, project_id))

    def get_running_timers(self) -> pd.DataFrame:
        """customer_id and project_id of every running timer."""
        return self.fetch_query(
            """
            select p.fk_customer as customer_id, te.fk_project as project_id
            from time_entries te join projects p on p.key_project = te.fk_project
            where te.ended_at is null and te.deleted_at is null
            order by te.key_time_entry
            """)

    def get_running_timer_names(self) -> pd.DataFrame:
        """customer_name and project_name of every running timer, by name."""
        return self.fetch_query(
            """
            select c.customer_name, p.project_name
            from time_entries te
            join projects p on p.key_project = te.fk_project
            join customers c on c.key_customer = p.fk_customer
            where te.ended_at is null and te.deleted_at is null
            order by c.customer_name collate "C", p.project_name collate "C"
            """)

    def get_running_timer_details(self) -> pd.DataFrame:
        """Every running timer: its entry key (time_id), customer_name,
        project_name, start_time (local, for display) and start_epoch (the
        start in seconds since 1970-01-01 UTC), in get_running_timer_names'
        order — what the shell's long-timer check reads (6.4.0, D25). The
        check measures from start_epoch, so a tab whose zone is stale gets the
        same run time."""
        return self.fetch_query(
            f"""
            select te.key_time_entry as time_id, c.customer_name, p.project_name,
                   {_local('te.started_at')} as start_time,
                   extract(epoch from te.started_at) as start_epoch
            from time_entries te
            join projects p on p.key_project = te.fk_project
            join customers c on c.key_customer = p.fk_customer
            where te.ended_at is null and te.deleted_at is null
            order by c.customer_name collate "C", p.project_name collate "C",
                     te.key_time_entry
            """)

    def get_running_timer_rows(self) -> list[RunningTimerRow]:
        """Every running timer as a typed row, in get_running_timer_details'
        order, with the customer's and the project's keys too: the API's
        running timers (spec next-ui-build-1, ticket 06)."""
        with self._tx() as conn:
            return self._running_timer_rows(conn)

    @staticmethod
    def _running_timer_rows(conn, key: int | None = None) -> list[RunningTimerRow]:
        """The running timers, or the one entry `key` (running or not)."""
        where = ("te.key_time_entry = %(key)s" if key is not None
                 else "te.ended_at is null")
        rows = conn.execute(
            f"""
            select te.key_time_entry, c.key_customer, c.customer_name,
                   p.key_project, p.project_name,
                   {_local('te.started_at')},
                   extract(epoch from te.started_at)::float8
            from time_entries te
            join projects p on p.key_project = te.fk_project
            join customers c on c.key_customer = p.fk_customer
            where {where} and te.deleted_at is null
            order by c.customer_name collate "C", p.project_name collate "C",
                     te.key_time_entry
            """,
            {"key": key},
        ).fetchall()
        return [RunningTimerRow(int(time_id), int(customer), customer_name, int(project),
                                project_name, start_time, float(epoch))
                for time_id, customer, customer_name, project, project_name, start_time, epoch
                in rows]

    def get_running_timer_start(self, customer_id: int, project_id: int) -> pd.DataFrame:
        """start_time (local) of the project's latest running timer; empty if none."""
        return self.fetch_query(
            f"""
            select {_local('te.started_at')} as start_time
            from time_entries te join projects p on p.key_project = te.fk_project
            where p.fk_customer = %s and te.fk_project = %s
              and te.ended_at is null and te.deleted_at is null
            order by te.key_time_entry desc limit 1
            """,
            (customer_id, project_id))

    def get_completed_entries(self, customer_id: int, project_id: int,
                              start_key: int, end_key: int) -> pd.DataFrame:
        """A project's completed entries dated in [start_key, end_key]
        (YYYYMMDD), newest first — found through the project, so entries from
        before a wage change are included."""
        return self.fetch_query(
            f"""
            select te.key_time_entry as time_id,
                   {_local('te.started_at')} as start_time,
                   {_local('te.ended_at')} as end_time,
                   te.duration_hours as total_time,
                   te.comment
            from time_entries te join projects p on p.key_project = te.fk_project
            where p.fk_customer = %s and te.fk_project = %s
              and te.ended_at is not null and te.deleted_at is null
              and te.fk_date between %s and %s
            order by te.started_at desc
            """,
            (customer_id, project_id, int(start_key), int(end_key)))

    def get_first_entry_date(self) -> pd.DataFrame:
        """min_date: the (local) date of the earliest entry, ISO; NULL when none."""
        return self.fetch_query(
            "select to_char(to_date(min(fk_date)::text, 'YYYYMMDD'), 'YYYY-MM-DD') as min_date "
            "from time_entries where deleted_at is null")

    def get_recent_project_hours(self, customer_id: int) -> pd.DataFrame:
        """Hours per project (project_id, h) for a customer over the last 60
        days, running timers counted up to now — through the projects, so
        entries from before a wage change count."""
        return self.fetch_query(
            f"""
            select te.fk_project as project_id,
                   sum(coalesce(te.duration_hours,
                                extract(epoch from now() - te.started_at) / 3600)) as h
            from time_entries te join projects p on p.key_project = te.fk_project
            where p.fk_customer = %s and te.deleted_at is null
              and te.fk_date >= to_char({_LOCAL_TODAY} - 60, 'YYYYMMDD')::integer
            group by te.fk_project
            order by te.fk_project
            """,
            (customer_id,))

    def get_running_timers_with_names(self) -> pd.DataFrame:
        """customer_id, project_id, customer_name, project_name of every
        running timer, by name."""
        return self.fetch_query(
            """
            select p.fk_customer as customer_id, te.fk_project as project_id,
                   c.customer_name, p.project_name
            from time_entries te
            join projects p on p.key_project = te.fk_project
            join customers c on c.key_customer = p.fk_customer
            where te.ended_at is null and te.deleted_at is null
            order by c.customer_name collate "C", p.project_name collate "C"
            """)

    def get_current_customer_projects(self) -> pd.DataFrame:
        """Every enabled project of every enabled customer, by customer and
        project name."""
        return self.fetch_query(
            """
            select c.key_customer as customer_id, c.customer_name,
                   p.key_project as project_id, p.project_name
            from customers c join projects p on p.fk_customer = c.key_customer
            where c.is_enabled and p.is_enabled
            order by c.customer_name collate "C", p.project_name collate "C"
            """)

    def get_customer_color(self, customer_name: str):
        with self._tx() as conn:
            return self._one(conn, "select color from customers "
                                   "where customer_name = %s and is_enabled", (customer_name,)) or None

    # ── entity dialogs (customers and projects) ─────────────────────────────
    # Customer lists follow the Time Tracker's order (a decision for the port:
    # SQLite had no ORDER BY and showed row order).

    def get_current_customer_names(self) -> pd.DataFrame:
        return self.fetch_query(
            f"select c.customer_name from customers c where c.is_enabled order by {_CUSTOMER_ORDER}")

    def get_current_customer_details(self) -> pd.DataFrame:
        """Update-dialog prefills for every enabled customer — the hourly rate
        the one in force today (as _snapshots finds it), so a form saved with
        the rate untouched changes no rate."""
        return self.fetch_query(
            f"""
            select c.customer_name, c.tracker_project, c.extra_tracker_projects,
                   c.expected_work_pct, c.color, t.tracker_name, c.currency, w.wage
            from customers c left join trackers t on t.key_tracker = c.fk_tracker
            left join lateral (
                select w.wage from customer_wages w
                where w.fk_customer = c.key_customer
                order by ((now() at time zone (select timezone from users
                                               where key_user = app_user()))::date
                          between w.valid_from and coalesce(w.valid_to, 'infinity')) desc,
                         w.valid_from
                limit 1
            ) w on true
            where c.is_enabled
            order by {_CUSTOMER_ORDER}
            """)

    def get_disabled_customer_names(self) -> pd.DataFrame:
        return self.fetch_query(
            f"select c.customer_name from customers c where not c.is_enabled "
            f"order by {_CUSTOMER_ORDER}")

    def get_current_project_names(self) -> pd.DataFrame:
        return self.fetch_query(
            f"""
            select p.project_name
            from projects p join customers c on c.key_customer = p.fk_customer
            where p.is_enabled
            order by {_CUSTOMER_ORDER}, p.project_name collate "C"
            """)

    def get_current_projects_with_customer(self) -> pd.DataFrame:
        return self.fetch_query(
            f"""
            select p.project_name, coalesce(p.bk_work_item, 0) as git_id, c.customer_name
            from projects p join customers c on c.key_customer = p.fk_customer
            where p.is_enabled
            order by {_CUSTOMER_ORDER}, p.project_name collate "C"
            """)

    def get_disabled_projects_with_customer(self) -> pd.DataFrame:
        """Disabled projects — each can be re-enabled, whatever other
        customers' projects are called."""
        return self.fetch_query(
            f"""
            select p.project_name, c.customer_name
            from projects p join customers c on c.key_customer = p.fk_customer
            where not p.is_enabled
            order by {_CUSTOMER_ORDER}, p.project_name collate "C"
            """)

    # ── trackers ────────────────────────────────────────────────────────────

    def get_tracker_id(self, tracker_name: str):
        with self._tx() as conn:
            return self._one(conn, "select key_tracker from trackers where tracker_name = %s",
                             (tracker_name,))

    def get_tracker_credentials(self, tracker_name: str):
        """(integration_type, org_url, DECRYPTED pat) for a tracker, or None.
        Server-side only."""
        with self._tx() as conn:
            row = conn.execute("select integration_type, org_url, pat_token from trackers "
                               "where tracker_name = %s", (tracker_name,)).fetchone()
        if row is None:
            return None
        return row[0], row[1] or "", decrypt_pat(row[2] or "", self.db_file, self.log_engine) or ""

    def insert_tracker(self, tracker_name: str, integration_type: str = None,
                       org_url: str = None, pat_token: str = None, jira_site: str = None,
                       jira_email: str = None, jira_api_token: str = None,
                       token_expires: str = None):
        """Jira's site/email/token fields pack into org_url and an
        email:token PAT. The PAT is stored encrypted — the schema refuses
        anything else."""
        if self.get_tracker_id(tracker_name):
            raise ValueError(f"Tracker '{tracker_name}' already exists")
        if not pat_token and jira_email and jira_api_token:
            pat_token = f"{jira_email.strip()}:{jira_api_token.strip()}"
        if pat_token:
            pat_token = encrypt_pat(pat_token, self.db_file, self.log_engine)
        self.execute_query(
            "insert into trackers (tracker_name, integration_type, org_url, pat_token, "
            "token_expires) values (%s, %s, %s, %s, %s)",
            (tracker_name, integration_type or "devops", org_url or jira_site, pat_token,
             _clean_expiry(token_expires)),
        )

    def update_tracker(self, tracker_name: str, new_tracker_name: str = None,
                       integration_type: str = None, org_url: str = None,
                       pat_token: str = None, jira_site: str = None, jira_email: str = None,
                       jira_api_token: str = None, token_expires: str = None):
        """Empty/None leaves a field unchanged. A partial Jira edit (email or
        token) merges with the stored value."""
        changes = {}
        if new_tracker_name and new_tracker_name != tracker_name:
            changes["tracker_name"] = new_tracker_name
        if integration_type:
            changes["integration_type"] = integration_type
        if org_url or jira_site:
            changes["org_url"] = org_url or jira_site
        if not pat_token and (jira_email or jira_api_token):
            current = self.get_tracker_credentials(tracker_name)
            cur_email, _, cur_token = (current[2] if current else "").partition(":")
            email = (jira_email or cur_email).strip()
            token = (jira_api_token or cur_token).strip()
            if email and token:
                pat_token = f"{email}:{token}"
        if pat_token:
            changes["pat_token"] = encrypt_pat(pat_token, self.db_file, self.log_engine)
        if token_expires:
            changes["token_expires"] = _clean_expiry(token_expires)
        if not changes:
            return
        assignments = ", ".join(f"{c} = %({c})s" for c in changes)
        self.execute_query(f"update trackers set {assignments} where tracker_name = %(name)s",
                           {**changes, "name": tracker_name})

    def delete_tracker(self, tracker_name: str):
        """Remove a tracker; its customers are detached (the foreign key sets
        their link to NULL)."""
        with self._tx() as conn:
            if not conn.execute("delete from trackers where tracker_name = %s",
                                (tracker_name,)).rowcount:
                raise ValueError(f"Tracker '{tracker_name}' not found")

    def get_tracker_names(self) -> pd.DataFrame:
        return self.fetch_query('select tracker_name from trackers order by tracker_name collate "C"')

    def get_trackers(self) -> pd.DataFrame:
        """Every tracker by name, the PAT as stored (encrypted)."""
        return self.fetch_query(
            "select tracker_name, integration_type, org_url, pat_token, "
            "to_char(token_expires, 'YYYY-MM-DD') as token_expires "
            'from trackers order by tracker_name collate "C"')

    def get_tracker_types(self) -> pd.DataFrame:
        return self.fetch_query('select tracker_name, integration_type as itype '
                                'from trackers order by tracker_name collate "C"')

    def get_tracker_expiries(self) -> pd.DataFrame:
        return self.fetch_query(
            "select tracker_name, to_char(token_expires, 'YYYY-MM-DD') as token_expires "
            'from trackers where token_expires is not null order by tracker_name collate "C"')

    def get_customer_tracker_names(self) -> dict:
        """{customer_name: tracker_name} for enabled customers with a tracker."""
        df = self.fetch_query(
            "select c.customer_name, t.tracker_name from customers c "
            "join trackers t on t.key_tracker = c.fk_tracker where c.is_enabled")
        return dict(zip(df["customer_name"], df["tracker_name"]))

    def get_tracker_connections(self) -> pd.DataFrame:
        """One row per enabled customer with a usable tracker connection
        (credentials from its tracker). Feeds TrackerEngine.setup_manager."""
        return self.fetch_query(
            f"""
            select c.customer_name, t.pat_token, t.org_url, c.tracker_project,
                   c.extra_tracker_projects, t.integration_type
            from customers c join trackers t on t.key_tracker = c.fk_tracker
            where c.is_enabled and coalesce(t.pat_token, '') != '' and coalesce(t.org_url, '') != ''
            order by {_CUSTOMER_ORDER}
            """)

    # The new front end's customer form (spec next-ui-build-2, ticket 04) and
    # Trackers drawer (spec next-ui-build-3, ticket 05): typed (C5, C4), and
    # never a token (decision 40). NiceGUI keeps insert_tracker,
    # update_tracker and delete_tracker as they are.

    def get_tracker_list(self) -> list[TrackerInfo]:
        """Every tracker of the user's, by name: its type, address, whether a
        token the key reads is stored and its expiry, its enabled and its
        disabled customers and, for Jira, the account email (C9). The customer
        form's Tracker choices and the Trackers drawer's list. A token the
        key can't read logs one WARNING per process, never an error per
        read."""
        with self._tx() as conn:
            return self._trackers(conn)

    def _trackers(self, conn, key_tracker: int | None = None) -> list[TrackerInfo]:
        """The user's trackers as TrackerInfo, by name; with `key_tracker`
        that one only. Each token is decrypted here, quietly, for has_token
        and Jira's email, and goes no further."""
        rows = conn.execute(
            f"""
            select t.tracker_name, t.integration_type, t.org_url, t.pat_token,
                   t.token_expires,
                   array(select c.customer_name from customers c
                         where c.fk_tracker = t.key_tracker and c.is_enabled
                         order by {_CUSTOMER_ORDER}),
                   array(select c.customer_name from customers c
                         where c.fk_tracker = t.key_tracker and not c.is_enabled
                         order by {_CUSTOMER_ORDER})
            from trackers t
            where %(key)s::integer is null or t.key_tracker = %(key)s
            order by t.tracker_name collate "C"
            """, {"key": key_tracker}).fetchall()
        trackers = []
        for name, kind, address, stored, expires, customers, disabled in rows:
            token = self._quiet_token(stored)
            email = (jira_parts(token)[0] or None) if kind == "jira" and token else None
            trackers.append(TrackerInfo(
                tracker_name=name, integration_type=kind, address=address or None,
                has_token=bool(token), token_expires=expires, customers=tuple(customers),
                disabled_customers=tuple(disabled), email=email))
        return trackers

    def _quiet_token(self, stored) -> str | None:
        """A stored token decrypted without an error in the log: "" for none,
        None when the data folder's key can't read it (a backup restored
        without its `.pat_key`), which warns once per process."""
        if not stored:
            return ""
        quiet = _QuietLog(self.log_engine)
        token = decrypt_pat(stored, self.db_file, quiet) or ""
        if token:
            return token
        _warn_unreadable_token(self.log_engine, quiet.errors)
        return None

    def _encrypted(self, secret: str) -> str:
        """`secret` encrypted for the trackers table; TokenNotEncrypted, before
        the database is reached, when it can't be."""
        encrypted = encrypt_pat(secret, self.db_file, self.log_engine)
        if not is_encrypted(encrypted):
            raise TokenNotEncrypted(TOKEN_NOT_ENCRYPTED)
        return encrypted

    def add_tracker(self, tracker_name: str, integration_type: str, address: str,
                    token: str, email: str | None = None,
                    token_expires=None) -> TrackerInfo:
        """A new tracker of the user's, and the tracker as it is then: Azure
        DevOps with its organisation and personal access token, or Jira with
        its site, account email and API token (stored encrypted as
        "email:token", as insert_tracker packs it), each without the spaces
        around it; `token_expires` a date or None. InvalidTracker for a value
        it lacks or a type that is neither; TrackerConflict when the user has
        a tracker of that name, also one another request added a moment
        before; TokenNotEncrypted, adding nothing, when the token can't be
        encrypted here."""
        name = _text(tracker_name)
        if not name:
            raise InvalidTracker(TRACKER_NEEDS_NAME)
        kind = _text(integration_type).lower()
        if kind not in TRACKER_TYPES:
            raise InvalidTracker(TRACKER_TYPE_UNKNOWN)
        address = _tracker_address(kind, address)
        email, token = _text(email), _text(token)
        if kind == "jira" and not email:
            raise InvalidTracker(JIRA_NEEDS_EMAIL)
        if not token:
            raise InvalidTracker(NEW_TRACKER_NEEDS_TOKEN)
        expires = _tracker_expiry(token_expires)
        secret = self._encrypted(f"{email}:{token}" if kind == "jira" else token)
        try:
            with self._tx() as conn:
                if self._one(conn, "select key_tracker from trackers where tracker_name = %s",
                             (name,)) is not None:
                    raise TrackerConflict(_tracker_exists_text(name))
                key = self._one(
                    conn,
                    "insert into trackers (tracker_name, integration_type, org_url, pat_token, "
                    "token_expires) values (%s, %s, %s, %s, %s) returning key_tracker",
                    (name, kind, address, secret, expires))
                [tracker] = self._trackers(conn, key)
        except pg_errors.UniqueViolation:
            # Another request added the name a moment before: refused as if it had come first.
            raise TrackerConflict(_tracker_exists_text(name)) from None
        self.log_engine.info(f"Added tracker {name}")
        return tracker

    def change_tracker(self, tracker_name: str, new_name: str, address: str | None = None,
                       token: str | None = None, email: str | None = None,
                       token_expires=None) -> TrackerInfo:
        """The tracker renamed to `new_name`, its address and token expiry set
        (None clears the expiry), and the tracker as it is then; its type never
        changes. An empty token keeps the stored one, as does an empty Jira
        email (C9). Azure DevOps needs its organisation, Jira its site and an
        account email and API token, given or stored; the Demo tracker has
        neither, so only its name and expiry change. Its customers keep it.
        InvalidTracker for a value it lacks, also for a stored token kept
        that the data folder's key can't read (STORED_TOKEN_UNREADABLE: the
        form shows no token then, so it is pasted again); TrackerConflict
        when another tracker of the user's has the name, also one that took
        it after the check; LookupError when the user has no such tracker;
        TokenNotEncrypted, changing nothing, when the token can't be
        encrypted here. Its row is locked first."""
        name = _text(new_name)
        if not name:
            raise InvalidTracker(TRACKER_NEEDS_NAME)
        expires = _tracker_expiry(token_expires)
        with self._tx() as conn:
            old = conn.execute("select key_tracker, integration_type, pat_token from trackers "
                               "where tracker_name = %s for update", (tracker_name,)).fetchone()
            if old is None:
                raise LookupError(f"No tracker {tracker_name}")
            key, kind, stored = old
            changes = {"tracker_name": name, "token_expires": expires}
            if kind in TRACKER_TYPES:
                changes["org_url"] = _tracker_address(kind, address)
                token = _text(token)
                old = self._quiet_token(stored)  # None: the key can't read it
                if old is None and not token:
                    # The list says has_token false, so the form shows none to keep.
                    raise InvalidTracker(STORED_TOKEN_UNREADABLE)
                if kind == "jira":
                    old_email, old_token = jira_parts(old or "")
                    email = _text(email) or old_email
                    if not email:
                        raise InvalidTracker(JIRA_NEEDS_EMAIL)
                    if not (token or old_token):
                        raise InvalidTracker(JIRA_NEEDS_TOKEN)
                    if token or email != old_email:
                        changes["pat_token"] = self._encrypted(f"{email}:{token or old_token}")
                elif token:
                    changes["pat_token"] = self._encrypted(token)
            if self._one(conn, "select key_tracker from trackers "
                               "where tracker_name = %s and key_tracker <> %s",
                         (name, key)) is not None:
                raise TrackerConflict(_tracker_exists_text(name))
            assignments = ", ".join(f"{column} = %({column})s" for column in changes)
            try:
                conn.execute(f"update trackers set {assignments} where key_tracker = %(key)s",
                             {**changes, "key": key})
            except pg_errors.UniqueViolation:
                # Another save took the name after the check above: refused as if it had come
                # first. The name is the only unique value this update can change.
                raise TrackerConflict(_tracker_exists_text(name)) from None
            [tracker] = self._trackers(conn, key)
        self.log_engine.info(f"Updated tracker {name}")
        return tracker

    def remove_tracker(self, tracker_name: str) -> RemovedTracker:
        """The tracker deleted, and the customers it was taken off, enabled
        or not: they have no tracker now (the foreign key detaches them, as
        delete_tracker does). LookupError when the user has no such
        tracker."""
        with self._tx() as conn:
            key = self._one(conn, "select key_tracker from trackers "
                                  "where tracker_name = %s for update", (tracker_name,))
            if key is None:
                raise LookupError(f"No tracker {tracker_name}")
            customers = tuple(name for (name,) in conn.execute(
                f"select c.customer_name from customers c where c.fk_tracker = %s "
                f"order by {_CUSTOMER_ORDER}", (key,)))
            conn.execute("delete from trackers where key_tracker = %s", (key,))
        self.log_engine.info(f"Deleted tracker {tracker_name}")
        return RemovedTracker(tracker_name, customers)

    def get_tracker_use(self, tracker_name: str) -> TrackerUse:
        """The tracker, its enabled customers in the Time Tracker's order,
        and the tracker projects they use, main and more, each once by name:
        what the customer form offers when no connection lists the tracker's
        projects (decision 31). LookupError when the user has no tracker of
        that name."""
        with self._tx() as conn:
            tracker = conn.execute("select key_tracker, integration_type from trackers "
                                   "where tracker_name = %s", (tracker_name,)).fetchone()
            if tracker is None:
                raise LookupError(f"No tracker {tracker_name}")
            rows = conn.execute(
                "select c.customer_name, c.tracker_project, c.extra_tracker_projects "
                "from customers c where c.fk_tracker = %s and c.is_enabled "
                f"order by {_CUSTOMER_ORDER}", (tracker[0],)).fetchall()
        projects = {p for _, main, extras in rows for p in (main, *(extras or ())) if p}
        return TrackerUse(tracker_name, tracker[1], tuple(name for name, _, _ in rows),
                          tuple(sorted(projects)))

    # ── reports ─────────────────────────────────────────────────────────────
    # Entries count on the (local) day they start; a running timer counts its
    # hours up to now but has no cost yet. Disabled customers' time is
    # included. Soft-deleted entries never count.

    _REPORT_HOURS = "coalesce(te.duration_hours, extract(epoch from now() - te.started_at) / 3600)"
    _REPORT_FROM = """
        from time_entries te
        join projects p on p.key_project = te.fk_project
        join customers c on c.key_customer = p.fk_customer
        where te.deleted_at is null and te.fk_date between %(first)s and %(last)s
          and (%(customers)s::text[] is null or c.customer_name = any(%(customers)s::text[]))
    """

    @staticmethod
    def _report_params(start: str, end: str, customers=None) -> dict:
        """ISO dates → YYYYMMDD keys; no customers (None or empty) = all."""
        return {"first": int(str(start).replace("-", "")), "last": int(str(end).replace("-", "")),
                "customers": list(customers) if customers else None}

    def report_totals(self, start: str, end: str, customers=None) -> pd.DataFrame:
        """One row: h = hours incl. running timers, c = cost, cth = completed
        hours, n = entries, d = distinct days."""
        return self.fetch_query(
            f"""
            select coalesce(sum({self._REPORT_HOURS}), 0) as h,
                   coalesce(sum(te.cost), 0) as c,
                   coalesce(sum(te.duration_hours), 0) as cth,
                   count(*) as n,
                   count(distinct te.fk_date) as d
            {self._REPORT_FROM}
            """,
            self._report_params(start, end, customers))

    def report_amounts(self, start: str, end: str, customers=None) -> pd.DataFrame:
        """Money per currency — never summed across currencies (v6_plan §4):
        one row per currency with entries in the range; h = hours incl.
        running timers, c = cost, cth = completed hours."""
        return self.fetch_query(
            f"""
            select c.currency,
                   coalesce(sum({self._REPORT_HOURS}), 0) as h,
                   coalesce(sum(te.cost), 0) as c,
                   coalesce(sum(te.duration_hours), 0) as cth
            {self._REPORT_FROM}
            group by c.currency
            order by c.currency
            """,
            self._report_params(start, end, customers))

    def report_hours_for_rounding(self, start: str, end: str, customers, basis: str) -> pd.DataFrame:
        """Hours per billing-rounding unit (h, positive only, with its
        currency): one per entry for 'entry', per project for 'project',
        otherwise per work item — all untagged time of a currency is one unit
        ("no work item" is NULL however it was logged)."""
        hours = self._REPORT_HOURS
        if basis == "entry":
            query = (f"select c.currency, {hours} as h {self._REPORT_FROM} and {hours} > 0 "
                     f"order by te.key_time_entry")
        else:
            unit = "te.fk_project" if basis == "project" else "te.bk_work_item"
            query = (f"select c.currency, sum({hours}) as h {self._REPORT_FROM} "
                     f"group by c.currency, {unit} having sum({hours}) > 0 "
                     f"order by c.currency, {unit}")
        return self.fetch_query(query, self._report_params(start, end, customers))

    def report_hours_by_project(self, start: str, end: str, customers=None) -> pd.DataFrame:
        """Top 12 projects by hours: k = project, cust = customer, h = hours."""
        return self.fetch_query(
            f"""
            select p.project_name as k, c.customer_name as cust, sum({self._REPORT_HOURS}) as h
            {self._REPORT_FROM}
            group by p.key_project, p.project_name, c.customer_name
            having sum({self._REPORT_HOURS}) > 0
            order by h desc, p.project_name collate "C", c.customer_name collate "C"
            limit 12
            """,
            self._report_params(start, end, customers))

    def report_hours_by_customer(self, start: str, end: str, customers=None) -> pd.DataFrame:
        """Top 12 customers by hours: k = customer, h = hours."""
        return self.fetch_query(
            f"""
            select c.customer_name as k, sum({self._REPORT_HOURS}) as h
            {self._REPORT_FROM}
            group by c.key_customer, c.customer_name
            having sum({self._REPORT_HOURS}) > 0
            order by h desc, c.customer_name collate "C"
            limit 12
            """,
            self._report_params(start, end, customers))

    def report_hours_by_day(self, start: str, end: str, customers=None) -> pd.DataFrame:
        """Hours per day, oldest first: d = ISO date, h = hours."""
        return self.fetch_query(
            f"""
            select to_char(to_date(te.fk_date::text, 'YYYYMMDD'), 'YYYY-MM-DD') as d,
                   sum({self._REPORT_HOURS}) as h
            {self._REPORT_FROM}
            group by te.fk_date
            order by te.fk_date
            """,
            self._report_params(start, end, customers))

    def report_hours_by_work_item(self, start: str, end: str, customers=None) -> pd.DataFrame:
        """Top 10 work items by hours: gid = work item, cust = customer, h =
        hours. Untagged time is excluded."""
        return self.fetch_query(
            f"""
            select te.bk_work_item as gid, c.customer_name as cust, sum({self._REPORT_HOURS}) as h
            {self._REPORT_FROM} and te.bk_work_item is not null
            group by te.bk_work_item, c.customer_name
            having sum({self._REPORT_HOURS}) > 0
            order by h desc, gid
            limit 10
            """,
            self._report_params(start, end, customers))

    # The new front end's Reports (spec next-ui-build-4 D2, D3): typed rows,
    # customers by key, counted by _REPORT_FROM's rules. The amount is the
    # completed entries' cost plus each running timer's hours so far at its
    # own rate (wage_snapshot); the bonus the completed entries' user_bonus
    # plus those hours × the rate × its bonus_pct_snapshot, the way a stop
    # prices it. NiceGUI's report_* methods above stay as they are.
    #
    # report_rows reads a report's every part in one transaction: now() is
    # the transaction's start, so a running timer counts the same hours in
    # the project rows, the days and the work items. The transaction is
    # repeatable read, so its statements share one snapshot too: an entry
    # stopped meanwhile is counted one way in all of them (read committed
    # would show each statement the stops committed before it).

    _REPORT_ENTRIES = """
        from time_entries te
        join projects p on p.key_project = te.fk_project
        join customers c on c.key_customer = p.fk_customer
        where te.deleted_at is null and te.fk_date between %(first)s and %(last)s
          and (%(customers)s::integer[] is null or c.key_customer = any(%(customers)s::integer[]))
    """
    _REPORT_SO_FAR = "extract(epoch from now() - te.started_at) / 3600"
    _REPORT_AMOUNT = (f"case when te.ended_at is null "
                      f"then {_REPORT_SO_FAR} * coalesce(te.wage_snapshot, 0) else te.cost end")
    _REPORT_BONUS = (f"case when te.ended_at is null "
                     f"then {_REPORT_SO_FAR} * coalesce(te.wage_snapshot, 0) "
                     f"* coalesce(te.bonus_pct_snapshot, 0) else te.user_bonus end")

    @staticmethod
    def _report_keys(start: date, end: date, customer_ids=None) -> dict:
        """A range's first and last date keys (YYYYMMDD) and the customers'
        keys; no customers (None or empty) = all."""
        return {"first": _date_key(start), "last": _date_key(end),
                "customers": sorted({int(c) for c in customer_ids}) if customer_ids else None}

    def report_rows(self, start: date, end: date, prev_start: date, prev_end: date,
                    customer_ids=None) -> ReportRows:
        """Everything the report for `start` to `end`, compared with
        `prev_start` to `prev_end`, reads for the customers `customer_ids`
        (none: all), in one transaction: every customer, each range's project
        rows and counts, and the range's hours per day and top work items.
        Repeatable read and read only: every statement sees the same moment
        (now()) and the same rows, and none can fail on a concurrent write."""
        keys = self._report_keys(start, end, customer_ids)
        prev_keys = self._report_keys(prev_start, prev_end, customer_ids)
        with self._tx() as conn:
            # Before the first query (Pools.transaction has only run SETs).
            conn.execute("set transaction isolation level repeatable read, read only")
            return ReportRows(
                customers=self._report_customers(conn),
                projects=self._report_projects(conn, keys),
                prev_projects=self._report_projects(conn, prev_keys),
                counts=self._report_counts(conn, keys),
                prev_counts=self._report_counts(conn, prev_keys),
                days=self._report_day_hours(conn, keys),
                work_items=self._report_work_items(conn, keys),
            )

    @staticmethod
    def _report_customers(conn) -> list[ReportCustomerRow]:
        """Every customer, enabled or not, by name: Reports offers the
        enabled ones and counts a disabled one's time."""
        rows = conn.execute(
            "select c.key_customer, c.customer_name, c.color, c.currency, "
            "c.expected_work_pct, c.is_enabled from customers c "
            'order by c.customer_name collate "C", c.key_customer').fetchall()
        return [ReportCustomerRow(int(key), name, color, currency,
                                  None if pct is None else float(pct), bool(enabled))
                for key, name, color, currency, pct, enabled in rows]

    def _report_projects(self, conn, keys: dict) -> list[ReportProjectRow]:
        """Each project with entries in the range of `keys` (the local days
        they start on) of its customers: its hours, amount and bonus.
        Disabled customers and projects count."""
        rows = conn.execute(
            f"""
            select c.key_customer, c.customer_name, c.currency,
                   p.key_project, p.project_name,
                   coalesce(sum({self._REPORT_HOURS}), 0),
                   coalesce(sum({self._REPORT_AMOUNT}), 0),
                   coalesce(sum({self._REPORT_BONUS}), 0)
            {self._REPORT_ENTRIES}
            group by c.key_customer, p.key_project
            order by c.key_customer, p.key_project
            """,
            keys).fetchall()
        return [ReportProjectRow(int(customer), name, currency, int(project), project_name,
                                 float(hours), Decimal(amount), Decimal(bonus))
                for customer, name, currency, project, project_name, hours, amount, bonus
                in rows]

    def _report_day_hours(self, conn, keys: dict) -> list[ReportDayRow]:
        """Hours per day and customer in the range of `keys`, oldest first:
        only the days and customers with entries."""
        rows = conn.execute(
            f"""
            select te.fk_date, c.key_customer, sum({self._REPORT_HOURS})
            {self._REPORT_ENTRIES}
            group by te.fk_date, c.key_customer
            order by te.fk_date, c.key_customer
            """,
            keys).fetchall()
        return [ReportDayRow(_day(key), int(customer), float(hours))
                for key, customer, hours in rows]

    def _report_counts(self, conn, keys: dict) -> ReportCounts:
        """The entries in the range of `keys`, and the days they start on."""
        entries, days = conn.execute(
            f"select count(*), count(distinct te.fk_date) {self._REPORT_ENTRIES}",
            keys).fetchone()
        return ReportCounts(int(entries), int(days))

    def _report_work_items(self, conn, keys: dict) -> list[ReportWorkItemRow]:
        """The top 10 work items by hours in the range of `keys`, one per
        work item and customer, labelled from the work_items cache. Untagged
        time is left out, and so is a work item without hours."""
        rows = conn.execute(
            f"""
            select t.bk_work_item, t.key_customer, {_work_item_label("t.bk_work_item")}, t.h
            from (
                select te.bk_work_item, c.key_customer, sum({self._REPORT_HOURS}) as h
                {self._REPORT_ENTRIES} and te.bk_work_item is not null
                group by te.bk_work_item, c.key_customer
                having sum({self._REPORT_HOURS}) > 0
                order by h desc, te.bk_work_item, c.key_customer
                limit 10
            ) t
            left join work_items w on w.fk_customer = t.key_customer
                                  and w.bk_work_item = t.bk_work_item
            order by t.h desc, t.bk_work_item, t.key_customer
            """,
            keys).fetchall()
        return [ReportWorkItemRow(int(item), int(customer), label, float(hours))
                for item, customer, label, hours in rows]

    # ── exports (6.4.0, spec D26–D29) ───────────────────────────────────────
    # A month on the user's calendar: an entry belongs to the (local) day it
    # starts, as in Reports. Only completed entries: a running timer has no
    # amount yet. Soft-deleted entries never count; disabled customers' and
    # projects' time in the month does. Customers and projects come in the
    # user's order (the Time Tracker's).

    _EXPORT_ENTRIES = """
        from time_entries te
        join projects p on p.key_project = te.fk_project
        join customers c on c.key_customer = p.fk_customer
    """
    _EXPORT_WHERE = """
        where te.deleted_at is null and te.ended_at is not null
          and te.fk_date between %(first)s and %(last)s
    """
    _EXPORT_ORDER = f"{_CUSTOMER_ORDER}, p.sort_order, p.project_name collate \"C\""

    @staticmethod
    def _month_params(month: str) -> dict:
        """'YYYY-MM' → its first and last date keys (YYYYMMDD); ValueError
        for anything else."""
        if not isinstance(month, str) or not re.fullmatch(r"\d{4}-\d{2}", month):
            raise ValueError(f"'{month}' is not a month (use YYYY-MM)")
        first = date.fromisoformat(f"{month}-01")
        last = (first.replace(day=28) + timedelta(days=4)).replace(day=1) - timedelta(days=1)
        return {"first": _date_key(first), "last": _date_key(last)}

    def export_tree(self, month: str) -> pd.DataFrame:
        """The customers and projects with time in `month` ('YYYY-MM'), one
        row per project: customer_id, customer_name, currency, project_id,
        project_name, hours."""
        return self.fetch_query(
            f"""
            select c.key_customer as customer_id, c.customer_name, c.currency,
                   p.key_project as project_id, p.project_name,
                   sum(te.duration_hours) as hours
            {self._EXPORT_ENTRIES}
            {self._EXPORT_WHERE}
            group by c.key_customer, p.key_project
            order by {self._EXPORT_ORDER}
            """,
            self._month_params(month))

    def export_entries(self, month: str, project_ids) -> pd.DataFrame:
        """The entries of the projects `project_ids` in `month` ('YYYY-MM'),
        by customer, project and start: date (ISO), customer, project,
        work_item ("<id> - <title>", the id alone when the item isn't
        cached; NULL without one), comment, hours, rate, amount, currency
        (the customer's), bonus (the user's own)."""
        return self.fetch_query(
            f"""
            select to_char(to_date(te.fk_date::text, 'YYYYMMDD'), 'YYYY-MM-DD') as date,
                   c.customer_name as customer, p.project_name as project,
                   case when te.bk_work_item is not null then
                       {_work_item_label("te.bk_work_item")}
                   end as work_item,
                   te.comment, te.duration_hours as hours, te.wage_snapshot as rate,
                   te.cost as amount, c.currency, te.user_bonus as bonus
            {self._EXPORT_ENTRIES}
            left join work_items w on w.fk_customer = c.key_customer
                                  and w.bk_work_item = te.bk_work_item
            {self._EXPORT_WHERE}
              and te.fk_project = any(%(projects)s::integer[])
            order by {self._EXPORT_ORDER}, te.started_at, te.key_time_entry
            """,
            {**self._month_params(month), "projects": [int(p) for p in project_ids]})

    # ── saved queries ───────────────────────────────────────────────────────
    # The default queries are rewritten for the new schema in Phase 3, with
    # the query editor's read-only lockdown (run_user_query, check_user_query).

    def get_query_list(self) -> pd.DataFrame:
        return self.fetch_query(
            "select query_name, query_sql, is_default::integer as is_default "
            "from saved_queries where deleted_at is null order by key_saved_query")

    def insert_saved_query(self, query_name: str, query_sql: str) -> None:
        """Names are unique among a user's saved queries."""
        self.execute_query("insert into saved_queries (query_name, query_sql) values (%s, %s)",
                           (query_name, query_sql))

    def update_saved_query(self, query_name: str, query_sql: str) -> None:
        self.execute_query("update saved_queries set query_sql = %s "
                           "where query_name = %s and deleted_at is null", (query_sql, query_name))

    def delete_saved_query(self, query_name: str) -> None:
        self.execute_query("update saved_queries set deleted_at = now() "
                           "where query_name = %s and deleted_at is null", (query_name,))

    # ── work items (the tracker cache) ──────────────────────────────────────
    # The sync hands over frames in trackers.base.WORK_ITEM_COLUMNS; reads
    # return them in the same shape.

    _WORK_ITEM_SELECT = """
        select c.customer_name, w.item_type as type, w.bk_work_item as id, w.title, w.state,
               w.bk_parent_work_item as parent_id, w.board_column,
               w.is_done::integer as board_column_done, w.assigned_to,
               to_char(w.changed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') as changed_date,
               w.priority, w.description_text as description, w.tracker_project as project
        from work_items w join customers c on c.key_customer = w.fk_customer
    """
    _WORK_ITEM_FIELDS = {  # WORK_ITEM_COLUMNS name → column
        "type": "item_type", "title": "title", "state": "state",
        "parent_id": "bk_parent_work_item", "board_column": "board_column",
        "board_column_done": "is_done", "assigned_to": "assigned_to",
        "changed_date": "changed_at", "priority": "priority", "description": "description_text",
        "project": "tracker_project",
    }

    @staticmethod
    def _work_item_value(column: str, value):
        if value is None or (not isinstance(value, str) and pd.isna(value)):
            return False if column == "is_done" else None
        if column == "is_done":
            return bool(value)
        if column in ("bk_parent_work_item", "priority"):
            return int(value)
        if column == "changed_at":  # without an offset: UTC
            return pd.to_datetime(value, utc=True).to_pydatetime()
        return value

    def get_visible_devops_items(self) -> pd.DataFrame:
        """Cached work items of enabled customers — a disabled customer's
        items stay cached but leave the board and pickers."""
        return self.fetch_query(self._WORK_ITEM_SELECT +
                                " where c.is_enabled order by c.key_customer, w.bk_work_item")

    def get_devops_watermarks(self) -> pd.DataFrame:
        """Per customer_name: the highest cached id (max_id) and latest change
        (max_changed_date, ISO, UTC) — the incremental sync's starting point."""
        return self.fetch_query(
            """
            select c.customer_name, max(w.bk_work_item) as max_id,
                   to_char(max(w.changed_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS')
                       as max_changed_date
            from work_items w join customers c on c.key_customer = w.fk_customer
            group by c.key_customer, c.customer_name
            order by c.customer_name collate "C"
            """)

    def get_work_items_last_synced(self) -> pd.DataFrame:
        """Per customer_name: when a sync last wrote any of its cached items
        (last_synced, ISO, UTC), the latest synced_at. Every insert and
        upsert of update_devops_data sets it, and a sync that found no
        changes writes nothing, so it is never later than the last sync. The
        Board's tabs show it (spec next-ui-build-7 D17's Q30); the watermark
        stays the incremental sync's starting point."""
        return self.fetch_query(
            """
            select c.customer_name,
                   to_char(max(w.synced_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS')
                       as last_synced
            from work_items w join customers c on c.key_customer = w.fk_customer
            group by c.key_customer, c.customer_name
            order by c.customer_name collate "C"
            """)

    def update_devops_data(self, df: pd.DataFrame, mode: str = "replace"):
        """Write synced work items. 'replace' swaps the whole cache (a full
        sync); 'append' and 'merge' upsert by customer and id. Rows of a
        customer that no longer exists are skipped."""
        if df.empty or len(df.columns) == 0:
            self.log_engine.warning("No DevOps data to update. No changes made.")
            return
        if mode not in ("replace", "append", "merge"):
            self.log_engine.error(f"Invalid mode '{mode}'. Must be 'replace', 'append', or 'merge'.")
            return
        fields = [f for f in self._WORK_ITEM_FIELDS if f in df.columns]
        columns = ["fk_customer", "bk_work_item"] + [self._WORK_ITEM_FIELDS[f] for f in fields]
        with self._tx() as conn:
            customers = dict(conn.execute("select customer_name, key_customer from customers"))
            rows, unknown = [], set()
            for record in df.to_dict("records"):
                customer = customers.get(record.get("customer_name"))
                if customer is None:
                    unknown.add(record.get("customer_name"))
                    continue
                rows.append([customer, int(record["id"])] + [
                    self._work_item_value(self._WORK_ITEM_FIELDS[f], record.get(f)) for f in fields])
            if unknown:
                self.log_engine.warning(f"Skipped work items of unknown customers: {sorted(map(str, unknown))}")
            if mode == "replace":
                conn.execute("delete from work_items")
            updates = ", ".join(f"{c} = excluded.{c}" for c in columns[2:])
            conn.cursor().executemany(
                f"insert into work_items ({', '.join(columns)}) "
                f"values ({', '.join(['%s'] * len(columns))}) "
                "on conflict (fk_user, fk_customer, bk_work_item) do update set "
                f"{updates}, synced_at = now()",
                rows,
            )
        self.log_engine.info(f"Work items: {mode} {len(rows)} records")

    def update_devops_item_fields(self, work_item_id: int, fields: dict, customer_name: str = None):
        """Write-through after a successful tracker update, so the cache shows
        the change before the next sync. Only known fields are written."""
        safe = {self._WORK_ITEM_FIELDS[k]: v for k, v in (fields or {}).items()
                if k in ("state", "board_column", "board_column_done", "assigned_to",
                         "changed_date", "priority", "title")}
        if not safe:
            return
        changes = {c: self._work_item_value(c, v) for c, v in safe.items()}
        assignments = ", ".join(f"{c} = %({c})s" for c in changes)
        self.execute_query(
            f"""
            update work_items set {assignments}
            where bk_work_item = %(id)s
              and (%(customer)s::text is null or fk_customer =
                   (select key_customer from customers where customer_name = %(customer)s))
            """,
            {**changes, "id": int(work_item_id), "customer": customer_name})

    # ── the query editor's row edit (plan step 2) ───────────────────────────
    # Rows are addressed by the 5.x table names the editor detects. Every save
    # goes through an entity path — a time entry through the write path, so
    # its cost follows its times; there is no generic UPDATE builder.

    _ROW_EDIT_FIELDS = {
        "time": {"project_name", "start_time", "end_time", "comment", "git_id"},
        "customers": {"expected_work_pct", "color"},
        "projects": {"git_id"},
    }

    @classmethod
    def _row_edit_table(cls, table_name: str) -> str:
        if table_name not in cls._ROW_EDIT_FIELDS:
            raise ValueError(f"Table '{table_name}' is not editable here")
        return table_name

    def get_query_edit_data(self, table_name: str, pk: int) -> pd.DataFrame:
        """The row-edit dialog's current values for one row."""
        table = self._row_edit_table(table_name)
        if table == "time":
            return self.fetch_query(
                f"""
                select p.fk_customer as customer_id, te.fk_project as project_id,
                       p.project_name,
                       {_local('te.started_at')} as start_time,
                       {_local('te.ended_at')} as end_time,
                       te.comment, coalesce(te.bk_work_item, 0) as git_id, c.customer_name
                from time_entries te
                join projects p on p.key_project = te.fk_project
                join customers c on c.key_customer = p.fk_customer
                where te.key_time_entry = %s and te.deleted_at is null
                """, (pk,))
        if table == "projects":
            return self.fetch_query(
                "select coalesce(p.bk_work_item, 0) as git_id, c.customer_name "
                "from projects p join customers c on c.key_customer = p.fk_customer "
                "where p.key_project = %s", (pk,))
        return self.fetch_query(
            "select expected_work_pct, color from customers where key_customer = %s", (pk,))

    def update_data_from_query(self, **kwargs):
        """Save the row-edit dialog: table_name, pk_data = (pk column, pk),
        and the dialog's fields."""
        table = self._row_edit_table(kwargs.pop("table_name", None))
        pk = int(kwargs.pop("pk_data")[1])
        unknown = set(kwargs) - self._ROW_EDIT_FIELDS[table]
        if unknown:
            raise ValueError(f"Invalid column(s) {sorted(unknown)} for table '{table}'")
        with self._tx() as conn:
            if table == "time":
                project = None
                if "project_name" in kwargs:
                    project = self._one(
                        conn,
                        """
                        select sibling.key_project
                        from time_entries te
                        join projects own on own.key_project = te.fk_project
                        join projects sibling on sibling.fk_customer = own.fk_customer
                        where te.key_time_entry = %s and sibling.project_name = %s
                        """, (pk, kwargs["project_name"]))
                    if project is None:
                        raise ValueError(
                            f"No project named '{kwargs['project_name']}' for this entry's customer")
                self._edit_time_entry(conn, pk, kwargs.get("start_time"), kwargs.get("end_time"),
                                      kwargs.get("comment", ""), kwargs.get("git_id"), project)
            elif table == "projects":
                if "git_id" in kwargs:
                    conn.execute("update projects set bk_work_item = %s where key_project = %s",
                                 (_work_item(kwargs["git_id"]), pk))
            else:
                changes = {k: (v if k != "color" else v or None) for k, v in kwargs.items()}
                if changes:
                    assignments = ", ".join(f"{c} = %({c})s" for c in changes)
                    conn.execute(f"update customers set {assignments} where key_customer = %(key)s",
                                 {**changes, "key": pk})

    def get_sibling_project_names(self, project_id: int) -> pd.DataFrame:
        """Enabled projects of the customer that owns project_id, by name."""
        return self.fetch_query(
            """
            select sibling.project_name
            from projects own join projects sibling on sibling.fk_customer = own.fk_customer
            where own.key_project = %s and sibling.is_enabled
            order by sibling.project_name collate "C"
            """, (project_id,))

    def get_project_list_from_project_id(self, project_id: int) -> pd.DataFrame:
        """Every project (project_id, project_name) of the customer that owns project_id."""
        return self.fetch_query(
            """
            select sibling.key_project as project_id, sibling.project_name
            from projects own join projects sibling on sibling.fk_customer = own.fk_customer
            where own.key_project = %s
            order by sibling.key_project
            """, (project_id,))

    # ── backup: this user's data (plan step 8) ──────────────────────────────
    # "Backup now" and "Download" export the user's own rows through the app
    # role — row-level security applies, no other credential is needed. The
    # whole database is backed up by compose's "backup" service (pg_dump as
    # the admin, scripts/pg_backup.sh).

    BACKUP_SUFFIX = ".json.gz"
    EXPORT_FORMAT = "worktimer-v6-export"
    _EXPORT_TABLES = {  # parents first; table → key column
        "trackers": "key_tracker", "customers": "key_customer",
        "customer_wages": "key_customer_wage", "projects": "key_project",
        "bonuses": "key_bonus", "time_entries": "key_time_entry",
        "saved_queries": "key_saved_query", "work_items": "key_work_item",
    }

    @staticmethod
    def _exported(value):
        """JSON for a column value — money and hours exact (Decimal as text),
        times ISO 8601 with their UTC offset."""
        if isinstance(value, (Decimal, uuid.UUID)):
            return str(value)
        if isinstance(value, (datetime, date)):
            return value.isoformat()
        return value

    def export_data(self) -> dict:
        """Every row of this user's (soft-deleted ones included — they are
        history), from one consistent snapshot, keys kept."""
        from .migrator import discover

        with self._tx() as conn:
            conn.execute("set transaction isolation level repeatable read")
            user = conn.execute(
                "select bk_user, email, display_name, timezone from users "
                "where key_user = app_user()").fetchone()
            tables = {}
            for table, key in self._EXPORT_TABLES.items():
                cur = conn.execute(f"select * from {table} order by {key}")
                columns = [c.name for c in cur.description]
                tables[table] = [dict(zip(columns, map(self._exported, row))) for row in cur]
        return {
            "format": self.EXPORT_FORMAT,
            "format_version": 1,
            "schema_version": max(m.version for m in discover()),
            "exported_at": clock.now_in(ZoneInfo("UTC")).isoformat() + "+00:00",
            "user": dict(zip(("bk_user", "email", "display_name", "timezone"), user)),
            "tables": tables,
        }

    def backup_to(self, dest_path: str) -> str:
        """Write export_data() to dest_path as gzipped JSON."""
        with gzip.open(dest_path, "wt", encoding="utf-8") as f:
            json.dump(self.export_data(), f, ensure_ascii=False)
        return dest_path

    # ── the query editor (Phase 3) ──────────────────────────────────────────
    # Users' own SQL: one SELECT, on worktimer_readonly for this user, in a
    # READ ONLY transaction, sent as a prepared statement (the server refuses
    # a second statement), in the user's time zone, capped in time and rows.

    USER_QUERY_ROWS = 5000
    USER_QUERY_TIMEOUT_MS = 15_000

    EDITOR_FALLBACK_QUERY = "select * from v_time_entries order by started_at desc limit 100"

    # The table a query reads from → (the row-edit dialog's table, its key).
    ROW_EDIT_TABLES = {
        "v_time_entries": ("time", "key_time_entry"),
        "time_entries": ("time", "key_time_entry"),
        "customers": ("customers", "key_customer"),
        "projects": ("projects", "key_project"),
    }

    DEFAULT_QUERIES = {name: dedent(text).strip() for name, text in {
        "time": """
            select key_time_entry, started_at, ended_at, round(duration_hours, 2) as hours,
                   customer_name, project_name, cost, currency, bk_work_item, comment
            from v_time_entries
            order by started_at desc
            limit 100
            """,
        "customers": """
            select c.key_customer, c.customer_name, w.wage, c.currency,
                   c.expected_work_pct, c.color, t.tracker_name, c.is_enabled
            from customers c
            left join customer_wages w on w.fk_customer = c.key_customer and w.valid_to is null
            left join trackers t on t.key_tracker = c.fk_tracker
            order by c.sort_order, c.customer_name
            """,
        "projects": """
            select p.key_project, p.project_name, c.customer_name, p.bk_work_item, p.is_enabled
            from projects p
            join customers c on c.key_customer = p.fk_customer
            order by c.customer_name, p.project_name
            """,
        "weekly": """
            with current_period as (
                select te.customer_name, te.project_name, sum(te.duration_hours) as hours
                from v_time_entries te
                join dates d on d.key_date = te.fk_date
                join dates today on today.date = current_date
                where d.iso_year = today.iso_year and d.week = today.week
                group by te.customer_name, te.project_name
            )
            select customer_name, project_name, hours from (
                select 1 as part, customer_name, project_name, round(hours, 2) as hours
                from current_period
                union all select 2, '', '', null
                union all select 3, customer_name, 'total', round(sum(hours), 2)
                from current_period group by customer_name
            ) rows
            order by part, customer_name, project_name
            """,
        "monthly": """
            with current_period as (
                select te.customer_name, te.project_name, sum(te.duration_hours) as hours
                from v_time_entries te
                join dates d on d.key_date = te.fk_date
                join dates today on today.date = current_date
                where d.year = today.year and d.month = today.month
                group by te.customer_name, te.project_name
            )
            select customer_name, project_name, hours from (
                select 1 as part, customer_name, project_name, round(hours, 2) as hours
                from current_period
                union all select 2, '', '', null
                union all select 3, customer_name, 'total', round(sum(hours), 2)
                from current_period group by customer_name
            ) rows
            order by part, customer_name, project_name
            """,
    }.items()}

    def _user_query_tx(self):
        with self._tx() as conn:
            timezone = self._timezone(conn).key
        return self.pools.transaction(self.user_key, readonly=True,
                                      timeout_ms=self.USER_QUERY_TIMEOUT_MS, timezone=timezone)

    def run_user_query(self, query: str) -> pd.DataFrame:
        """The query editor's Run: the rows (at most USER_QUERY_ROWS;
        ``df.attrs["truncated"]`` says whether there were more)."""
        text = _user_select(query)
        with self._user_query_tx() as conn:
            # A server-side cursor: only the rows fetched cross over (a query
            # returning millions can't fill this shared process's memory), it
            # takes exactly one query, and it leaves nothing on the pooled
            # connection for the next user to see. Closed with the transaction.
            with conn.cursor(name="user_query") as cur:
                cur.adapters.register_loader("numeric", FloatLoader)
                cur.execute(text)
                columns = [c.name for c in cur.description]
                rows = cur.fetchmany(self.USER_QUERY_ROWS + 1)
        df = pd.DataFrame([tuple(map(_shown, row)) for row in rows[:self.USER_QUERY_ROWS]],
                          columns=columns)
        df.attrs["truncated"] = len(rows) > self.USER_QUERY_ROWS
        return df

    def check_user_query(self, query: str) -> None:
        """Raise if the query would be refused or is invalid — planned
        (EXPLAIN), never run."""
        text = _user_select(query)
        with self._user_query_tx() as conn:
            # prepare=True: the extended protocol, which takes one statement
            # only; then dropped — the pool's next user must not see it.
            try:
                conn.cursor().execute("explain " + text, prepare=True)
            finally:
                if conn.info.transaction_status == TransactionStatus.INTRANS:
                    conn.execute("deallocate all")

    # ── pasted time (the Excel import) ──────────────────────────────────────
    # Rows pasted from a spreadsheet (src/paste_import.py) become ordinary
    # entries — wage and bonus by their date, as every entry — tagged with
    # their import's id, so the whole import can be undone. Customers and
    # projects match by name, ignoring case and extra spaces; the rest are
    # created. An entry already here (same customer, project, day, minutes
    # and comment) is skipped — as often as it is already here, so pasting
    # the same table again adds nothing, while repeats within one paste stay.

    @staticmethod
    def _name_key(name: str) -> str:
        return " ".join(str(name).split()).casefold()

    @classmethod
    def _entry_key(cls, e) -> tuple:
        return (cls._name_key(e.customer), cls._name_key(e.project), _date_key(e.day),
                int((e.hours * 60).quantize(Decimal(1), ROUND_HALF_UP)), e.comment or "")

    def _paste_targets(self, conn) -> tuple[dict, dict, Counter]:
        """(customers by name key → (key, name, enabled), projects by
        (customer key, name key) → (key, name), entry keys already here)."""
        customers = {self._name_key(n): (k, n, enabled) for k, n, enabled in conn.execute(
            "select key_customer, customer_name, is_enabled from customers")}
        projects = {(c, self._name_key(n)): (k, n) for k, c, n in conn.execute(
            "select key_project, fk_customer, project_name from projects")}
        here = Counter(
            (self._name_key(c), self._name_key(p), d, int(m), cm)
            for c, p, d, m, cm in conn.execute(
                """
                select c.customer_name, p.project_name, te.fk_date,
                       round(te.duration_hours * 60), coalesce(te.comment, '')
                from time_entries te
                join projects p on p.key_project = te.fk_project
                join customers c on c.key_customer = p.fk_customer
                where te.deleted_at is null and te.ended_at is not null
                """))
        return customers, projects, here

    def check_pasted_entries(self, entries: list) -> dict:
        """What import_pasted_entries would do, without doing it: per
        customer as pasted — whether it exists (its name here, enabled or
        not), its projects not here yet, and how many of its entries are
        already here."""
        with self._tx() as conn:
            customers, projects, here = self._paste_targets(conn)
        result: dict = {}
        for e in entries:
            existing = customers.get(self._name_key(e.customer))
            info = result.setdefault(e.customer, {
                "name": existing[1] if existing else e.customer, "exists": existing is not None,
                "enabled": existing[2] if existing else True, "new_projects": [], "already_here": 0})
            if (existing is None or (existing[0], self._name_key(e.project)) not in projects) \
                    and e.project not in info["new_projects"]:
                info["new_projects"].append(e.project)
            key = self._entry_key(e)
            if here[key]:
                here[key] -= 1
                info["already_here"] += 1
        return result

    def import_pasted_entries(self, entries: list, rates: dict = None, inactive=()) -> dict:
        """Import `entries` in one transaction. A new customer gets its rate
        from `rates` (by its name as pasted; 0 if missing) from its first
        imported day, and is created disabled when in `inactive`; customers
        here keep their rates and state. The rates of each customer here are
        held (_hold_rates: the user's row, then the customer's) when the
        import first reaches one of its entries, before it adds a project to
        the customer or reads its snapshots, so a bonus or rate write at the
        same time takes turns with the import: one that comes first gives
        the imported entries the rate in force on their days, and one that
        comes second waits and re-prices them. A customer the import creates
        is not held: no other transaction can see it before the import
        commits."""
        from .paste_import import placed

        rates = {self._name_key(k): v for k, v in (rates or {}).items()}
        inactive = {self._name_key(n) for n in inactive}
        first_day: dict = {}
        for e in entries:
            k = self._name_key(e.customer)
            first_day[k] = min(first_day.get(k, e.day), e.day)
        batch = str(uuid.uuid4())
        new_customers, new_projects, rows = [], [], []
        skipped = 0
        with self._tx() as conn:
            tz = self._timezone(conn)
            customers, projects, here = self._paste_targets(conn)
            snapshots: dict = {}
            held: set = set()  # the customers whose rates are held, and those created here
            for e, (start, end) in zip(entries, placed(entries)):
                key = self._entry_key(e)
                if here[key]:
                    here[key] -= 1
                    skipped += 1
                    continue
                ck = self._name_key(e.customer)
                if ck not in customers:
                    enabled = ck not in inactive
                    customer = self._one(
                        conn, "insert into customers (customer_name, is_enabled) values (%s, %s) "
                              "returning key_customer", (e.customer, enabled))
                    conn.execute("insert into customer_wages (fk_customer, wage, valid_from) "
                                 "values (%s, %s, %s)",
                                 (customer, int(round(float(rates.get(ck) or 0))), first_day[ck]))
                    customers[ck] = (customer, e.customer, enabled)
                    held.add(customer)  # unseen by others until this commits: nothing to hold
                    new_customers.append(e.customer)
                customer, customer_name, _ = customers[ck]
                if customer not in held:
                    # Before a project is added to it and its snapshots are read.
                    self._hold_rates(conn, key_customer=customer)
                    held.add(customer)
                pk = (customer, self._name_key(e.project))
                if pk not in projects:
                    projects[pk] = (self._one(
                        conn, "insert into projects (fk_customer, project_name) values (%s, %s) "
                              "returning key_project", (customer, e.project)), e.project)
                    new_projects.append(f"{customer_name} / {e.project}")
                project = projects[pk][0]
                if (project, e.day) not in snapshots:
                    snapshots[project, e.day] = self._snapshots(conn, project, e.day)
                wage, bonus = snapshots[project, e.day]
                started, ended = start.replace(tzinfo=tz), end.replace(tzinfo=tz)
                hours, cost, user_bonus = _money(started, ended, wage or 0, bonus or 0)
                rows.append((project, started, ended, _date_key(start), hours, wage, bonus, cost,
                             user_bonus, e.comment or None, batch))
            if rows:
                with conn.cursor() as cur:
                    cur.executemany(
                        "insert into time_entries (fk_project, started_at, ended_at, fk_date, "
                        "duration_hours, wage_snapshot, bonus_pct_snapshot, cost, user_bonus, "
                        "comment, import_batch) values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
                        rows)
        self.log_engine.info(
            f"Imported {len(rows)} pasted time entries ({skipped} already here); "
            f"new customers: {', '.join(new_customers) or 'none'}")
        return {"import_batch": batch, "entries": len(rows), "skipped": skipped,
                "customers": new_customers, "projects": new_projects}

    def get_imports(self) -> pd.DataFrame:
        """The pasted-time imports, newest first: import_batch, imported_at,
        entries (still there), first_day and last_day (YYYYMMDD), and
        customers: how many it brought time for, its removed entries counted
        (spec next-ui-build-6 D4: "· 1 customer")."""
        return self.fetch_query(
            """
            select te.import_batch::text as import_batch, min(te.created_at) as imported_at,
                   count(*) filter (where te.deleted_at is null) as entries,
                   min(te.fk_date) as first_day, max(te.fk_date) as last_day,
                   count(distinct p.fk_customer) as customers
            from time_entries te
            join projects p on p.key_project = te.fk_project
            where te.import_batch is not null
            group by te.import_batch
            order by imported_at desc
            """)

    def undo_import(self, import_batch: str) -> int:
        """Remove (soft-delete) every entry the import added; the customers
        and projects it created stay. Returns how many entries went."""
        with self._tx() as conn:
            removed = conn.execute(
                "update time_entries set deleted_at = now() "
                "where import_batch = %s and deleted_at is null", (import_batch,)).rowcount
        self.log_engine.info(f"Undid import {import_batch}: {removed} time entries removed")
        return removed

    # ── import (Phase 4) ────────────────────────────────────────────────────
    # Loads data in the export shape (tables of rows with their source keys):
    # a v6 export, or a 5.x file turned into one by src/importer_v5.py. Keys
    # are new — every reference is remapped. Tracker tokens arrive as
    # plaintext (or None) and are encrypted with this server's key. A time
    # entry's import_batch comes along (spec next-ui-build-6 D2), so a
    # restore, or a v6 export's import, lists Excel's earlier imports and can
    # undo them; a file without it (5.x, an older export) imports as before.

    _IMPORT_TABLES = {  # parents first; table → (key, columns written, references)
        "trackers": ("key_tracker", ["tracker_name", "integration_type", "org_url", "pat_token",
                                     "token_expires", "created_at"], {}),
        "customers": ("key_customer", ["customer_name", "currency", "color", "fk_tracker",
                                       "tracker_project", "extra_tracker_projects",
                                       "expected_work_pct", "sort_order",
                                       "is_enabled", "created_at"], {"fk_tracker": "trackers"}),
        "customer_wages": ("key_customer_wage", ["fk_customer", "wage", "valid_from", "valid_to",
                                                 "created_at"], {"fk_customer": "customers"}),
        "projects": ("key_project", ["fk_customer", "project_name", "bk_work_item", "is_enabled",
                                     "sort_order", "created_at"], {"fk_customer": "customers"}),
        "bonuses": ("key_bonus", ["bonus_pct", "valid_from", "valid_to", "created_at",
                                  "deleted_at"], {}),
        "time_entries": ("key_time_entry", ["fk_project", "started_at", "ended_at", "fk_date",
                                            "duration_hours", "wage_snapshot", "bonus_pct_snapshot",
                                            "cost", "user_bonus", "bk_work_item", "comment",
                                            "created_at", "updated_at", "deleted_at",
                                            "import_batch"],
                         {"fk_project": "projects"}),
        "saved_queries": ("key_saved_query", ["query_name", "query_sql", "created_at",
                                              "deleted_at"], {}),
        "work_items": ("key_work_item", ["fk_customer", "bk_work_item", "bk_parent_work_item",
                                         "display_ref", "item_type", "title", "state",
                                         "board_column", "is_done", "assigned_to", "changed_at",
                                         "priority", "description_text", "tracker_project",
                                         "synced_at"],
                       {"fk_customer": "customers"}),
    }
    _NUMERIC = {"duration_hours", "cost", "user_bonus", "bonus_pct_snapshot", "bonus_pct",
                "expected_work_pct"}
    _DATES = {"valid_from", "valid_to", "token_expires"}

    def _import_value(self, column: str, value):
        """An export value (JSON text for money, dates, times) as its column's type."""
        if value is None:
            return [] if column == "extra_tracker_projects" else None
        if column in self._NUMERIC:
            return Decimal(str(value))
        if column in self._DATES:
            return date.fromisoformat(str(value)[:10])
        if column.endswith("_at"):
            stamp = datetime.fromisoformat(str(value))
            if stamp.tzinfo is None:
                raise ValueError(f"{column} {value!r} has no UTC offset")
            return stamp
        if column == "pat_token":
            return encrypt_pat(value, self.db_file, self.log_engine)
        if column == "import_batch":  # Excel's earlier import, its Undo kept
            return uuid.UUID(str(value))
        return value

    @staticmethod
    def _account_is_empty(conn) -> bool:
        """Nothing of the user's but the default saved queries."""
        return not conn.execute(
            """
            select exists (select from customers) or exists (select from trackers)
                or exists (select from bonuses) or exists (select from work_items)
                or exists (select from saved_queries where not is_default)
            """).fetchone()[0]

    def account_is_empty(self) -> bool:
        with self._tx() as conn:
            return self._account_is_empty(conn)

    # The rows a restore or an import compares the account with the file by
    # (spec next-ui-build-6 D2): src/importer.py's export_counts counts a
    # file's the same way.
    ACCOUNT_COUNTED = ("customers", "projects", "time_entries", "trackers", "saved_queries")

    def account_counts(self) -> dict[str, int]:
        """This user's rows by ACCOUNT_COUNTED: every customer, project and
        tracker (disabled ones too), the time entries not deleted, and the
        user's own saved queries not deleted (the defaults left out: an
        import keeps this server's)."""
        with self._tx() as conn:
            row = conn.execute(
                """
                select (select count(*) from customers), (select count(*) from projects),
                       (select count(*) from time_entries where deleted_at is null),
                       (select count(*) from trackers),
                       (select count(*) from saved_queries
                        where deleted_at is null and not is_default)
                """).fetchone()
        return dict(zip(self.ACCOUNT_COUNTED, map(int, row)))

    def import_export(self, data: dict, replace: bool = False) -> dict:
        """Load export-shaped `data` into this user's account in one
        transaction; {table: rows loaded}. Refused unless the account is
        empty — or `replace`, which first deletes all of the user's data.
        Default saved queries are skipped; this server's defaults are
        re-seeded instead. A table this schema no longer has (an older
        export's tasks) is left out."""
        tables = data.get("tables", {})
        loaded = {}
        with self._tx() as conn:
            if replace:
                for table in ("time_entries", "work_items", "customers", "bonuses", "trackers"):
                    conn.execute(f"delete from {table}")
                conn.execute("delete from saved_queries where not is_default")
            elif not self._account_is_empty(conn):
                raise ValueError("This account already has data — import into an empty "
                                 "account, or choose to replace everything")
            keys: dict[str, dict] = {table: {} for table in self._IMPORT_TABLES}
            for table, (key, columns, refs) in self._IMPORT_TABLES.items():
                rows = tables.get(table) or []
                if table == "saved_queries":
                    rows = [r for r in rows if not r.get("is_default")]
                for row in rows:
                    values = {}
                    for column in columns:
                        if column not in row:
                            continue
                        value = row[column]
                        if column in refs and value is not None:
                            value = keys[refs[column]].get(value)
                            if value is None:
                                raise ValueError(f"{table} row {row.get(key)}: {column} "
                                                 "names a row that isn't in the import")
                        values[column] = self._import_value(column, value)
                    names = list(values)
                    new_key = self._one(
                        conn,
                        f"insert into {table} ({', '.join(names)}) "
                        f"values ({', '.join(['%s'] * len(names))}) returning {key}",
                        [values[n] for n in names])
                    keys[table][row.get(key)] = new_key
                loaded[table] = len(rows)
            self._seed_default_queries(conn)
        return loaded

    def import_totals(self) -> pd.DataFrame:
        """Per customer: entries, hours and cost — the "after" side of the
        import report (deleted entries excluded)."""
        return self.fetch_query(
            """
            select customer_name as customer, count(*) as entries,
                   coalesce(sum(duration_hours), 0) as hours, coalesce(sum(cost), 0) as cost
            from v_time_entries
            group by customer_name
            order by customer_name collate "C"
            """)
