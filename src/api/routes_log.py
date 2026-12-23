"""The user's log (spec next-ui-build-5 D8; ticket 04): GET /api/log, behind
the new Settings page's Log section.

The lines are the user's own buffer (src/core/events.py), the one NiceGUI's
Log page shows: each record of the user's loggers enters it once, with a
process-wide rising seq, whether or not a NiceGUI tab is open, and it keeps
the last 2000. `?after=<seq>` answers the lines after it, oldest first, and
`last`, the newest seq kept: the page asks with the last seq it has, and
starts again from 0 when `after` is above `last` (the server restarted).
Times are answered in the user's zone. A user gets their own lines only.
"""

from typing import Annotated

from fastapi import APIRouter, Query

from ..core import events
from .deps import CurrentUser
from .models import LogLine, LogLines

router = APIRouter(tags=["log"])


@router.get("/log", response_model=LogLines)
async def log_lines(
    user: CurrentUser,
    after: Annotated[int, Query(ge=0, description="The last seq the page has; 0 for all")] = 0,
) -> LogLines:
    """The user's log lines after `after`, oldest first, and the newest seq
    the server keeps for them."""
    zone = await user.timezone()
    lines, last = events.log_lines_after(user.key, after)
    return LogLines(
        lines=[LogLine(seq=line["seq"], time=line["time"].astimezone(zone),
                       level=line["level"], source=line["logger"], message=line["message"])
               for line in lines],
        last=last)
