"""The API's request and response models (spec next-ui-build-1 B1, B3).

The front end's types are generated from them (src/api/openapi.py writes
frontend/openapi.json). They know nothing of pandas: a route maps the data
layer's frames to these.
"""

from datetime import date
from typing import Annotated, Literal

from pydantic import (
    AfterValidator,
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    NaiveDatetime,
    StringConstraints,
    field_validator,
    model_validator,
)

from ..appearance import Accent
from ..paste_import import MAX_COLUMNS, MAX_ROWS
from ..services.backups import BackupTag


class ApiError(BaseModel):
    """An error answer, FastAPI's shape: {"detail": "..."}."""

    detail: str


class Me(BaseModel):
    """Who the signed-in user is (GET /api/me)."""

    user_key: int = Field(description="The user's key: 1 is the owner")
    is_owner: bool = Field(description="User 1, who sees the owner-only parts (the update badge)")
    timezone: str = Field(description="The user's IANA time zone: calendar time is theirs")
    long_timer_hours: float = Field(
        description="A timer running longer turns red and warns once; 0 = off")
    version: str = Field(description="WorkTimer's version (pyproject's project.version)")
    accent: Accent = Field(
        description="The user's accent colour, by key (spec next-ui-build-5 D6): the app's "
                    "theme; amber unless they picked another")


class UpdateInfo(BaseModel):
    """The owner's update badge (GET /api/update). Everyone else, and the owner
    while nothing newer is on main, gets {"available": false} alone; the owner
    gets {"available": false, "checked": false} when the check failed."""

    available: bool = Field(description="A newer version is on main: the badge shows")
    checked: bool | None = Field(
        None, description="False when the check could not tell (GitHub unreachable, its answer "
                          "unreadable): the owner's update status is unknown. Left out otherwise")
    latest: str | None = Field(None, description="The newer version on main")
    current: str | None = Field(None, description="The version running here")
    whats_new: str | None = Field(
        None, description="Markdown: main's changelog sections newer than the running version; "
                          "empty when main's changelog could not be read")


# ── The Time Tracker (GET /api/time) ────────────────────────────────────────

Span = Literal["Day", "Week", "Month", "Year", "All-Time"]
"""A time span the server turns into dates in the user's zone (spec B4)."""

ViewSpan = Literal["Day", "Week", "Month", "Year", "All-Time", "Custom"]
"""The span a view shows: Custom when the request gave its own dates."""


class TimeProject(BaseModel):
    """A project row on a customer's card."""

    id: int = Field(description="The project's key")
    name: str
    hours: float = Field(
        description="Hours logged in the range, running timers counted up to now, to 2 decimals")
    bonus: float = Field(
        description="The user's bonus in the range, in the customer's currency, to 2 decimals")
    running: bool = Field(description="A timer is running on the project now")


class DisabledProject(BaseModel):
    """One of a customer's disabled projects: the customer ⋮'s "Enable a
    project" lists it (spec next-ui-build-3 C1, decision 43)."""

    id: int = Field(description="The project's key")
    name: str


class TimeCustomer(BaseModel):
    """A customer's card: its enabled projects in the user's order (none for a
    customer without projects)."""

    id: int = Field(description="The customer's key")
    name: str
    currency: str = Field(description="ISO 4217 code: the customer's bonus is in it")
    color: Annotated[str, Field(pattern=r"^#[0-9a-f]{6}$")] | None = Field(
        None, description="The customer's colour, #rrggbb in lower case: its card's dot; "
                          "null without one (no dot)")
    projects: list[TimeProject]
    disabled_projects: list[DisabledProject] = Field(
        default_factory=list,
        description="Its disabled projects, in the user's order: the ⋮'s \"Enable a project\" "
                    "(POST /api/projects/{id}/enable); empty when none")


class TimeView(BaseModel):
    """The Time Tracker for a range: every enabled customer in the user's
    order with its projects' hours and bonus."""

    span: ViewSpan = Field(description="The span asked for, or Custom for dates of its own")
    start: date = Field(description="The range's first day (inclusive), on the user's calendar")
    end: date = Field(description="The range's last day (inclusive), on the user's calendar")
    customers: list[TimeCustomer]


# ── Running timers (GET /api/timers, POST /api/timers/start) ────────────────


class TimerWarning(BaseModel):
    """A warning about a running timer, which the front end shows once per
    browser (spec B5)."""

    id: str = Field(description="long:<entry id> or yesterday:<entry id>: what the browser "
                                "remembers as shown")
    message: str = Field(description="The text to show, as the NiceGUI shell words it")


class RunningTimer(BaseModel):
    """A running timer with its state from timers.check_running_timers, for
    the user's limit and zone (spec B4, B5)."""

    id: int = Field(description="The time entry's key")
    customer_id: int
    customer_name: str
    project_id: int
    project_name: str
    start_epoch: float = Field(
        description="The start in seconds since 1970-01-01 UTC: the front end ticks from it")
    start_local: str = Field(
        description="The start on the user's clock, YYYY-MM-DD HH:MM:SS")
    long: bool = Field(description="Running longer than the user's limit (red)")
    since_yesterday: bool = Field(
        description="Started before today on the user's calendar")
    warnings: list[TimerWarning] = Field(
        description="Every warning due for it (long, since yesterday); the front end shows "
                    "those it has not shown before")


class RunningTimers(BaseModel):
    """The user's running timers (GET /api/timers), by customer and project."""

    timers: list[RunningTimer]


class StartTimer(BaseModel):
    """Start a project's timer (POST /api/timers/start)."""

    project_id: int
    start_time: NaiveDatetime | None = Field(
        None, description="Start from past time: the start on the user's clock, without an "
                          "offset: YYYY-MM-DDTHH:MM[:SS]. It sets the start: the timer starts "
                          "then, not at device_time. Not more than 2 minutes ahead of now "
                          "(else 422). A device_time sent with it is still checked, as for a "
                          "stop: more than 2 minutes ahead of the server is a 422")
    device_time: AwareDatetime | None = Field(
        None, description="When the start happened on the device, ISO 8601 with its offset: "
                          "the timer starts then, unless start_time is given. Not more than 2 "
                          "minutes ahead of the server (else 422), with start_time too. "
                          "Without it and start_time, the timer starts now")
    request_id: str | None = Field(
        None, min_length=1, max_length=100,
        description="An id the device made for this start (crypto.randomUUID()): a repeat "
                    "within 24 hours gets the first answer and changes nothing")


# ── Stopping a timer (POST /api/timers/stop, /discard) ──────────────────────


class ProjectOption(BaseModel):
    """A project a running timer can be logged under when it stops."""

    id: int = Field(description="The project's key")
    name: str


class StopProjects(BaseModel):
    """The stop dialog's project select (GET /api/timers/projects): the
    customer's enabled projects in the user's order, the timer's own too."""

    projects: list[ProjectOption]


class StopTimer(BaseModel):
    """Stop a project's running timer (POST /api/timers/stop)."""

    project_id: int = Field(description="The project the timer runs on")
    comment: str | None = Field(None, description="What work was done: the entry's comment")
    new_project_id: int | None = Field(
        None, description="Log the entry under this project instead: another of the same "
                          "customer's")
    end_time: NaiveDatetime | None = Field(
        None, description="The stop dialog's stop time on the user's clock, without an "
                          "offset: YYYY-MM-DDTHH:MM[:SS]. The timer stops then, whatever "
                          "device_time says. It may lie in the future; not before the "
                          "timer's start")
    device_time: AwareDatetime | None = Field(
        None, description="When the stop happened on the device, ISO 8601 with its offset. "
                          "Not more than 2 minutes ahead of the server. Without it and "
                          "end_time, the timer stops now")
    work_item_id: int | None = Field(
        None, gt=0, description="The tracker work item the entry is for (the dialog's "
                                "Tracker-ID)")
    store_to_tracker: bool = Field(
        False, description="Also post the comment to the work item on the customer's tracker. "
                           "Only with a work_item_id; a tracker that fails keeps the entry")
    request_id: str | None = Field(
        None, min_length=1, max_length=100,
        description="An id the device made for this stop (crypto.randomUUID()): a repeat "
                    "within 24 hours gets the first answer and changes nothing")


class TrackerStored(BaseModel):
    """What the tracker answered when the comment was posted to it."""

    stored: bool = Field(description="The comment is on the work item: a success notification")
    message: str = Field(description="The tracker's message, shown as a notification")


class StoppedEntry(BaseModel):
    """The time entry a stop ended."""

    id: int = Field(description="The time entry's key")
    project_id: int = Field(description="The project it is logged under (after a move)")
    start_local: str = Field(description="The start on the user's clock, YYYY-MM-DD HH:MM:SS")
    end_local: str = Field(description="The stop on the user's clock, YYYY-MM-DD HH:MM:SS")
    hours: float = Field(description="The exact duration in hours")
    tracker: TrackerStored | None = Field(
        None, description="Storing the comment to the tracker, only when the stop asked for "
                          "it: the entry is saved whatever it answered")


class DiscardTimer(BaseModel):
    """Discard a project's running timer (POST /api/timers/discard): the stop
    dialog's Delete."""

    project_id: int = Field(description="The project the timer runs on")
    request_id: str | None = Field(
        None, min_length=1, max_length=100,
        description="An id the device made for this request (crypto.randomUUID()): a repeat "
                    "within 24 hours gets the first answer and changes nothing")


class DiscardedTimer(BaseModel):
    """The running timer a discard deleted."""

    id: int = Field(description="The time entry's key")
    project_id: int


# ── The stop dialog's tracker section (GET /api/tracker/options) ────────────


class TrackerItem(BaseModel):
    """A work item the Tracker-ID list offers."""

    id: int = Field(description="The work item's id on the tracker")
    label: str = Field(description='Its type, id and title: "User Story: 103 - Title"')
    recommended: bool = Field(
        description="The project's default work item or in its subtree: listed first")


class TrackerOptions(BaseModel):
    """The stop dialog's tracker section for a timer on a project: the
    customer's open work items, the project's default work item and its
    subtree first, then newest first."""

    available: bool = Field(
        description="The customer's tracker is connected, or connecting: the dialog shows "
                    "the section. False for a customer without a tracker, and within 60 s "
                    "of a connect that failed; the rest empty")
    syncing: bool = Field(
        description="The tracker is still connecting (no items yet), or the user's first "
                    "sync since it connected still runs (the list holds what was cached "
                    "before it): load the options again")
    projects: list[str] = Field(description="The customer's tracker projects, main first")
    project: str | None = Field(
        description="The tracker project the items are of, when the customer has several "
                    "(the select's value); null for one, whose items are all listed")
    items: list[TrackerItem]
    selected_id: int | None = Field(
        description="The project's default work item when it is listed: preselected")
    default_id: int | None = Field(
        description="The project's default work item, listed or not: the dialog's "
                    "\"Store to tracker\" starts on when there is one")


# ── The tracker sync (GET/POST /api/tracker/sync, spec next-ui-build-5 D7) ──

SyncState = Literal["none", "connecting", "not_connected", "ready"]
"""Where the user's trackers are: no customer uses one, the engine is
connecting, the last start did not connect (the pause after it, when no
start runs; spec next-ui-build-7 D17's Q31), or ready."""


class SyncResult(BaseModel):
    """How the user's last Sync now or Full sync ended, since the server
    started."""

    id: int = Field(
        description="Which of the user's syncs it was: one above the one before it, since the "
                    "server started (the start's result_id). Tells two results apart that "
                    "ended in the same second")
    full: bool = Field(description="A Full sync; false: Sync now")
    ok: bool = Field(
        description="It finished; false when it ended without a status (no connection) or "
                    "with an error")
    message: str = Field(
        description="What to show: that it is done, \"The sync did not finish: see the Log\", "
                    "or the error's text")
    finished_at: AwareDatetime = Field(description="When it ended, in the user's zone")


class SyncStatus(BaseModel):
    """The sync card of Settings → Trackers (GET /api/tracker/sync; a sync
    started answers it with its result's id, SyncStarted)."""

    state: SyncState = Field(
        description="none: no customer of the user's uses a tracker; connecting: the "
                    "trackers are connecting (asking starts them); not_connected: their last "
                    "start did not connect, and for a minute after it none starts (asking "
                    "after that starts them again), unless POST /api/tracker/connect (Try "
                    "again) ends that minute and starts them at once; ready: they can be "
                    "synced")
    running: bool = Field(
        description="A sync is under way, whoever started it: the first one after "
                    "connecting, the hourly and nightly ones, or Sync now. Poll every 2 s "
                    "meanwhile")
    last_sync: AwareDatetime | None = Field(
        description="When the last sync (incremental) ended, in the user's zone; null for none "
                    "since the trackers connected")
    last_full_sync: AwareDatetime | None = Field(
        description="When the last full sync ended, in the user's zone; null for none since "
                    "the trackers connected")
    last_result: SyncResult | None = Field(
        description="How the user's last Sync now or Full sync ended, since the server "
                    "started; null for none")


class SyncStarted(SyncStatus):
    """The answer of a sync started (POST /api/tracker/sync): the status,
    and the id the sync's result gets."""

    result_id: int = Field(
        description="The id of this sync's result: last_result.id once it has ended. A "
                    "last_result with another id is not this sync's")


class StartSync(BaseModel):
    """Start a sync (POST /api/tracker/sync): it runs in the background."""

    full: bool = Field(
        description="Fetch every work item again (Full sync); false: the latest changes only "
                    "(Sync now)")


# ── Projects (GET /api/projects, POST /api/projects, PUT /api/projects/{id}) ─

MAX_WORK_ITEM_ID = 2**63 - 1
"""The largest work item id the database holds (bigint)."""

