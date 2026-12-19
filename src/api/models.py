"""The API's request and response models (spec next-ui-build-1 B1, B3).

The front end's types are generated from them (src/api/openapi.py writes
frontend/openapi.json). They know nothing of pandas: a route maps the data
layer's frames to these.
"""

from datetime import date
from typing import Annotated, Literal

from pydantic import AwareDatetime, BaseModel, Field, NaiveDatetime, StringConstraints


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


class UpdateInfo(BaseModel):
    """The owner's update badge (GET /api/update). Everyone else, and the owner
    while nothing newer is on main, gets {"available": false} alone."""

    available: bool = Field(description="A newer version is on main: the badge shows")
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
    device_time: AwareDatetime | None = Field(
        None, description="When the start happened on the device, ISO 8601 with its offset: "
                          "the timer starts then. Not more than 2 minutes ahead of the "
                          "server. Without it, the timer starts now")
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
    """Disable a project or a customer: it leaves the Time Tracker, and the
    Data Input page can enable it again. Refused while a timer runs on the
    project, or on any of the customer's projects."""

    request_id: str | None = Field(
        None, min_length=1, max_length=100,
        description="An id the device made for this request (crypto.randomUUID()): a repeat "
                    "within 24 hours gets the first answer and changes nothing")


class CustomerSummary(BaseModel):
    """A customer, enabled or not: its key and name."""

    id: int = Field(description="The customer's key")
    name: str
    enabled: bool = Field(description="On the Time Tracker")
