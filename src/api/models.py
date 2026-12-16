"""The API's request and response models (spec next-ui-build-1 B1, B3).

The front end's types are generated from them (src/api/openapi.py writes
frontend/openapi.json). They know nothing of pandas: a route maps the data
layer's frames to these.
"""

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