ProjectName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]
"""A project's name, spaces around it dropped; never empty."""

WorkItemId = Annotated[int, Field(gt=0, le=MAX_WORK_ITEM_ID)]
"""A tracker work item's id (a Git ID): a whole number above 0."""


class Project(BaseModel):
    """One of a customer's projects, enabled or not."""

    id: int = Field(description="The project's key")
    customer_id: int
    name: str
    enabled: bool = Field(
        description="On the Time Tracker. Adding a disabled one's name enables it again")
    work_item_id: int | None = Field(
        description="Its default work item (Git ID), which the stop dialog's Tracker-ID "
                    "preselects; null for none")


class CustomerProjects(BaseModel):
    """A customer's projects (GET /api/projects), enabled or not, in the
    user's order: the names the project form checks as you type."""

    projects: list[Project]


class AddProject(BaseModel):
    """Add a project to a customer (POST /api/projects)."""

    customer_id: int = Field(description="The customer it is for: an enabled one")
    name: ProjectName = Field(
        description="The project's name. A disabled project of the customer by that name is "
                    "enabled again (its own default work item kept); an enabled one's is "
                    "refused")
    work_item_id: WorkItemId | None = Field(
        None, description="Its default work item (Git ID); null or left out for none")
    request_id: str | None = Field(
        None, min_length=1, max_length=100,
        description="An id the device made for this request (crypto.randomUUID()): a repeat "
                    "within 24 hours gets the first answer and changes nothing")


class AddedProject(BaseModel):
    """The project an add made, or enabled again."""

    id: int = Field(description="The project's key")
    enabled_again: bool = Field(
        description="A disabled project of that name was enabled again: none was added")


class UpdateProject(BaseModel):
    """Change a project's name and default work item (PUT /api/projects/{id})."""

    name: ProjectName = Field(
        description="Its name: not another project's of the same customer, enabled or not")
    work_item_id: WorkItemId | None = Field(
        description="Its default work item (Git ID); null clears it")
    request_id: str | None = Field(
        None, min_length=1, max_length=100,
        description="An id the device made for this request (crypto.randomUUID()): a repeat "
                    "within 24 hours gets the first answer and changes nothing")


# ── Disable (POST /api/projects/{id}/disable, /api/customers/{id}/disable) ──


class Disable(BaseModel):
    """Disable a project or a customer: it leaves the Time Tracker, and Add
    project or Add customer can enable it again. Refused while a timer runs
    on the project, or on any of the customer's projects."""

    request_id: str | None = Field(
        None, min_length=1, max_length=100,
        description="An id the device made for this request (crypto.randomUUID()): a repeat "
                    "within 24 hours gets the first answer and changes nothing")


class EnableProject(BaseModel):
    """Enable a disabled project again (POST /api/projects/{id}/enable), its
    default work item and time as they were (spec next-ui-build-3 C1)."""

    request_id: str | None = Field(
        None, min_length=1, max_length=100,
        description="An id the device made for this request (crypto.randomUUID()): a repeat "
                    "within 24 hours gets the first answer and changes nothing")


class CustomerSummary(BaseModel):
    """A customer, enabled or not: its key and name."""

    id: int = Field(description="The customer's key")
    name: str
    enabled: bool = Field(description="On the Time Tracker")


class ListedCustomer(CustomerSummary):
    """A customer as GET /api/customers lists it: also its colour, the
    disabled ones' too (Add customer's disabled rows show it)."""

    color: Annotated[str, Field(pattern=r"^#[0-9a-f]{6}$")] | None = Field(
        description="Its colour, #rrggbb in lower case, as a card's dot (GET /api/time); null "
                    "without one")


# ── Customers (GET/POST /api/customers, GET/PUT /api/customers/{id}) ────────

HexColor = Annotated[
    str, StringConstraints(strip_whitespace=True, to_lower=True, pattern=r"^#[0-9a-fA-F]{6}$")]
"""A colour, #rrggbb (spec C14), kept in lower case."""

CustomerName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]
"""A customer's name, spaces around it dropped; never empty."""

TrackerProjectName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]
"""A tracker project's name, spaces around it dropped; never empty."""

MAX_EXPECTED_WORK_PCT = 999.99
"""The largest expected work % the column holds (numeric(5,2)); NiceGUI's
forms take any from 0 (parity, decision 28)."""

ExpectedWorkPct = Annotated[float, Field(ge=0, le=MAX_EXPECTED_WORK_PCT)]
"""How much of the user's time the customer is expected to take, in percent:
0 to 999.99, kept to 2 decimals."""


def _no_default(field_schema: dict) -> None:
    """A field left out means something of its own: its schema shows no
    default, which would say that leaving it out is sending null."""
    field_schema.pop("default", None)

MAX_WAGE = 2**31 - 1
"""The largest hourly rate the database holds (integer)."""

Wage = Annotated[int, Field(ge=0, le=MAX_WAGE)]
"""An hourly rate in the customer's currency: a whole number, 0 or more."""


class Customers(BaseModel):
    """Every customer of the user's, enabled or not, in the user's order
    (GET /api/customers): the names the customer form checks as you type."""

    customers: list[ListedCustomer]


class RatePeriod(BaseModel):
    """A period of a customer's hourly rate."""

    valid_from: date = Field(description="Its first day")
    valid_to: date | None = Field(description="Its last day; null while it is in force")
    wage: int = Field(description="The hourly rate, in the customer's currency")


class CustomerDetails(BaseModel):
    """A customer as the customer form shows it (GET /api/customers/{id})."""

    id: int = Field(description="The customer's key")
    name: str
    enabled: bool = Field(description="On the Time Tracker")
    color: Annotated[str, Field(pattern=r"^#[0-9a-f]{6}$")] | None = Field(
        description="Its colour, #rrggbb in lower case; null without one")
    expected_work_pct: float | None = Field(
        description="How much of the user's time it is expected to take, in percent")
    currency: str = Field(description="ISO 4217 code: its rates and money are in it. It "
                                      "never changes here")
    tracker: str | None = Field(description="The name of its tracker; null for none")
    tracker_project: str | None = Field(description="Its main tracker project")
    extra_tracker_projects: list[str] = Field(
        description="The tracker projects it links beyond the main one (Azure DevOps)")
    rates: list[RatePeriod] = Field(description="Its rate periods, oldest first")


class AddCustomer(BaseModel):
    """Add a customer (POST /api/customers): a new one is in SEK."""

    name: CustomerName = Field(
        description="Its name: no other customer's, enabled or not. A disabled one's is "
                    "enabled again through POST /api/customers/{id}/enable instead")
    color: HexColor | None = Field(None, description="Its colour, #rrggbb; null for none")
    expected_work_pct: ExpectedWorkPct | None = Field(
        None, description="How much of the user's time it is expected to take, in percent")
    wage: Wage = Field(description="Its hourly rate in SEK")
    valid_from: date = Field(description="The rate's first day, on the user's calendar")
    tracker: str | None = Field(None, description="The name of one of the user's trackers; "
                                                  "null for none")
    tracker_project: TrackerProjectName | None = Field(
        None, description="Its main tracker project, kept only with a tracker")
    extra_tracker_projects: list[TrackerProjectName] = Field(
        [], description="The tracker projects linked beyond the main one (Azure DevOps and the "
                        "Demo tracker), kept only with a tracker, each once and without the main "
                        "one")
    request_id: str | None = Field(
        None, min_length=1, max_length=100,
        description="An id the device made for this request (crypto.randomUUID()): a repeat "
                    "within 24 hours gets the first answer and changes nothing")


class RateChange(BaseModel):
    """An hourly rate from a day until the next change after it, back-dated or
    not: the time entries dated in that span are re-priced at it."""

    wage: Wage = Field(description="The hourly rate, in the customer's currency")
    valid_from: date = Field(description="Its first day, on the user's calendar")


class RatePlan(BaseModel):
    """What an hourly rate from a day re-prices: the preview's answer (POST
    /api/customers/{id}/rate-preview, nothing changed), or what a removal did
    (POST /api/customers/{id}/rates/remove)."""

    currency: str = Field(description="ISO 4217 code: the customer's, the rates' and costs'")
    wage: int = Field(description="The hourly rate from valid_from")
    valid_from: date = Field(description="Its first day")
    before: list[RatePeriod] = Field(description="The rate periods before the change, oldest "
                                                 "first")
    after: list[RatePeriod] = Field(
        description="The rate periods after it, oldest first: the same as before when it is "
                    "already the rate from then")
    entries: int = Field(
        description="The finished time entries re-priced: those dated where the rate changes. "
                    "A running timer takes the new rate and is priced at it when it stops")
    first_day: date | None = Field(description="The first re-priced entry's date")
    last_day: date | None = Field(description="The last re-priced entry's date")
    cost_before: float = Field(description="The re-priced entries' cost before, to 2 decimals")
    cost_after: float = Field(description="Their cost after, to 2 decimals")


class RemoveRate(BaseModel):
    """Remove a rate change (POST /api/customers/{id}/rates/remove): the
    earlier period's rate applies from its day, its entries re-priced."""

    valid_from: date = Field(
        description="The first day of the rate period to remove: not the first period's, "
                    "which has no earlier rate")
    request_id: str | None = Field(
        None, min_length=1, max_length=100,
        description="An id the device made for this request (crypto.randomUUID()): a repeat "
                    "within 24 hours gets the first answer and changes nothing")


class UpdateCustomer(BaseModel):
    """Change a customer's name and settings (PUT /api/customers/{id}): each
    as given, null clearing it, the colour as it is when left out, and with
    `rate` its hourly rate from a day. The currency stays as it is."""

    name: CustomerName = Field(description="Its name: no other customer's, enabled or not")
    color: HexColor | None = Field(
        None, json_schema_extra=_no_default,
        description="Its colour, #rrggbb; null for none. Left out, it stays as stored, also a "
                    "colour that is not #rrggbb (which GET shows as null)")
    expected_work_pct: ExpectedWorkPct | None = Field(
        description="How much of the user's time it is expected to take, in percent; null "
                    "for none")
    tracker: str | None = Field(description="The name of one of the user's trackers; null "
                                            "for none")
    tracker_project: TrackerProjectName | None = Field(
        description="Its main tracker project; null for none. Kept only with a tracker")
    extra_tracker_projects: list[TrackerProjectName] = Field(
        description="The tracker projects it links beyond the main one (Azure DevOps and the "
                    "Demo tracker), kept only with a tracker, each once and without the main "
                    "one")
    rate: RateChange | None = Field(
        None, description="A new hourly rate from a day, saved with the rest in one "
                          "transaction, as the preview showed it; null or left out: the rates "
                          "stay as they are")
    request_id: str | None = Field(
        None, min_length=1, max_length=100,
        description="An id the device made for this request (crypto.randomUUID()): a repeat "
                    "within 24 hours gets the first answer and changes nothing")


class EnableCustomer(BaseModel):
    """Enable a disabled customer again (POST /api/customers/{id}/enable),
    with its projects, settings and rates as they were."""

    request_id: str | None = Field(
        None, min_length=1, max_length=100,
        description="An id the device made for this request (crypto.randomUUID()): a repeat "
                    "within 24 hours gets the first answer and changes nothing")


class SavedCustomer(BaseModel):
    """A customer an add, an update or an enable saved."""

    id: int = Field(description="The customer's key")
    name: str
    enabled: bool = Field(description="On the Time Tracker")
    tracker_restarts: bool = Field(
        description="The change touched the user's tracker connection, which restarts in "
                    "the background: the notification says so")


class UpdatedCustomer(SavedCustomer):
    """A customer an update saved, and what its rate change re-priced."""

    entries_repriced: int = Field(
        description="The finished time entries its rate change re-priced: the notification "
                    "says so; 0 without a rate change")


# ── Trackers (/api/trackers, spec next-ui-build-3 C1, C3, C6, C9) ───────────
# A token goes in only to be encrypted and stored (decision 40): no model the
# API answers has a token field.

TrackerType = Literal["devops", "jira", "demo"]
"""A tracker's type: Azure DevOps, Jira Cloud, or the Demo tracker (local work and tests)."""

NewTrackerType = Literal["devops", "jira"]
"""The types a tracker is added as: the Demo tracker is only seeded (spec C7)."""

TrackerName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]
"""A tracker's name, spaces around it dropped; never empty."""

FormText = Annotated[str, StringConstraints(strip_whitespace=True)]
"""A form's text, spaces around it dropped: an address, an email or a token."""


class Tracker(BaseModel):
    """One of the user's trackers: what the customer form's Tracker offers and
    the Trackers drawer lists. Never its token: only whether one is stored."""

    name: str
    type: TrackerType
    address: str | None = Field(
        description="The Azure DevOps organisation or the Jira site; null when none is stored")
    has_token: bool = Field(
        description="A token is stored that this server can read: false for one a backup "
                    "restored without its key holds, which is pasted again")
    token_expires: date | None = Field(description="The token's expiry date; null for none")
    customers: list[str] = Field(
        description="The user's enabled customers on it, in the Time Tracker's order")
    disabled_customers: list[str] = Field(
        description="The user's disabled customers on it, in the Time Tracker's order: a "
                    "delete takes it off them too")
    email: str | None = Field(
        description="Jira: the account email, as stored with its API token; null for the "
                    "other types or without one")


class Trackers(BaseModel):
    """The user's trackers by name (GET /api/trackers)."""

    trackers: list[Tracker]


