"""The API's request and response models (spec next-ui-build-1 B1, B3).

The front end's types are generated from them (src/api/openapi.py writes
frontend/openapi.json). They know nothing of pandas: a route maps the data
layer's frames to these.
"""

from datetime import date
from typing import Literal

from pydantic import BaseModel, Field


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
    projects: list[TimeProject]


class TimeView(BaseModel):
    """The Time Tracker for a range: every enabled customer in the user's
    order with its projects' hours and bonus."""

    span: ViewSpan = Field(description="The span asked for, or Custom for dates of its own")
    start: date = Field(description="The range's first day (inclusive), on the user's calendar")
    end: date = Field(description="The range's last day (inclusive), on the user's calendar")
    customers: list[TimeCustomer]
