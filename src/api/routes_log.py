"""The user's log (spec next-ui-build-5 D8; tickets 04 and 21): GET /api/log,
behind the new Settings page's Log section.

The lines are the user's own buffer (src/core/events.py), the one NiceGUI's
Log page shows: each record of the user's loggers enters it once, with a
process-wide rising seq, whether or not a NiceGUI tab is open, and it keeps
the last 2000. `?after=<seq>` answers the lines after it, oldest first,
`last`, the newest seq kept, and `boot`, the id this process drew when it
started (BOOT). The page asks with the last seq it has, and starts again
from 0 when an answer's `boot` is not its last answer's (the server
restarted), or when `after` is above `last`. Times are answered in the
user's zone. A user gets their own lines only.
"""

import uuid
from typing import Annotated

from fastapi import APIRouter, Query

from ..core import events
from .deps import CurrentUser
from .models import LogLine, LogLines

router = APIRouter(tags=["log"])

# Drawn once, when the process imports this module: the same for every request
# while the server runs, another after a restart. A restart's seq starts at 1
# again, and since every user's lines (and the root logger's) share that one
# counter, it can pass a page's old `after` before the page asks again; `last`
# below `after` alone would then miss the restart.
BOOT = uuid.uuid4().hex


@router.get("/log", response_model=LogLines)
async def log_lines(
    user: CurrentUser,
    after: Annotated[int, Query(ge=0, description="The last seq the page has; 0 for all")] = 0,
) -> LogLines:
    """The user's log lines after `after`, oldest first, the newest seq the
    server keeps for them, and the process's boot id."""
    zone = await user.timezone()
    lines, last = events.log_lines_after(user.key, after)
    return LogLines(
        lines=[LogLine(seq=line["seq"], time=line["time"].astimezone(zone),
                       level=line["level"], source=line["logger"], message=line["message"])
               for line in lines],
        last=last,
        boot=BOOT)