class AddTracker(BaseModel):
    """Add a tracker (POST /api/trackers): Azure DevOps with its organisation
    and personal access token, or Jira with its site, account email and API
    token. The token is stored encrypted and never answered."""

    name: TrackerName = Field(description="Its name: no other tracker's of the user's")
    type: NewTrackerType = Field(description="Azure DevOps or Jira; it never changes after")
    address: FormText | None = Field(
        None, description="The Azure DevOps organisation or the Jira site: needed")
    email: FormText | None = Field(None, description="Jira: the account email, needed")
    token: FormText | None = Field(
        None, description="The personal access token (Azure DevOps) or API token (Jira): needed")
    token_expires: date | None = Field(None, description="The token's expiry date; null for none")
    request_id: str | None = Field(
        None, min_length=1, max_length=100,
        description="An id the device made for this request (crypto.randomUUID()): a repeat "
                    "within 24 hours gets the first answer and changes nothing")


class UpdateTracker(BaseModel):
    """Change a tracker (PUT /api/trackers/{name}): its name, address, token
    and expiry. Its type stays as it is; the Demo tracker's name and expiry
    are all that change."""

    name: TrackerName = Field(description="Its name: another renames it, to no other "
                                          "tracker's of the user's")
    address: FormText | None = Field(
        None, description="The Azure DevOps organisation or the Jira site: needed for those")
    email: FormText | None = Field(
        None, description="Jira: the account email; empty or left out keeps the stored one")
    token: FormText | None = Field(
        None, description="A new token; empty or left out keeps the stored one")
    token_expires: date | None = Field(
        description="The token's expiry date; null clears it")
    request_id: str | None = Field(
        None, min_length=1, max_length=100,
        description="An id the device made for this request (crypto.randomUUID()): a repeat "
                    "within 24 hours gets the first answer and changes nothing")


class DeleteTracker(BaseModel):
    """Delete a tracker (POST /api/trackers/{name}/delete): its customers
    keep their projects and time, without a tracker."""

    request_id: str | None = Field(
        None, min_length=1, max_length=100,
        description="An id the device made for this request (crypto.randomUUID()): a repeat "
                    "within 24 hours gets the first answer and changes nothing")


class DeletedTracker(BaseModel):
    """A tracker a delete removed."""

    name: str
    customers: list[str] = Field(
        description="The customers it was taken off, enabled or not: none has a tracker now")


class ConnectionTest(BaseModel):
    """Test connection (POST /api/trackers/test): the tracker form's values,
    tried without saving anything. With `stored`, that tracker's stored token,
    Jira email and address fill the fields left empty, when it is of the same
    type and the address typed is its own or empty: a stored token is only
    ever sent where it came from."""

    type: TrackerType = Field(description="The form's type")
    address: FormText | None = Field(
        None, description="The Azure DevOps organisation or the Jira site")
    email: FormText | None = Field(None, description="Jira: the account email")
    token: FormText | None = Field(None, description="The token typed; empty: the stored one")
    stored: str | None = Field(
        None, description="The tracker whose stored credentials fill the empty fields (the "
                          "update form's, by its saved name); null for a new one")


class ConnectionResult(BaseModel):
    """What Test connection found; nothing was saved."""

    ok: bool = Field(description="The tracker answered and listed its projects")
    message: str = Field(
        description="The projects it lists, or why it did not connect (the tracker's own "
                    "message, never the token)")


class TrackerProjects(BaseModel):
    """The tracker projects the customer form offers for a tracker (GET
    /api/trackers/{name}/projects). Never waits for a connection: without a
    ready one, the projects the user's customers on it use."""

    projects: list[str]
    live: bool = Field(
        description="The projects a ready connection to the tracker lists; false: the "
                    "tracker projects (and more tracker projects) the user's customers on "
                    "it use")


# ── The bonus (/api/bonus, spec next-ui-build-3 C1, C2; decision 42) ────────

BonusPercent = Annotated[float, Field(ge=0, le=100)]
"""A bonus in percent of what the user bills: 0 to 100, kept to 2 decimals."""


class BonusPeriod(BaseModel):
    """A period of the user's bonus. A day outside every period has none."""

    valid_from: date = Field(description="Its first day")
    valid_to: date | None = Field(description="Its last day; null while it is in force")
    percent: float = Field(description="The bonus in percent of what the user bills, to 2 "
                                       "decimals")


class CurrentBonus(BaseModel):
    """The user's bonus today: the period that covers today on their calendar,
    the bonus a timer started today takes."""

    percent: float = Field(description="In percent, to 2 decimals")
    valid_from: date = Field(description="The day it started")


class Bonus(BaseModel):
    """The user's bonus and its history (GET /api/bonus)."""

    current: CurrentBonus | None = Field(
        description="The period that covers today on the user's calendar, the bonus a timer "
                    "started today takes; null when none does (no bonus yet, the last period "
                    "has ended, or the first starts later)")
    periods: list[BonusPeriod] = Field(
        description="Every period, newest first: one starting after today comes before "
                    "today's")


class BonusChange(BaseModel):
    """A bonus from a day on, back-dated or not: the finished entries dated from
    then whose bonus it changes are re-priced from their own hourly rate."""

    percent: BonusPercent = Field(description="The new bonus, in percent")
    valid_from: date = Field(
        description="Its first day, on the user's calendar: after the latest period's start "
                    "(any day with no bonus yet)")


class SaveBonus(BonusChange):
    """Change the bonus (POST /api/bonus): the open period ends the day before."""

    request_id: str | None = Field(
        None, min_length=1, max_length=100,
        description="An id the device made for this request (crypto.randomUUID()): a repeat "
                    "within 24 hours gets the first answer and changes nothing")


class BonusAmount(BaseModel):
    """The re-priced entries' bonus in one currency: money is never totalled
    across currencies."""

    currency: str = Field(description="ISO 4217 code: the entries' customers'")
    entries: int = Field(description="The finished entries re-priced in it")
    before: float = Field(description="Their bonus before, to 2 decimals")
    after: float = Field(description="Their bonus after, to 2 decimals")


class BonusPlan(BaseModel):
    """What a bonus change re-prices: the preview's answer (POST
    /api/bonus/preview, nothing changed), or what a change (POST /api/bonus)
    or a removal (POST /api/bonus/remove) did."""

    percent: float = Field(
        description="The bonus from valid_from on, in percent; for a removal the earlier "
                    "period's, which takes the removed one's days")
    valid_from: date = Field(description="Its first day")
    before: list[BonusPeriod] = Field(description="The bonus periods before, newest first")
    after: list[BonusPeriod] = Field(description="The bonus periods after, newest first")
    entries: int = Field(
        description="The finished time entries re-priced: those dated where the bonus "
                    "changes. A running timer takes the new bonus and is priced at it when it "
                    "stops")
    first_day: date | None = Field(description="The first re-priced entry's date")
    last_day: date | None = Field(description="The last re-priced entry's date")
    amounts: list[BonusAmount] = Field(
        description="The re-priced entries' bonus before and after, per currency, in currency "
                    "order; empty when none is re-priced")


class RemoveBonus(BaseModel):
    """Remove a bonus change (POST /api/bonus/remove): the period before it
    takes its days, its entries re-priced."""

    valid_from: date = Field(
        description="The first day of the period to remove: not the first period's, which "
                    "has no earlier bonus")
    request_id: str | None = Field(
        None, min_length=1, max_length=100,
        description="An id the device made for this request (crypto.randomUUID()): a repeat "
                    "within 24 hours gets the first answer and changes nothing")


# ── Time entries (/api/entries, /api/projects/{id}/entries) ─────────────────


class AddEntry(BaseModel):
    """Add a finished time entry to a project (POST /api/entries): Add time
    entry. No overlap check: an entry may overlap others, as today."""

    project_id: int = Field(description="The project it is for: an enabled one")
    start: NaiveDatetime = Field(
        description="Its start on the user's clock, without an offset: YYYY-MM-DDTHH:MM[:SS]. "
                    "The entry belongs to its day, and takes that day's rate and bonus")
    end: NaiveDatetime = Field(
        description="Its end on the user's clock, without an offset: YYYY-MM-DDTHH:MM[:SS]. "
                    "Not before the start; a later day is fine")
    comment: str | None = Field(None, description="What work was done: the entry's comment")
    work_item_id: WorkItemId | None = Field(
        None, description="The tracker work item the entry is for (the form's Tracker-ID, or "
                          "its Work item without a tracker connection)")
    store_to_tracker: bool = Field(
        False, description="Also post the comment to the work item on the customer's tracker. "
                           "Only with a work_item_id; a tracker that fails keeps the entry")
    request_id: str | None = Field(
        None, min_length=1, max_length=100,
        description="An id the device made for this request (crypto.randomUUID()): a repeat "
                    "within 24 hours gets the first answer and changes nothing")


class TimeEntry(BaseModel):
    """A finished time entry."""

    id: int = Field(description="The time entry's key")
    project_id: int = Field(description="The project it is logged under")
    start_local: str = Field(description="Its start on the user's clock, YYYY-MM-DD HH:MM:SS")
    end_local: str = Field(description="Its end on the user's clock, YYYY-MM-DD HH:MM:SS")
    hours: float = Field(description="The exact duration in hours")
    comment: str | None = Field(description="What work was done; null for no comment")
    work_item_id: int | None = Field(
        description="The tracker work item it is for; null for none")


class AddedEntry(TimeEntry):
    """The time entry an add saved, and what the tracker answered."""

    tracker: TrackerStored | None = Field(
        None, description="Storing the comment to the tracker, only when the add asked for it: "
                          "the entry is saved whatever it answered")


class ProjectEntries(BaseModel):
    """A project's finished entries in a range (GET /api/projects/{id}/entries),
    newest first: Manage entries' list."""

    entries: list[TimeEntry]


class EditEntry(BaseModel):
    """Change a finished entry's times and comment (PUT /api/entries/{id}):
    Manage entries' Edit. Its project and work item stay as they are."""

    start: NaiveDatetime = Field(
        description="Its start on the user's clock, without an offset: YYYY-MM-DDTHH:MM[:SS]. "
                    "On another day, the entry belongs to that day and takes its rate and "
                    "bonus")
    end: NaiveDatetime = Field(
        description="Its end on the user's clock, without an offset: YYYY-MM-DDTHH:MM[:SS]. "
                    "Not before the start; a later day is fine")
    comment: str | None = Field(
        None, description="What work was done: the entry's comment; null or empty for none")
    request_id: str | None = Field(
        None, min_length=1, max_length=100,
        description="An id the device made for this request (crypto.randomUUID()): a repeat "
                    "within 24 hours gets the first answer and changes nothing")


class DeleteEntry(BaseModel):
    """Delete a finished entry (POST /api/entries/{id}/delete): Manage
    entries' Delete. A running timer's entry is the stop dialog's to discard."""

    request_id: str | None = Field(
        None, min_length=1, max_length=100,
        description="An id the device made for this request (crypto.randomUUID()): a repeat "
                    "within 24 hours gets the first answer and changes nothing")


class DeletedEntry(BaseModel):
    """The finished entry a delete deleted."""

    id: int = Field(description="The time entry's key")
    project_id: int = Field(description="The project it was logged under")


# ── Edit order (GET /api/customers/{id}/usage, PUT /api/order) ──────────────


class ProjectUsage(BaseModel):
    """The time logged on one of a customer's projects lately."""

    project_id: int = Field(description="The project's key")
    hours: float = Field(
        description="Hours logged on it in the last 60 days on the user's calendar, a running "
                    "timer counted up to now")


class CustomerUsage(BaseModel):
    """What "Sort by use (60 days)" sorts a card's projects by (GET
    /api/customers/{id}/usage): the customer's projects with time logged in
    the last 60 days. A project not listed has none."""

    customer_id: int = Field(description="The customer's key")
    projects: list[ProjectUsage]


def _each_once(ids: list[int]) -> list[int]:
    """The keys, refused when one is listed twice."""
    if len(set(ids)) != len(ids):
        raise ValueError("Each key once: a key is listed twice")
    return ids


class SaveOrder(BaseModel):
    """Every position of Edit order (PUT /api/order), saved at once: the
    customers in the order their cards show, and each customer's projects in
    the order its card lists them. Every key must be the user's, and each
    project its customer's."""

    customers: list[int] = Field(
        description="The customers' keys in the cards' order, the first card's first")
    projects: dict[int, list[int]] = Field(
        default_factory=dict,
        description="Per customer's key, its projects' keys in the card's order, the top row's "
                    "first. A customer left out keeps its projects' order")
    request_id: str | None = Field(
        None, min_length=1, max_length=100,
        description="An id the device made for this request (crypto.randomUUID()): a repeat "
                    "within 24 hours gets the first answer and changes nothing")

    @field_validator("customers")
    @classmethod
    def _customers_once(cls, customers: list[int]) -> list[int]:
        return _each_once(customers)

    @field_validator("projects")
    @classmethod
    def _projects_once(cls, projects: dict[int, list[int]]) -> dict[int, list[int]]:
        _each_once([project for ids in projects.values() for project in ids])
        return projects


class SavedOrder(BaseModel):
    """The order Edit order saved."""

    customers: list[int] = Field(description="The customers' keys in their saved order")
    projects: dict[int, list[int]] = Field(
        description="Per customer's key, its projects' keys in their saved order")


# ── Reports (GET /api/reports, spec next-ui-build-4 D1–D5, D7) ──────────────

ReportPeriod = Literal["day", "week", "month", "year", "custom"]
"""A report's period on the user's calendar; custom takes dates of its own."""

ReportStep = Literal["day", "week", "month"]
"""What one column of Hours over time spans (D5)."""

MAX_CUSTOMER_KEY = 2**31 - 1
"""A customer's key is a Postgres integer."""

CustomerKey = Annotated[int, Field(gt=0, le=MAX_CUSTOMER_KEY)]
"""A customer's key, as ProjectKey: 1 to 2^31 - 1, so a key past Postgres'
integer range is a 422, never the database's error."""


class ReportLabel(BaseModel):
    """What the page names the range by."""

    period: ReportPeriod
    first_day: date = Field(description="The period's first day: the range's start")


class ReportRange(BaseModel):
    """The report's range and the range it is compared with, days inclusive,
    on the user's calendar."""

    start: date
    end: date = Field(description="Today for a current period: it runs to date")
    prev_start: date = Field(description="The comparison range's first day")
    prev_end: date = Field(
        description="The comparison range's last day: for a current period the same elapsed "
                    "span of the one before, for a past one the whole one before, for a custom "
                    "range as many days just before it")
    today: date = Field(description="Today on the user's calendar")
    current: bool = Field(description="The range runs to today")
    label: ReportLabel


class ReportCustomer(BaseModel):
    """A customer the selector offers (enabled), or a disabled one with time
    in the range, which the report counts."""

    id: int = Field(description="The customer's key")
    name: str
    color: Annotated[str, Field(pattern=r"^#[0-9a-f]{6}$")] | None = Field(
        description="Its colour, #rrggbb in lower case; null without one")
    currency: str = Field(description="ISO 4217 code: its amounts are in it")
    expected_work_pct: float | None = Field(
        description="Its share of a full-time target in percent; null without one")
    enabled: bool = Field(description="The selector offers it")


class ReportAmount(BaseModel):
    """Money in one currency: never totalled across currencies."""

    currency: str = Field(description="ISO 4217 code")
    amount: float = Field(description="To 2 decimals")


class ReportFigure(BaseModel):
    value: float
    delta: float | None = Field(
        description="The percent change against the comparison range; null when that had none")


class ReportCount(BaseModel):
    value: int
    delta: float | None = Field(
        description="The percent change against the comparison range; null when that had none")


class ReportMoney(BaseModel):
    values: list[ReportAmount] = Field(
        description="Per currency, by its code: each currency with entries in the range")
    delta: float | None = Field(
        description="The percent change against the comparison range; null unless the two "
                    "ranges together have one currency, or when the comparison had none")


class ReportTotals(BaseModel):
    """The tiles' figures, running timers counted up to now."""

    hours: ReportFigure
    entries: ReportCount
    active_days: ReportCount = Field(description="The days with entries")
    amounts: ReportMoney = Field(
        description="The completed entries' cost, plus each running timer's hours so far at "
                    "its own rate")
    bonus: ReportMoney = Field(
        description="The completed entries' bonus, plus each running timer's hours so far "
                    "× its rate × its bonus")


class ReportTarget(BaseModel):
    """The range's target: hours_per_day × workdays × percent / 100."""

    hours_per_day: float = Field(description="Time settings' target hours per day")
    percent: float = Field(
        description="The selected customers' expected work % summed (all enabled customers' "
                    "when none is selected); time settings' target percent when none has one")
    workdays: int = Field(description="Monday to Friday in the range")
    hours: float


class ReportDay(BaseModel):
    """A day of the range, an empty one too."""

    date: date
    workday: bool = Field(description="Monday to Friday")
    hours: dict[int, float] = Field(
        description="Hours per customer id, for the customers with entries that day")


class ReportBucket(BaseModel):
    """One column of Hours over time, cut to the range."""

    start: date
    end: date
    whole: bool = Field(
        description="A full week or month inside the range that ended before today; a day "
                    "column, a day before today")
    hours: dict[int, float] = Field(description="Hours per customer id")


class ReportOverTime(BaseModel):
    step: ReportStep = Field(
        description="Per day up to 62 days, per ISO week (Monday to Sunday) up to 183, else "
                    "per month")
    buckets: list[ReportBucket] = Field(
        description="Every column of the range in order, empty ones too: with step day every "
                    "day, of which the chart draws those with time")


class ReportProject(BaseModel):
    id: int = Field(description="The project's key")
    name: str
    hours: float
    amount: float = Field(description="In its customer's currency, to 2 decimals")


class ReportBreakdownCustomer(BaseModel):
    """A customer with entries in the range, and its projects with entries:
    every one the tiles count, hours of 0 or below too (a timer started
    ahead of now), so the tiles add up to the breakdown."""

    id: int = Field(description="The customer's key")
    name: str
    currency: str = Field(description="ISO 4217 code: its amounts are in it")
    hours: float
    amount: float = Field(description="Its projects' amounts summed, to 2 decimals")
    projects: list[ReportProject] = Field(description="Most hours first")


class ReportWorkItem(BaseModel):
    """A work item's hours for one customer."""

    id: int = Field(description="The work item's id on the tracker")
    label: str = Field(
        description="\"<ref> - <title>\" from the tracker cache; the id alone when the item "
                    "isn't cached")
    customer_id: int
    hours: float


class Report(BaseModel):
    """Everything the Reports page shows for one range and choice of
    customers (GET /api/reports)."""

    range: ReportRange
    customers: list[ReportCustomer] = Field(
        description="Every enabled customer and each disabled one with time in the range, by "
                    "name")
    totals: ReportTotals
    target: ReportTarget
    days: list[ReportDay] = Field(description="Every day of the range, oldest first")
    over_time: ReportOverTime
    breakdown: list[ReportBreakdownCustomer] = Field(description="Most hours first")
    work_items: list[ReportWorkItem] = Field(
        description="The top 10 by hours, most first; untagged time left out")


# ── Exports (/api/exports/tree, /excel and /pdf; spec next-ui-build-4 D1) ───


def _a_month(month: str) -> str:
    """The month, refused unless it has a first day (year 0 has none)."""
    date.fromisoformat(f"{month}-01")
    return month


ExportMonth = Annotated[str, StringConstraints(pattern=r"^\d{4}-(0[1-9]|1[0-2])$"),
                        AfterValidator(_a_month)]
"""A month on the user's calendar, YYYY-MM."""

MAX_PROJECT_KEY = 2**31 - 1
"""A project's key is a Postgres integer."""

ProjectKey = Annotated[int, Field(gt=0, le=MAX_PROJECT_KEY)]


class ExportMonthOption(BaseModel):
    """A month the Export drawer's Month select offers."""

    value: str = Field(description="The month, YYYY-MM")
    label: str = Field(description="Its name, \"November 2026\"")


class ExportProject(BaseModel):
    """A project with time in the month: a checkbox of the drawer."""

    id: int = Field(description="The project's key")
    name: str
    hours: float = Field(description="Its finished entries' hours dated in the month")


class ExportCustomer(BaseModel):
    """A customer with time in the month, a disabled one too."""

    id: int = Field(description="The customer's key")
    name: str
    currency: str = Field(description="ISO 4217 code: its files' amounts are in it")
    projects: list[ExportProject] = Field(
        description="Its projects with time in the month, in the user's order")


class ExportTree(BaseModel):
    """The Export drawer's months, and one month's customers and projects
    (GET /api/exports/tree). A running timer has no amount yet, so only
    finished entries count; a deleted one never does."""

    months: list[ExportMonthOption] = Field(
        description="The current month back to the first entry's, at least to last month, "
                    "newest first")
    month: str = Field(description="The month answered, YYYY-MM: last month when none was "
                                   "asked for")
    customers: list[ExportCustomer] = Field(
        description="The customers with time in the month, in the user's order; empty when "
                    "it has none")


class ExportFile(BaseModel):
    """The month and the ticked projects to export (POST /api/exports/excel,
    POST /api/exports/pdf)."""

    month: ExportMonth = Field(description="The month, YYYY-MM, on the user's calendar")
    project_ids: list[ProjectKey] = Field(
        description="The ticked projects' keys; 422 \"Tick at least one project\" when empty")


# ── General settings (/api/settings, spec next-ui-build-5 D1–D3, D5, D6) ────

MAX_TARGET_HOURS_PER_DAY = 24
"""The most hours a day's target can be (the mockup's bounds)."""

MAX_TARGET_PERCENT = 1000
"""The largest target %, of a full workday's hours."""

MAX_LONG_TIMER_HOURS = 24
"""The longest a timer may run before it warns."""


class GeneralSettings(BaseModel):
    """Settings → General: the user's time zone, time settings and accent
    (GET /api/settings/general, and every write's answer)."""

    timezone: str = Field(description="The user's IANA time zone: calendar time is theirs")
    timezones: list[str] = Field(
        description="The zones the user can pick, in the data layer's order")
    target_hours_per_day: float = Field(
        description="The hours of a full workday's target; 0 = no target")
    target_percent: float = Field(
        description="The target's percent of those hours when no customer has an expected "
                    "work %; 0 = no target")
    long_timer_hours: float = Field(
        description="A timer running longer turns red and warns once; 0 = off")
    accent: Accent = Field(description="The user's accent colour, by key: amber by default")


class SaveTimezone(BaseModel):
    """The user's time zone (PUT /api/settings/timezone): one of
    GeneralSettings.timezones, else 422 "Unknown time zone"."""

    timezone: str = Field(description="An IANA name, such as Europe/Stockholm")


class SaveTimeSettings(BaseModel):
    """The user's time settings (PUT /api/settings/time), all three: saved into
    their time_settings.yml, its other keys (the rounding, the currency) kept."""

    target_hours_per_day: float = Field(
        ge=0, le=MAX_TARGET_HOURS_PER_DAY,
        description="The hours of a full workday's target, 0 to 24; 0 = no target")
    target_percent: float = Field(
        ge=0, le=MAX_TARGET_PERCENT,
        description="The target's percent of those hours when no customer has an expected "
                    "work %, 0 to 1000; 0 = no target")
    long_timer_hours: float = Field(
        ge=0, le=MAX_LONG_TIMER_HOURS,
        description="A timer running longer turns red and warns once, 0 to 24; 0 = off")


class SaveAccent(BaseModel):
    """The user's accent colour (PUT /api/settings/accent)."""

    accent: Accent = Field(description="One of the seven accents, by key")


# ── The log (GET /api/log, spec next-ui-build-5 D8) ─────────────────────────


class LogLine(BaseModel):
    """One of the user's log lines."""

    seq: int = Field(description="The line's number: rises across the server, never repeats "
                                 "while it runs")
    time: AwareDatetime = Field(description="When it was logged, in the user's zone")
    level: str = Field(description="The logging level's name: DEBUG, INFO, WARNING, ERROR or "
                                   "CRITICAL")
    source: str = Field(description="Where it comes from: the logger's name, such as AppCore, "
                                    "DevOps or Database")
    message: str


class LogLines(BaseModel):
    """The user's log lines after a seq (GET /api/log)."""

    lines: list[LogLine] = Field(description="The lines after `after`, oldest first")
    last: int = Field(
        description="The newest seq the server keeps for the user; 0 for none. Below the "
                    "`after` asked with, the server restarted: ask again from 0")
    boot: str = Field(
        description="An id the server drew when it started: the same in every answer while "
                    "it runs, another after a restart. Not the last answer's: the server "
                    "restarted, ask again from 0")


# ── Help (GET /api/help/docs, /docs/{key} and /about; next-ui-build-5 D9) ───


class HelpDoc(BaseModel):
    """One of the docs Settings → Help lists (config_ui.yml's info_page)."""

    key: str = Field(description="The doc's key, as in /api/help/docs/{key}: info is the Guide")
    label: str = Field(description="Its name in the list")


class HelpDocText(HelpDoc):
    """A doc and its text (GET /api/help/docs/{key})."""

    markdown: str = Field(description="The doc's Markdown, from docs/ as written")


class About(BaseModel):
    """Settings → Help's About (GET /api/help/about)."""

    version: str = Field(description="WorkTimer's version (pyproject's project.version)")
    bug_url: str = Field(description="GitHub's new-issue page for a bug, prefilled with the "
                                     "version")
    feature_url: str = Field(description="GitHub's new-issue page for a feature request, "
                                         "prefilled with the version")


# ── Data: the backups (/api/data/backups, spec next-ui-build-6 D1) ──────────


class Backup(BaseModel):
    """One of the user's backups (GET /api/data/backups; POST answers the new
    one's)."""

    name: str = Field(
        description="The file's name, as in /api/data/backups/{name}: "
                    "worktimer_YYYY-MM-DD_HHMMSS.json.gz, with _before-import or "
                    "_before-restore before .json.gz for one taken before a replace. The "
                    "stamp is the server's clock")
    created: AwareDatetime = Field(description="When the file was written, in the user's zone")
    tag: BackupTag | None = Field(
        description="before-import or before-restore: taken before an import or a restore "
                    "replaced the account's data; null for any other backup")
    size: int = Field(description="The file's size in bytes")


# ── Data: restore (/api/data/backups/{name}/restore, spec next-ui-build-6 D2) ─


class DataCounts(BaseModel):
    """An account's rows, or a file's as the account will hold them, by the
    five the Restore and Import dialogs compare (PgDatabase.account_counts,
    importer.export_counts)."""

    customers: int = Field(description="Every customer, disabled ones too")
    projects: int = Field(description="Every project, disabled ones too")
    time_entries: int = Field(description="The time entries, deleted ones left out")
    trackers: int
    saved_queries: int = Field(
        description="The user's own saved queries: the defaults and deleted ones left out")


class RestorePreview(BaseModel):
    """What restoring a backup would do (GET /api/data/backups/{name}/restore):
    the account now beside the backup. Nothing is written."""

    now: DataCounts = Field(description="The account now")
    backup: DataCounts = Field(description="The backup, as the account will hold it")
    running: int = Field(
        description="The backup's timers with no end: each runs again from its start")
    notes: list[str] = Field(
        description="What the restore leaves out or cannot bring back (tracker tokens this "
                    "server cannot read, an older backup's tasks)")
    problems: list[str] = Field(
        description="What stops the restore: POST answers 409 while there are any")


class Restored(BaseModel):
    """A restore that is done (POST /api/data/backups/{name}/restore)."""

    counts: DataCounts = Field(description="The account after the restore")
    before_restore: Backup = Field(
        description="The before-restore backup of what the account held, taken first")


class RestoreRefused(ApiError):
    """A restore or import that was not run (409): another one is running,
    the backup cannot be read, or it has problems."""

    problems: list[str] | None = Field(
        None, description="The backup's problems, when they refused it; left out otherwise")


# ── Data: the account import (/api/data/import, spec next-ui-build-6 D3) ────

ImportKind = Literal["5.x database", "5.x data folder (zip)", "v6 export"]
"""What an uploaded file is (importer.prepare)."""


class ImportPreview(BaseModel):
    """The file waiting in the user's upload slot, checked (POST
    /api/data/import): nothing is written until confirm."""

    kind: ImportKind = Field(
        description="A WorkTimer 5.x database, a zip of a 5.x install's data folder, or a "
                    "WorkTimer backup (v6 export)")
    file: DataCounts = Field(description="The file, as the account will hold it once imported")
    now: DataCounts = Field(description="The account now")
    note_files: int = Field(
        description="The notes (.md) a zip brings, written beside the user's own (earlier ones "
                    "are kept aside); 0 for any other file")
    settings_files: int = Field(
        description="The settings files a zip brings (earlier ones are kept aside); 0 for any "
                    "other file")
    notes: list[str] = Field(
        description="What the import leaves out or cannot bring (tracker tokens this server "
                    "cannot read, to-do tasks, entries without a project)")
    problems: list[str] = Field(
        description="What stops the import, to fix in 5.x: confirm answers 409 while there "
                    "are any")
    account_empty: bool = Field(
        description="The account holds nothing to replace: confirm needs no `replace` and "
                    "takes no backup")
    expires: AwareDatetime = Field(
        description="When the file stops waiting, in the user's zone (30 minutes after the "
                    "upload): confirm then answers 410")


class ConfirmImport(BaseModel):
    """Import the waiting file (POST /api/data/import/confirm)."""

    replace: bool = Field(
        False, description="Replace everything in this account: needed when it has data, "
                           "which is saved as a before-import backup first")


class ImportedCustomer(BaseModel):
    """One customer's numbers before and after the import (importer.report)."""

    customer: str | None = Field(description="The customer; null for entries without one")
    entries_before: int = Field(description="Its time entries in the file")
    entries_after: int = Field(description="Its time entries in the account after the import")
    hours_before: float
    hours_after: float
    cost_before: float
    cost_after: float
    match: bool = Field(
        description="Entries, hours (to 0.0001 h per entry) and cost (to the öre) agree")


class AccountImported(BaseModel):
    """An import that is done (POST /api/data/import/confirm): the upload slot
    is empty again."""

    customers: list[ImportedCustomer] = Field(
        description="Per customer, before and after, by name")
    matched: bool = Field(description="Every customer's numbers match")
    counts: DataCounts = Field(description="The account after the import")
    note_files: int = Field(description="The zip's notes written; 0 for any other file")
    settings_files: int = Field(description="The zip's settings files written; 0 for any other "
                                            "file")
    before_import: Backup | None = Field(
        description="The before-import backup of what the account held, taken first; null "
                    "for an import into an empty account")
    warning: str | None = Field(
        None, description="The data is imported, but writing the zip's notes and settings "
                          "failed: \"The data is imported, but its notes and settings failed: "
                          "<error>\"; null otherwise")


# ── Data: the Excel paste import (/api/data/paste, spec next-ui-build-6 D4) ──

PasteColumn = Literal["date", "customer", "project", "hours", "start", "end", "comment", "ignore"]
"""What a pasted column holds (src/paste_import.py's FIELDS), or ignore: left
out."""

PasteCustomerStatus = Literal["new", "here", "here_disabled"]
"""A pasted customer: not here yet (the import creates it), here, or here and
disabled."""

MAX_PASTE_CHARS = 5_000_000
"""The longest paste the API reads (ticket 18): longer gets Pydantic's 422
before anything is parsed."""

MAX_PASTE_CUSTOMERS = MAX_ROWS
"""ImportPaste's `customers`, `inactive` and `rates` at most: a paste of
MAX_ROWS rows names no more customers than that."""


class CheckPaste(BaseModel):
    """A time report pasted from Excel, and how to read it (POST
    /api/data/paste/check). The server reads the text every time: nothing
    from an earlier check is kept or trusted."""

    text: str = Field(
        max_length=MAX_PASTE_CHARS,
        description="The pasted cells: tab-separated rows, as Excel and Google Sheets copy "
                    "them; at most 5 000 000 characters, else the validation's 422. A paste "
                    "that can't be read gets 422 with its message: more than 20 000 rows "
                    "(\"More than 20 000 rows — import them in parts\"), more than 100 "
                    "columns with something in them (\"More than 100 columns — paste only the "
                    "time report's columns\"), a cell over csv's 131 072 characters, as an "
                    "unclosed quote makes one (\"A cell is too long — check for a stray \" in "
                    "the paste\"), or a lone carriage return (\"The paste can't be read — copy "
                    "the cells from Excel again\")")
    header: bool | None = Field(
        None, description="The first row is a header; null: guessed from the paste")
    columns: list[PasteColumn] | None = Field(
        None, max_length=MAX_COLUMNS,
        description="What each column holds, one per column of the paste (else 422), each "
                    "field in one column at most, at most 100; null: guessed from the headers "
                    "and the cells")

    @field_validator("columns")
    @classmethod
    def _each_field_once(cls, columns: list[str] | None) -> list[str] | None:
        twice = sorted({c for c in columns or [] if c != "ignore" and columns.count(c) > 1})
        if twice:
            raise ValueError(f"Choose each field for one column only: {', '.join(twice)}")
        return columns


class PastePreview(BaseModel):
    """The paste's first rows, as read: one cell per column."""

    header_row: list[str] | None = Field(
        description="The header row's cells; null without a header")
    rows: list[list[str]] = Field(
        description="The first 5 rows under the header (from the top without one)")
    more: int = Field(description="How many rows the paste has after those")


class PasteProblem(BaseModel):
    """Something in the paste to fix in Excel before it can be imported."""

    row: int = Field(
        description="The row in the paste, the header row counted (1-based); 0 for the whole "
                    "paste, such as a field no column is chosen for")
    message: str = Field(description="What is wrong, such as \"“32/13” is not a date\"")


class PasteProject(BaseModel):
    """One of a pasted customer's projects."""

    name: str = Field(description="As pasted; General for rows without a project")
    new: bool = Field(description="Not here yet: the import creates it")


class PasteCustomer(BaseModel):
    """One customer in the paste, as the import would bring it."""

    name: str = Field(
        description="The customer: its name here when it is here (names match ignoring case "
                    "and extra spaces), else as pasted. ImportPaste's `customers`, `rates` and "
                    "`inactive` name it so")
    status: PasteCustomerStatus = Field(
        description="new: the import creates it; here; here_disabled: here and disabled")
    entries: int = Field(description="Its rows with time, those already here included")
    hours: float = Field(description="Their hours, to 2 decimals")
    first: date = Field(description="Its first pasted day")
    last: date = Field(description="Its last pasted day")
    projects: list[PasteProject] = Field(
        description="Its projects in the paste, in the order they first appear")
    already_here: int = Field(
        description="Its entries already here (the same day, project, minutes and comment, "
                    "as often as here): the import skips them")
    needs_rate: bool = Field(
        description="A new customer: its hourly rate is asked for (ImportPaste's `rates`), "
                    "from its first imported day. A customer here keeps its own rates")
    active: bool = Field(
        description="Active after the import, as it starts: a new customer when its last day "
                    "is within 90 days of today on the user's calendar (untick it with "
                    "`inactive`); a customer here keeps its state, enabled or not")


class PasteChecked(BaseModel):
    """What importing the paste would do (POST /api/data/paste/check).
    Nothing is written."""

    header: bool = Field(description="The first row is a header: as asked, or guessed")
    columns: list[PasteColumn] = Field(
        description="What each column holds, one per column: as asked, or guessed; empty for "
                    "an empty paste")
    preview: PastePreview
    problems: list[PasteProblem] = Field(
        description="The first 15 problems, in the paste's order: the import answers 409 "
                    "while there are any")
    problems_total: int = Field(description="How many problems there are in all")
    customers: list[PasteCustomer] = Field(
        description="Each customer in the paste, in the order they first appear")
    to_import: int = Field(
        description="The entries an import of every customer would add: those already here "
                    "left out")
    already_here: int = Field(description="The entries already here: skipped")
    without_time: int = Field(description="The rows without time (empty or 0 hours): skipped")


class ImportPaste(CheckPaste):
    """Import the paste's ticked customers (POST /api/data/paste/import). The
    paste is read and checked again, as for a check."""

    customers: list[str] = Field(
        max_length=MAX_PASTE_CUSTOMERS,
        description="The ticked customers, by name as the check gives them (case and extra "
                    "spaces aside): only their entries are imported. At most 20 000")
    rates: dict[str, Wage] = Field(
        default_factory=dict, max_length=MAX_PASTE_CUSTOMERS,
        description="A new customer's hourly rate, by name, from its first imported day; 0 for "
                    "one left out. A customer here keeps its rates. At most 20 000")
    inactive: list[str] = Field(
        default_factory=list, max_length=MAX_PASTE_CUSTOMERS,
        description="The new customers to create disabled (Active unticked), by name: their "
                    "time still counts in Reports. A customer here keeps its state. At most "
                    "20 000")


class PasteImported(BaseModel):
    """An import that is done (POST /api/data/paste/import): what NiceGUI's
    toast says."""

    batch: str = Field(description="The import's id, as Earlier imports list it")
    imported: int = Field(description="The time entries added")
    already_here: int = Field(description="The ticked customers' entries already here: skipped")
    without_time: int = Field(description="The paste's rows without time: skipped")
    customers: list[str] = Field(description="The customers the import created, by name")


class PasteRefused(ApiError):
    """A paste import that was not run (409): another import or restore is
    running, the paste has problems, or nothing is left to import."""

    problems: list[PasteProblem] | None = Field(
        None, description="The first 15 problems, when they refused it; left out otherwise")
    problems_total: int | None = Field(
        None, description="How many problems there are in all, with `problems`")


class EarlierImport(BaseModel):
    """One of the user's earlier Excel imports (GET /api/data/paste/imports)."""

    batch: str = Field(description="The import's id, as in /api/data/paste/imports/{batch}/undo")
    imported: AwareDatetime = Field(description="When it was made, in the user's zone")
    entries: int = Field(description="Its time entries still here: 0 once it is undone")
    first: date = Field(description="Its first day")
    last: date = Field(description="Its last day")
    customers: int = Field(description="The customers it brought time for")
    undone: bool = Field(description="None of its entries is left: Undo removed them")


class ImportUndone(BaseModel):
    """An Excel import that is undone (POST
    /api/data/paste/imports/{batch}/undo): its entries are removed, the
    customers and projects it created stay."""

    removed: int = Field(description="The time entries removed")


# ── The Board (GET /api/board, /api/board/items, /api/board/tree; next-ui-build-7 D8) ─
# From src/board_data.py's answers, the plain module NiceGUI's Board draws too,
# and the tree from src/work_tree.py's, behind NiceGUI's Hierarchy as well.


class BoardTab(BaseModel):
    """One Board tab: a customer, or one of a customer's several tracker
    projects, with its tracker and its types."""

    key: str = Field(
        description="The tab's key, as GET /api/board/items takes it (tab=): the customer, or "
                    "\"Customer · Project\" for a customer with several tracker projects")
    label: str = Field(description="What the tab reads: its key, as NiceGUI's tab")
    customer_id: int = Field(description="The customer's key")
    customer: str = Field(description="The customer's name")
    project: str | None = Field(
        description="Its tracker project; null for a customer with one, whose tab is the customer")
    color: Annotated[str, Field(pattern=r"^#[0-9a-f]{6}$")] | None = Field(
        description="The customer's colour, #rrggbb in lower case: the tab's dot; null without "
                    "one (no dot)")
    tracker: str | None = Field(
        description="The name of the customer's tracker (its row under Settings › Trackers), "
                    "which the not-connected banner and the refusals name; null when the "
                    "customer has none any more")
    kind: TrackerType | None = Field(
        description="That tracker's type (\"Open in Azure DevOps / Jira / Demo\"); null when "
                    "the customer has none any more")
    connected: bool = Field(
        description="The customer's tracker is connected. False: the tab shows the items of "
                    "its last sync, read-only, under the not-connected banner")
    last_sync: AwareDatetime | None = Field(
        description="When a sync last wrote any of the customer's cached items (a sync that "
                    "found no changes writes none, so it is never later than the last sync), "
                    "in the user's zone; null with nothing cached")
    types: list[str] = Field(
        description="Its work-item types, leaf first with the task level first: the type chips")
    preferred_type: str = Field(
        description="The type it opens on: its working level's (User Story, Issue, Story)")
    moves_state: list[str] = Field(
        description="The task level's types: their columns are their states, and a move "
                    "changes the state. Any other type's move changes the board column. Empty "
                    "for a tracker without a task level (Jira)")


class BoardTabs(BaseModel):
    """The Board's tabs (GET /api/board): where the user's trackers are, the
    tabs and the combined board's levels."""

    state: SyncState = Field(
        description="As GET /api/tracker/sync says it: none: no customer of the user's uses a "
                    "tracker; connecting: the trackers are connecting (asking starts them), "
                    "with no tabs yet; not_connected: their last start did not connect, and "
                    "for a minute after it none starts, with no tabs; ready: the tabs are "
                    "listed")
    syncing: bool = Field(
        description="The first sync since the trackers connected runs and nothing is cached "
                    "yet: the Board says Syncing… until it ends")
    tabs: list[BoardTab] = Field(
        description="The tabs by customer name, a customer's tracker projects main first: one "
                    "per customer with cached items, or per tracker project where it has "
                    "several; the user's own customers only. Empty unless ready")
    combined_levels: list[str] = Field(
        description="The combined board's level chips, root → leaf (Epics, Features, Working "
                    "items, Tasks), as GET /api/board/items takes them (level=). Empty unless "
                    "ready")


class BoardParent(BaseModel):
    """A card's parent, among its own customer's cached items."""

    id: int = Field(description="The parent's work-item id, in the card's customer's tracker")
    type: str = Field(description="Its work-item type")
    title: str = Field(description="Its title")


class BoardChild(BaseModel):
    """One of a card's open children: not started or in progress (never
    Resolved)."""

    id: int = Field(description="The child's work-item id, in the card's customer's tracker")
    type: str = Field(description="Its work-item type")
    title: str = Field(description="Its title")
    state: str = Field(description="Its state")


class BoardChildLevel(BaseModel):
    """The level below a card's type in its own tracker project."""

    name: str = Field(description="The level's name: the children line's word (\"3 Tasks\")")
    type: str = Field(description="The level's default type (Task, Sub-task)")


class BoardCard(BaseModel):
    """One work item on the board, matched by its customer + id: ids repeat
    across customers."""

    customer_id: int = Field(description="Its customer's key")
    customer: str = Field(description="Its customer's name")
    project: str | None = Field(
        description="Its tracker project; null for an item cached without one (Jira's)")
    board: str = Field(
        description="Its board's label, as its tab reads: the customer, or \"Customer · "
                    "Project\" (the combined board's card line)")
    id: int = Field(description="Its work-item id in its customer's tracker")
    type: str = Field(description="Its work-item type")
    title: str = Field(description="Its title (Jira's: the key first, \"HELP-118 …\")")
    state: str = Field(description="Its state (Jira: its status)")
    column: str | None = Field(
        description="Its board column; null without one (the task level, whose columns are "
                    "the states)")
    done_half: bool = Field(
        description="It sits in its split column's Done half: \"✓ Done\" on the card")
    priority: int | None = Field(
        description="Its priority, 1 the highest; null without one (no dot)")
    assignee: str | None = Field(description="Who it is assigned to; null for nobody")
    parent: BoardParent | None = Field(
        description="Its parent among its customer's cached items; null without one")
    children: list[BoardChild] = Field(
        description="Its open children among its customer's cached items, by id")
    child_level: BoardChildLevel | None = Field(
        description="The level below its type in its own tracker project; null on the lowest")
    changed: AwareDatetime | None = Field(
        None, description="When it last changed, as WorkTimer's copy has it, in the user's "
                          "zone: \"Recently completed\" ends each row with it. Always sent; "
                          "null when the copy has none")


class MovedCard(BoardCard):
    """A moved card (POST /api/work-items/{customer_id}/{item_id}/move): the
    card as WorkTimer's copy has it now, and a note when the copy did not
    take the whole move."""

    note: str | None = Field(
        None, description="The tracker moved it, but WorkTimer's copy did not take the whole "
                          "move (not written, or the state without its board column), so this "
                          "card still shows some of where it was: the move's message, \"#<id>: "
                          "<from> → <to> (… follows at the next sync)\", for a warning toast in "
                          "place of the moved one. Always sent; null when the copy took the "
                          "whole move")


class BoardColumn(BaseModel):
    """One column of a board, with its cards."""

    name: str = Field(
        description="The column's name: a board column, a state on the task level, or To do / "
                    "In progress (and Done, with Incl. done and a search) on the combined board")
    split: bool = Field(
        description="The tracker splits it into a Doing and a Done half: \"Doing · Done\" "
                    "under its name")
    cards: list[BoardCard] = Field(description="Its cards, in the cache's order")


class BoardDoneZone(BaseModel):
    """A board's Done zone: its drop target and its recently completed items.
    It is never searched."""

    column: str | None = Field(
        description="The board's Done column, where its done items sit (on the combined "
                    "board: Done); null when the board has none: \"No Done column found for "
                    "this board\"")
    count: int = Field(
        description="The board's done items of the type (on the combined board: the level's)")
    recent: list[BoardCard] = Field(
        description="The 10 most recently changed of them, newest first: \"Recently completed\"")


class BoardItems(BaseModel):
    """One tab's board for a type, or the combined board on a level (GET
    /api/board/items): its columns with the cards the search finds, and its
    Done zone."""

    state: SyncState = Field(
        description="As GET /api/board's: ready, or none / connecting / not_connected with "
                    "no columns and an empty Done zone")
    columns: list[BoardColumn] = Field(
        description="The columns in board order, the Done column only with Incl. done and a "
                    "search")
    done: BoardDoneZone = Field(description="The Done zone")


class BoardProgress(BaseModel):
    """An upper-level item's "N of M done": the working-level items of its
    whole subtree, by level (not by the names Epic and Feature), every state
    counted, shown or not, Removed left out."""

    done: int = Field(description="How many of them are done")
    total: int = Field(description="How many there are; may be 0 (\"0 of 0 done\")")


class BoardTreeTasks(BaseModel):
    """A working item's tasks, folded under it (\"2 tasks\")."""

    count: int = Field(description="How many are shown; may be 0")
    rows: list["BoardTreeRow"] = Field(
        description="Their rows in tree order, one level deeper than the item")


class BoardTreeRow(BaseModel):
    """One work item of a tab's tree, in its customer's tracker project."""

    id: int = Field(description="Its work-item id in the tab's customer's tracker")
    type: str = Field(description="Its work-item type")
    title: str = Field(description="Its title (Jira's: the key first, \"HELP-118 …\")")
    depth: int = Field(
        description="How far it is indented: 0 for a root (also an item whose parent is not "
                    "shown, and the focused item); a task one deeper than its working item")
    parent_id: int | None = Field(
        description="Its parent as the tracker says, also when that parent is not shown; "
                    "null without one")
    column: str | None = Field(
        description="Its board column, the chip's colour; null without one (tasks: \"No "
                    "column\")")
    done: bool = Field(
        description="It is done, by the Board's one Done rule (shown only with closed)")
    done_half: bool = Field(
        description="It sits in its split column's Done half; never on a tracker without a "
                    "process (Jira)")
    assignee: str | None = Field(description="Who it is assigned to; null for nobody")
    progress: BoardProgress | None = Field(
        description="On a level above the working one: \"N of M done\"; else null")
    tasks: BoardTreeTasks | None = Field(
        description="On a working item when its tracker has a task level: its tasks, folded; "
                    "null elsewhere and on a tracker without one (Jira's Sub-tasks are rows)")


class BoardFocusOption(BaseModel):
    """One of the Focus choices: an item above the working level."""

    id: int = Field(description="The item's id, as GET /api/board/tree takes it (focus=)")
    label: str = Field(description="What the choice reads: \"<type> #<id>: <title>\"")


class BoardTree(BaseModel):
    """One tab's Hierarchy (GET /api/board/tree): its tree as indented rows,
    the Focus choices and the board columns in view."""

    state: SyncState = Field(
        description="As GET /api/board's: ready, or none / connecting / not_connected with "
                    "no rows, no Focus choices and no columns")
    rows: list[BoardTreeRow] = Field(
        description="The rows in tree order: the focused item's subtree, or the whole tree; "
                    "done and removed items only with closed")
    focus_options: list[BoardFocusOption] = Field(
        description="Focus, after \"Whole tree\": every shown item above the working level, "
                    "root level first, then by id")
    default_focus: int | None = Field(
        description="The item the tree opens focused on, without a focus asked for: the "
                    "first root-level item by id when the whole tree has over 60 rows (folded "
                    "tasks not counted); null: it opens whole")
    columns: list[str] = Field(
        description="The board columns of the rows in view and their tasks that are not "
                    "done, sorted: one colour each (the BOARD COLUMN legend)")


BoardTreeTasks.model_rebuild()


# ── One work item (/api/work-items/{customer_id}/{item_id}; next-ui-build-7 D8) ─
# From src/work_items.py's answers, the plain module NiceGUI's update dialog
# and Board moves go through too.

MAX_WORK_ITEM_ID = 2**63 - 1
"""The largest work-item id a path takes (a bigint)."""

MAX_FIELD_CHARS = 255
"""The longest state, board column or assignee an update takes."""

MAX_DESCRIPTION_CHARS = 1_000_000
"""The longest description an update takes."""

MAX_COMMENT_CHARS = 10_000
"""The longest comment a post takes."""

UpdateKey = Literal["state", "column", "assignee", "priority", "description"]
"""A field an update sends (work_items.UPDATE_KEYS)."""

MoveCategory = Literal["Proposed", "InProgress", "Completed"]
"""A combined board's column, by its state category (process.PROPOSED,
IN_PROGRESS, COMPLETED): To do, In progress, and the Done zone."""


class WorkItemDetail(BaseModel):
    """One work item for the update drawer (GET /api/work-items/{customer_id}/
    {item_id}): the tracker's live values where it answered, else the cached
    ones, and what each field offers."""

    customer_id: int = Field(description="Its customer's key")
    customer: str = Field(description="Its customer's name")
    project: str | None = Field(
        description="Its tracker project; null for an item cached without one (Jira's)")
    id: int = Field(description="Its work-item id in its customer's tracker")
    type: str = Field(description="Its work-item type")
    title: str = Field(description="Its title (Jira's: the key first, \"HELP-118 …\")")
    parent: BoardParent | None = Field(
        description="Its parent among its customer's cached items; null without one")
    state: str = Field(description="Its state (Jira: its status)")
    column: str | None = Field(
        description="Its board column (Jira: its status); null without one (the task level)")
    done_half: bool = Field(
        description="It sits in its split column's Done half: \"In the Done half of "
                    "<column>\". An update that does not change the column keeps it there")
    assignee: str | None = Field(
        description="Who it is assigned to, as the tracker takes it back (Azure: the "
                    "uniqueName, as the contacts list holds them); null for nobody")
    priority: int | None = Field(description="Its priority, 1 the highest; null without one")
    description: str = Field(description="Its description as markdown; \"\" for none")
    tracker: str | None = Field(
        description="The name of its customer's tracker (its row under Settings › Trackers), "
                    "which the refusals name; null when the customer has none any more")
    kind: TrackerType | None = Field(
        description="That tracker's type (\"Open in Azure DevOps / Jira / Demo\"); null when "
                    "the customer has none any more")
    connected: bool = Field(
        description="Its customer's tracker is connected. False: the values are the last "
                    "sync's, the drawer is read-only, and saves and comments are refused")
    branches: bool = Field(
        description="Its tracker makes git branches linked to an item (Azure Repos, the Demo "
                    "Webshop; not Jira or the Demo Helpdesk, though the Demo's kind is one): "
                    "\"Create branch\" shows (GET and POST …/branches). False while it is not "
                    "connected, as the drawer is read-only then")
    message: str | None = Field(
        description="Why the values are the last sync's: \"Not connected to <tracker>\", or "
                    "the tracker's error when reading it failed; null when they are live")
    state_options: list[str] = Field(
        description="The states of its type in its own tracker project (Jira: its statuses), "
                    "its own among them; not connected: its own alone")
    column_options: list[str] = Field(
        description="The board columns it can move to, as the Board shows its tab (then its "
                    "Done column), its own among them; empty on the task level, whose states "
                    "are its columns, and where the status is the column (Jira)")
    assignee_options: list[str] = Field(
        description="Assigned To's choices besides Unassigned: its customer's assignees and "
                    "default from the user's contacts list (else the default's), then the "
                    "current assignee")


class UpdateWorkItem(BaseModel):
    """An update of one work item (PATCH /api/work-items/{customer_id}/
    {item_id}): only the keys present are sent to the tracker, in one call
    (the column last, as a move). A key left out, or null, leaves its field."""

    model_config = ConfigDict(extra="forbid")

    state: str | None = Field(
        None, min_length=1, max_length=MAX_FIELD_CHARS,
        description="The new state (Jira: a status, moved to as a workflow transition)")
    column: str | None = Field(
        None, min_length=1, max_length=MAX_FIELD_CHARS,
        description="The board column to move it to: one of column_options. It takes it "
                    "out of a split column's Done half")
    assignee: str | None = Field(
        None, max_length=MAX_FIELD_CHARS,
        description="Who to assign it to; \"\" unassigns it")
    priority: int | None = Field(None, ge=1, le=4, description="Its priority, 1 the highest")
    description: str | None = Field(
        None, max_length=MAX_DESCRIPTION_CHARS,
        description="Its description as markdown; \"\" empties it")


class WorkItemUpdated(BaseModel):
    """What an update saved, and the item as it is now."""

    sent: list[UpdateKey] = Field(
        description="The fields the tracker accepted, in the update's order, the column "
                    "last; empty when nothing was to be sent")
    warning: str | None = Field(
        description="The tracker saved the fields but not all of it, in its words (Jira's "
                    "refused transition: \"Updated work item N — The workflow allows no move "
                    "from …\"): an orange toast; null otherwise")
    message: str = Field(
        description="What to show: \"#<id> updated: State, Priority\" (the fields by their "
                    "labels), \"#<id>: nothing to update\", or the warning")
    item: WorkItemDetail = Field(description="The item as its tracker holds it now")


class MoveWorkItem(BaseModel):
    """A card's move (POST /api/work-items/{customer_id}/{item_id}/move):
    a column on a tab, or a category on the combined board; exactly one."""

    model_config = ConfigDict(extra="forbid")

    column: str | None = Field(
        None, min_length=1, max_length=MAX_FIELD_CHARS,
        description="A tab's column to move it to: its board column, or its state on the "
                    "task level")
    category: MoveCategory | None = Field(
        None, description="On the combined board, the column it is dropped in by its state "
                          "category: the item gets that category's first state for its type")

    @model_validator(mode="after")
    def _one_target(self):
        if (self.column is None) == (self.category is None):
            raise ValueError("Give a column or a category, not both")
        return self


class WorkItemComment(BaseModel):
    """One comment on a work item, as its tracker holds it."""

    author: str | None = Field(
        description="Who wrote it, as the tracker names them; null when it names nobody")
    created: AwareDatetime | None = Field(
        description="When it was written, in the user's zone; null when the tracker gives no "
                    "time")
    text: str = Field(
        description="Its text as markdown (HTML converted, as NiceGUI's dialog shows it): "
                    "render it without raw HTML")


class AddComment(BaseModel):
    """A comment to post (POST /api/work-items/{customer_id}/{item_id}/
    comments)."""

    text: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1,
                                           max_length=MAX_COMMENT_CHARS)] = Field(
        description="The comment, at most 10,000 characters; not empty (spaces around it "
                    "dropped)")


# ── Work-item images (/api/work-item-images; next-ui-build-8 D9) ─────────────
# From src/work_item_images.py, the plain module NiceGUI's image endpoints use
# too.

MAX_IMAGE_NAME_CHARS = 255
"""The longest file name an image upload takes."""

MAX_ATTACHMENT_URL_CHARS = 4096
"""The longest attachment URL the proxy takes."""


class ImageUploaded(BaseModel):
    """An image taken for a description (POST /api/work-item-images)."""

    url: str = Field(
        description="What to put in the description as ![image](<url>): the tracker's "
                    "attachment URL, or for a staged image (an add on Jira) "
                    "/api/work-item-images/staged/<token>, which the create swaps for the "
                    "tracker's once the item exists")


# ── Branches (/api/work-items/{customer_id}/{item_id}/branches; next-ui-build-8 D8) ─
# From src/work_item_branches.py, the plain module the add's branch uses too.


class GitRepository(BaseModel):
    """A git repository a branch can be made in (Azure Repos)."""

    id: str = Field(description="Its id in the tracker: what a branch's create names it by")
    name: str = Field(description="Its name")
    default_branch: str = Field(
        description="Its default branch: Source branch's preset, following the repository")
    branches: list[str] = Field(
        description="Source branch's choices: its branches, the default first; the default "
                    "alone where none could be listed")


class WorkItemBranches(BaseModel):
    """What a branch for one work item can be made of (GET /api/work-items/
    {customer_id}/{item_id}/branches)."""

    repositories: list[GitRepository] = Field(
        description="The repositories of the item's project, the one named like the project "
                    "first; empty when none were found (message says why)")
    suggested: str = Field(
        description="Branch name's preset: the tracker's branch template for the item's type "
                    "among the form defaults, filled in, else <type>/<id>-<title as a slug>")
    message: str | None = Field(
        description="Why there are no repositories: \"No repositories found — the token may "
                    "lack Code (Read & Write) scope\"; null when there are")


BranchName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1,
                                              max_length=MAX_FIELD_CHARS)]
"""A branch's name (spaces around it dropped)."""


class CreateBranch(BaseModel):
    """A branch to make for a work item (POST /api/work-items/{customer_id}/
    {item_id}/branches), from the tip of its source branch, linked to it."""

    model_config = ConfigDict(extra="forbid")

    repository: str = Field(
        min_length=1, max_length=MAX_FIELD_CHARS,
        description="The repository's id: one of the item's project's (GET …/branches)")
    name: BranchName = Field(
        description="The new branch's name, at most 255 characters (a \"/\" at either end "
                    "dropped, as the tracker drops it)")
    source: BranchName = Field(
        description="The branch it is made from, at its latest commit; one the repository has "
                    "not is the tracker's refusal (409)")


class BranchCreated(BaseModel):
    """A branch made (POST …/branches): it exists in the repository."""

    name: str = Field(description="The branch's name, as made: \"Branch <name> made in <repo>\"")
    repository: str = Field(description="The repository's name")
    warning: str | None = Field(
        description="The branch was made but not linked to the item, in the tracker's words "
                    "(\"Branch '<name>' created, but linking it to #<id> failed: …\"): a "
                    "warning to show; null when it is linked")
    message: str = Field(description="The tracker's words for what it did")


# ── Adding a work item (/api/work-items/new, POST /api/work-items; next-ui-build-8 D7) ─
# From src/work_item_add.py, the plain module NiceGUI's add dialog creates
# through too.

MAX_TITLE_CHARS = 255
"""The longest title an add takes (Azure DevOps' and Jira's own limit)."""

MAX_TAGS = 100
"""The most tags an add takes."""


class NewWorkItemCustomer(BaseModel):
    """A customer the add form offers: one of the user's enabled customers
    whose own tracker is connected, with or without cached items."""

    customer_id: int = Field(description="The customer's key")
    customer: str = Field(description="The customer's name")
    color: Annotated[str, Field(pattern=r"^#[0-9a-f]{6}$")] | None = Field(
        description="The customer's colour, #rrggbb in lower case: its badge; null without one")
    tracker: str | None = Field(
        description="The name of the customer's tracker (its row under Settings › Trackers), "
                    "which the refusals name")
    kind: TrackerType | None = Field(description="That tracker's type")
    projects: list[str] = Field(
        description="The customer's tracker projects, the main one first: Tracker project "
                    "shows when it has several; empty for a tracker without projects of its own "
                    "(Jira)")
    main_project: str | None = Field(
        description="Its main tracker project (the first of projects); null without projects")


class NewWorkItemType(BaseModel):
    """One of the work-item types a new item in the project can have."""

    name: str = Field(description="The type's name")
    preferred: bool = Field(
        description="The type the project's board opens on (its working level's: User Story, "
                    "Issue, Story): the form's type when none is preset")


class NewWorkItemParent(BaseModel):
    """An item a new one can go under: one of the project's cached items on a
    higher level."""

    id: int = Field(description="Its work-item id, in the customer's tracker")
    type: str = Field(description="Its work-item type")
    title: str = Field(description="Its title (Jira's: the key first, \"HELP-118 …\")")


class NewWorkItemTag(BaseModel):
    """One of the user's tags (Settings › Tags), offered as a chip."""

    name: str = Field(description="The tag, as the tracker gets it")
    icon: str | None = Field(
        description="Its icon's Material name (bug_report, star, …); null for the plain tag "
                    "icon")
    color: str = Field(description="Its colour, as stored (#rrggbb)")


class NewWorkItemDefaults(BaseModel):
    """The user's form defaults for the customer's tracker and the type
    (Settings › Work items, \"All types\" overlaid by the type's own), as the
    form can use them: a value the type does not offer is null."""

    state: str | None = Field(description="One of states; null without a default")
    priority: int | None = Field(description="1–4; null without a default")
    column: str | None = Field(
        description="One of columns (so never where it has none); null without a default")
    source: str | None = Field(description="Source; null without a default")
    contact_person: str | None = Field(description="Contact person; null without a default")
    branch_template: str | None = Field(
        description="The branch name's template ({{type}}, {{id}}, {{title}} fill in); null "
                    "without one, and on a tracker without branches")


class NewWorkItemCapabilities(BaseModel):
    """What the customer's tracker can do on an add."""

    attachments: bool = Field(
        description="It takes images in a description: Insert image shows")
    staging: bool = Field(
        description="It keeps images on an existing item only (Jira): an add's images are "
                    "staged (POST /api/work-item-images with stage) and placed after the create")
    branches: bool = Field(
        description="It makes git branches linked to an item (Azure Repos): \"Create a git "
                    "branch too\" can show")


class NewWorkItemChoices(BaseModel):
    """What the add form offers for one customer, one of its tracker
    projects and one type."""

    customer_id: int = Field(description="The customer's key")
    customer: str = Field(description="The customer's name")
    tracker: str | None = Field(
        description="The name of the customer's tracker, which the refusals name")
    kind: TrackerType | None = Field(description="That tracker's type")
    projects: list[str] = Field(
        description="The customer's tracker projects, the main one first; empty for a "
                    "tracker without projects of its own (Jira)")
    project: str | None = Field(
        description="The project these are for: the one asked for when it is one of projects, "
                    "else the main one; null without projects")
    types: list[NewWorkItemType] = Field(
        description="The project's work-item types root → leaf, the task level included")
    type: str = Field(
        description="The type the fields below are for: the one asked for when it is one of "
                    "types, else the preferred one")
    states: list[str] = Field(
        description="The type's states in workflow order (Jira: the project's statuses): "
                    "State's choices, the first when none is chosen")
    columns: list[str] = Field(
        description="Initial board column's choices: the type's board columns as its tracker "
                    "gives them; empty (the field hidden) on the task level, whose states are "
                    "its columns, and where the status is the column (Jira)")
    status_is_column: bool = Field(
        description="The tracker's status is its board column (Jira, and the Demo Helpdesk, "
                    "though its kind is demo): the form says \"Status\" for State, as the "
                    "update drawer does; false for Azure DevOps and the Demo Webshop")
    takes_parent: bool = Field(
        description="The type is below the project's root level: Parent shows")
    parents: list[NewWorkItemParent] = Field(
        description="Parent's choices: the project's cached items on a strictly higher level, "
                    "in the cache's order; empty where it takes none")
    shows_source: bool = Field(
        description="The type is on the working level: Source and Contact person show")
    assignees: list[str] = Field(
        description="Assigned To's choices besides Unassigned (free entry allowed): the "
                    "customer's assignees in the user's contacts list, never the list's "
                    "default block")
    contacts: list[str] = Field(
        description="Contact person's choices (free entry allowed): the customer's contacts")
    default_assignee: str | None = Field(
        description="Assigned To's preset: the customer's default assignee, one of assignees; "
                    "null without one")
    tags: list[NewWorkItemTag] = Field(description="The user's tags, in their order")
    defaults: NewWorkItemDefaults = Field(
        description="The form defaults for the tracker and the type, applied when the "
                    "customer or the type changes")
    template: str = Field(
        description="The description template of the type's level (the user's own, else the "
                    "shipped one), its placeholders unfilled; \"\" without one")
    placeholders: list[str] = Field(
        description="The placeholders the template carries, by the names they fill from: "
                    "today, source, contact_person ({{contact}}), …, each once")
    today: date = Field(description="Today in the user's zone: what {{today}} fills in")
    capabilities: NewWorkItemCapabilities = Field(
        description="What the customer's tracker can do on an add")
    repository: GitRepository | None = Field(
        description="With branches: the project's first repository, where \"Create a git "
                    "branch too\" makes the branch (\"Made in <repo>, the project's first "
                    "repository, once the item exists\"), with its branches (Base branch's "
                    "choices) and default branch; null without branches, or where the project "
                    "has no repositories (the box hidden)")


class NewWorkItem(BaseModel):
    """The add form's choices (GET /api/work-items/new): the customers it
    offers, and with a customer_id that customer's choices."""

    state: SyncState = Field(
        description="As GET /api/tracker/sync says it: ready, or none / connecting / "
                    "not_connected with no customers")
    customers: list[NewWorkItemCustomer] = Field(
        description="The customers the add form offers, in the Time Tracker's order: the "
                    "user's enabled ones whose own tracker is connected, also those without "
                    "cached items. Empty unless ready")
    choices: NewWorkItemChoices | None = Field(
        description="With customer_id: that customer's choices for the project and type "
                    "asked for; null without one")


WorkItemTag = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1,
                                               max_length=MAX_FIELD_CHARS)]
"""One tag of an add (spaces around it dropped)."""


class AddWorkItem(BaseModel):
    """A new work item (POST /api/work-items), on the customer's own tracker.
    The project, type, state, parent and initial column must be ones GET
    /api/work-items/new offers for its project and type; a value left out or
    null sends nothing."""

    model_config = ConfigDict(extra="forbid")

    customer_id: int = Field(gt=0, le=MAX_CUSTOMER_KEY, description="The customer's key")
    project: str | None = Field(
        None, min_length=1, max_length=MAX_FIELD_CHARS,
        description="One of the customer's tracker projects; null: its main one")
    type: str = Field(min_length=1, max_length=MAX_FIELD_CHARS,
                      description="Its work-item type: one of the project's")
    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1,
                                            max_length=MAX_TITLE_CHARS)] = Field(
        description="Its title, at most 255 characters; not empty (spaces around it dropped)")
    description: str | None = Field(
        None, max_length=MAX_DESCRIPTION_CHARS,
        description="Its description as markdown; null or blank sends none. Staged images' "
                    "lines (/api/work-item-images/staged/<token>) are placed once it exists")
    state: str | None = Field(
        None, min_length=1, max_length=MAX_FIELD_CHARS,
        description="One of the type's states; null: the type's first")
    priority: int | None = Field(None, ge=1, le=4, description="Its priority, 1 the highest")
    assignee: str | None = Field(
        None, max_length=MAX_FIELD_CHARS,
        description="Who to assign it to (any name or e-mail the tracker knows); null or \"\": "
                    "unassigned")
    parent: int | None = Field(
        None, gt=0, le=MAX_WORK_ITEM_ID,
        description="Its parent: one of the type's parent choices; null for none")
    tags: list[WorkItemTag] = Field(
        default_factory=list, max_length=MAX_TAGS,
        description="Its tags: Azure DevOps gets them as \"A; B\", Jira as its labels")
    column: str | None = Field(
        None, min_length=1, max_length=MAX_FIELD_CHARS,
        description="Its initial board column, set once it exists: one of the type's columns")
    branch: bool = Field(
        False, description="Make a git branch for it once it exists (a tracker with branches), "
                           "in the first repository of its project, linked to it")
    branch_name: str | None = Field(
        None, max_length=MAX_FIELD_CHARS,
        description="The branch's name, or a template ({{type}}, {{id}}, {{title}}); null or "
                    "\"\": the tracker's template among the form defaults, else "
                    "<type>/<id>-<title>")
    branch_source: str | None = Field(
        None, max_length=MAX_FIELD_CHARS,
        description="The branch it is made from; null or \"\": the repository's default")


class AddedBranch(BaseModel):
    """The git branch an add made for its new item (POST /api/work-items),
    in its project's first repository."""

    name: str = Field(
        description="The branch's name, as made, the new id filled in: \"Branch <name> made in "
                    "<repo>\"")
    repository: str = Field(description="The repository's name")


class WorkItemAdded(BaseModel):
    """What an add made (POST /api/work-items): the item exists in the
    tracker. WorkTimer's copy gets it from the incremental sync the add
    starts: GET /api/tracker/sync says running until it has ended."""

    id: int | None = Field(
        description="The new item's id in the customer's tracker; null when its answer named "
                    "none (a warning says so)")
    title: str = Field(description="Its title, as sent")
    warnings: list[str] = Field(
        description="Each step that failed once the item existed, in plain words (\"its board "
                    "column could not be set: …\"): a warning toast; empty when all of it took")
    branch: AddedBranch | None = Field(
        description="The git branch made for it once it existed (asked with branch), also one "
                    "made but not linked to it (a warning says so); null when none was asked "
                    "for or it could not be made (a warning says why)")


# ── Work-item settings (/api/settings/work-items/…, /api/settings/tags; next-ui-build-8 D10) ─
# From src/work_item_settings.py, the plain module NiceGUI's settings cards
# save through too: every change reads its file fresh and changes one entry.

ALL_TYPES_KEY = "*"
"""The form defaults' "All types" (tracker_defaults.ALL_TYPES)."""

MAX_PEOPLE = 1000
"""The most people one add (an Import selected) takes."""

PeopleField = Literal["contacts", "assignees"]
"""A customer's two lists of people: Contacts (Contact person's choices) and
Assignees (Assigned To's)."""

PersonName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1,
                                              max_length=MAX_FIELD_CHARS)]
"""A person, as a list holds them: a name or an e-mail (spaces around it
dropped)."""

DefaultText = Annotated[str, StringConstraints(strip_whitespace=True,
                                               max_length=MAX_FIELD_CHARS)]
"""A form default's text (spaces around it dropped); "" keeps none."""

TagName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1,
                                           max_length=MAX_FIELD_CHARS)]
"""A tag's name (spaces around it dropped)."""


class FormDefaults(BaseModel):
    """One tracker + type's form defaults, as stored: what a new work item of
    that type on that tracker starts with (All types under the type's own,
    field by field); null where none is stored."""

    state: str | None = Field(description="State (free entry); null without a default")
    priority: int | None = Field(
        description="Priority, 1–4; null without a default (or for a stored one outside 1–4)")
    column: str | None = Field(
        description="Initial board column; null without a default, and on a tracker without "
                    "one (board_column false)")
    source: str | None = Field(description="Source; null without a default")
    contact_person: str | None = Field(description="Contact person; null without a default")
    branch_template: str | None = Field(
        description="Branch name template ({{type}}, {{id}} and {{title}} fill in); null "
                    "without one, and on a tracker without branches")


class FormDefaultsType(BaseModel):
    """One of Work item type's choices on the Form defaults card."""

    type: str = Field(description="\"*\" for All types, else the type's name: what a save "
                                  "names")
    label: str = Field(description="\"All types\", else the type's name")
    states: list[str] = Field(
        description="State's choices (free entry allowed): the add form's for the type, from "
                    "the first connected customer and project that has it (All types: every "
                    "type's, each once); empty while none is connected")
    columns: list[str] = Field(
        description="Initial board column's choices: the add form's for the type (none on the "
                    "task level, or where the status is the column; All types: every type's, "
                    "each once); empty while no customer that has it is connected")
    defaults: FormDefaults = Field(description="Its defaults as stored")


class FormDefaultsTracker(BaseModel):
    """One of the user's trackers on the Form defaults card."""

    tracker: str = Field(description="The tracker's name (its row under Settings › Trackers): "
                                     "what a save names")
    kind: TrackerType | None = Field(description="Its type")
    board_column: bool = Field(
        description="Initial board column shows: false on Jira, whose status is its column")
    branches: bool = Field(
        description="It makes git branches: Branch name template shows")
    status_is_column: bool = Field(
        description="Its status is its board column (Jira, and the Demo Helpdesk, though its "
                    "kind is demo: every connected customer of it; none connected, its kind's): "
                    "the card says \"Status\" for State, as the add form does; false for Azure "
                    "DevOps and the Demo Webshop")
    types: list[FormDefaultsType] = Field(
        description="Work item type's choices: All types first, then the tracker's types root "
                    "→ leaf (its connected customers' projects'; without one connected, its "
                    "tracker type's own levels)")


class FormDefaultsSettings(BaseModel):
    """The Form defaults card (GET /api/settings/work-items/form-defaults)."""

    state: SyncState = Field(
        description="As GET /api/tracker/sync says it: the types' states and columns come from "
                    "the connected customers once ready")
    trackers: list[FormDefaultsTracker] = Field(
        description="The user's trackers, by name; empty: \"No trackers configured yet.\"")
    sources: list[str] = Field(
        description="Source's choices (free entry allowed), as the add form offers them")


class SaveFormDefaults(BaseModel):
    """A change to one tracker + type's form defaults (PUT /api/settings/
    work-items/form-defaults): only the fields sent change, in that entry
    alone, every other one as it is stored. A field left out keeps what the
    file has for that tracker and type; one sent as null or "" is cleared;
    with no field left the entry goes. All six sent make them the entry, as
    NiceGUI's card saves it."""

    model_config = ConfigDict(extra="forbid")

    tracker: str = Field(min_length=1, max_length=MAX_FIELD_CHARS,
                         description="One of the user's trackers, by name")
    type: str = Field(min_length=1, max_length=MAX_FIELD_CHARS,
                      description="\"*\" for All types, else a work-item type")
    state: DefaultText | None = Field(
        None, description="State; left out: kept as stored; null or \"\": cleared")
    priority: int | None = Field(
        None, ge=1, le=4,
        description="Priority, 1 the highest; left out: kept as stored; null: cleared")
    column: DefaultText | None = Field(
        None, description="Initial board column; left out: kept as stored; null or \"\": "
                          "cleared; sent for a tracker without one (Jira): cleared")
    source: DefaultText | None = Field(
        None, description="Source; left out: kept as stored; null or \"\": cleared")
    contact_person: DefaultText | None = Field(
        None, description="Contact person; left out: kept as stored; null or \"\": cleared")
    branch_template: DefaultText | None = Field(
        None, description="Branch name template; left out: kept as stored; null or \"\": "
                          "cleared; sent for a tracker without branches: cleared")


class DescriptionTemplate(BaseModel):
    """One level's description template: the text a new work item's
    description starts with."""

    level: str = Field(description="The level (a work-item type)")
    text: str = Field(
        description="The user's own template for it, else the shipped one, its placeholders "
                    "unfilled; \"\" without one (a new item's description starts empty)")
    shipped: bool = Field(
        description="The text is the one WorkTimer ships for the level (\"\" where none "
                    "ships): \"Reset to the shipped one\" would change nothing")


class DescriptionTemplates(BaseModel):
    """The Description templates card (GET /api/settings/work-items/
    templates)."""

    levels: list[DescriptionTemplate] = Field(
        description="Level's choices: the connected projects' types, every tracker type's "
                    "levels, then any other level with a template of the user's")


class SaveDescriptionTemplate(BaseModel):
    """One level's template (PUT /api/settings/work-items/templates), every
    other level as it is stored."""

    model_config = ConfigDict(extra="forbid")

    level: str = Field(min_length=1, max_length=MAX_FIELD_CHARS, description="The level")
    text: str = Field(max_length=MAX_DESCRIPTION_CHARS,
                      description="The template as markdown; \"\": none")


class ResetDescriptionTemplate(BaseModel):
    """A level back to its shipped template (POST /api/settings/work-items/
    templates/reset): the user's own for it goes."""

    model_config = ConfigDict(extra="forbid")

    level: str = Field(min_length=1, max_length=MAX_FIELD_CHARS, description="The level")


class ContactsCustomer(BaseModel):
    """A customer on the Contacts and assignees card: one of the user's
    enabled customers linked to a tracker."""

    customer_id: int = Field(description="The customer's key: what the changes name")
    customer: str = Field(description="The customer's name")
    tracker: str = Field(
        description="Its tracker's name: \"Name or e-mail, as <tracker> knows them\", "
                    "\"Members of <tracker>\"")


class CustomerPeople(ContactsCustomer):
    """One customer's people, as the add form offers them."""

    contacts: list[str] = Field(
        description="Contacts, in their order, each person once (names matched case aside, in "
                    "the first spelling)")
    assignees: list[str] = Field(
        description="Assignees, in their order, each person once (names matched case aside, in "
                    "the first spelling)")
    default_assignee: str | None = Field(
        description="The default assignee, one of assignees (matched case aside, in its "
                    "spelling there); null for none")


class ContactsSettings(BaseModel):
    """The Contacts and assignees card (GET /api/settings/work-items/
    contacts)."""

    customers: list[ContactsCustomer] = Field(
        description="The user's enabled customers linked to a tracker, in the Time Tracker's "
                    "order")
    people: CustomerPeople | None = Field(
        description="With customer_id: that customer's lists and default assignee; null "
                    "without one")


class AddPeople(BaseModel):
    """People to add to one of a customer's lists (POST /api/settings/
    work-items/contacts/people): Add, or Fetch members' Import selected."""

    model_config = ConfigDict(extra="forbid")

    customer_id: int = Field(gt=0, le=MAX_CUSTOMER_KEY, description="The customer's key")
    field: PeopleField = Field(description="Which list")
    names: list[PersonName] = Field(
        min_length=1, max_length=MAX_PEOPLE,
        description="Each goes after the ones the list has, as spelled, unless it has them "
                    "already in any letter case (\"alice smith\" is \"Alice Smith\")")


class PeopleAdded(BaseModel):
    """What an add did (POST …/contacts/people)."""

    added: int = Field(description="How many were added: \"Imported N member(s)\"; 0 when the "
                                   "list had them all")
    people: CustomerPeople = Field(description="The customer's people after it")


class SaveDefaultAssignee(BaseModel):
    """A customer's default assignee (PUT /api/settings/work-items/contacts/
    default-assignee)."""

    model_config = ConfigDict(extra="forbid")

    customer_id: int = Field(gt=0, le=MAX_CUSTOMER_KEY, description="The customer's key")
    name: str | None = Field(
        max_length=MAX_FIELD_CHARS,
        description="One of its assignees, in any letter case (kept in the assignee's "
                    "spelling); null or \"\": none")


class TrackerMember(BaseModel):
    """One of the people the customer's tracker knows (Fetch members)."""

    name: str = Field(description="Their display name, as an assignee is stored")
    added: bool = Field(description="One of the customer's assignees already, their name "
                                    "matched case aside (\"alice smith\" is \"Alice Smith\"): "
                                    "ticked and locked")


class TrackerMembers(BaseModel):
    """Fetch members (GET /api/settings/work-items/contacts/members): the
    people of the customer's tracker, every project of the customer's on
    Azure DevOps."""

    customer_id: int = Field(description="The customer's key")
    customer: str = Field(description="The customer's name")
    tracker: str = Field(description="Its tracker's name: \"Members of <tracker>\"")
    members: list[TrackerMember] = Field(
        description="By name, case aside, each person once (in the first spelling); empty: "
                    "\"No members found\"")


class Tag(BaseModel):
    """One of the user's tags (Settings › Tags): offered on a new work item,
    as an Azure DevOps tag or a Jira label."""

    name: str = Field(description="The tag, as the tracker gets it")
    icon: str | None = Field(
        description="Its icon's Material name (bug_report, star, …); null for none (the plain "
                    "tag icon)")
    color: str = Field(description="Its colour, as stored (#rrggbb), the default without one")


class AddTag(BaseModel):
    """A new tag (POST /api/settings/tags), after the others."""

    model_config = ConfigDict(extra="forbid")

    name: TagName = Field(
        description="Its name: unique, case aside (else 409), and without \";\", which Azure "
                    "DevOps separates its tags with (else 422)")
    icon: str | None = Field(None, max_length=MAX_FIELD_CHARS,
                             description="Its icon's Material name; null or \"\": none")
    color: HexColor | None = Field(None, description="Its colour, #rrggbb; null: the default")


class EditTag(BaseModel):
    """A tag changed in its place (PUT /api/settings/tags): its name (a
    rename), icon and colour. One gone meanwhile is added anew."""

    model_config = ConfigDict(extra="forbid")

    original: str = Field(min_length=1, max_length=MAX_FIELD_CHARS,
                          description="The tag's name as it was when the drawer opened")
    name: TagName = Field(
        description="Its name: unique, case aside (else 409), and without \";\" (else 422)")
    icon: str | None = Field(None, max_length=MAX_FIELD_CHARS,
                             description="Its icon's Material name; null or \"\": the tag's own")
    color: HexColor | None = Field(None,
                                   description="Its colour, #rrggbb; null: the tag's own")
