"""One import or restore at a time per user, in both apps (spec next-ui-build-6
D2; ticket 16).

Every way to replace or add to an account's data holds the user's guard while
it runs: /api/data's Restore, the account import's confirm, the paste import
and its Undo (src/api/routes_data.py), and NiceGUI's Import, Excel import and
Undo (src/pages/settings.py, src/pages/excel_import.py). A second one of the
user's, in either app, is refused while one runs and runs nothing: the API
answers 409 REPLACE_RUNNING, NiceGUI warns with it. A paste import that a
restore then replaced would otherwise be lost, and two replaces would write
over each other.

`guarded` holds the guard for as long as the work runs, not for as long as its
caller waits: the work runs as a task of its own, which the caller awaits
shielded, and the guard is released when that task ends. An /api request
whose client left is cancelled, but its restore runs on in its worker threads,
and the user stays held until it is done.

The guard is per process, as the users' data layers are (one PgDatabase per
user per process), and shared by the API and every NiceGUI tab.
"""

import asyncio
import logging
import threading
from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from typing import TypeVar

REPLACE_RUNNING = "An import or restore is already running"

T = TypeVar("T")

logger = logging.getLogger(__name__)

# The users with an import or restore running.
_replacing: set[int] = set()
_replacing_lock = threading.Lock()
# The guarded work while it runs: the loop keeps only weak references to tasks.
_running: set[asyncio.Future] = set()


class Running(Exception):
    """Another import or restore of the user's holds the guard: nothing ran."""

    def __init__(self):
        super().__init__(REPLACE_RUNNING)


def _hold(user_key: int) -> bool:
    """Take the user's guard: False while another holds it."""
    with _replacing_lock:
        if user_key in _replacing:
            return False
        _replacing.add(user_key)
        return True


def _release(user_key: int) -> None:
    with _replacing_lock:
        _replacing.discard(user_key)


@contextmanager
def one_replace(user_key: int) -> Iterator[bool]:
    """The user's guard for a block that waits for all its work itself: True
    when the block holds it until it ends, False while another holds it (the
    block then runs nothing that writes). Work that an awaiting caller's
    cancellation would leave running takes `guarded`."""
    mine = _hold(user_key)
    try:
        yield mine
    finally:
        if mine:
            _release(user_key)


async def guarded(user_key: int, work: Callable[[], Awaitable[T]]) -> T:
    """`work()`'s answer, run holding the user's guard until it has ended;
    Running, with `work` never called, while another holds it.

    The work runs as a task of its own, awaited shielded: when the caller is
    cancelled (an /api request whose client left), the work runs on, and its
    done-callback releases the guard only when it ends. A failure of work that
    nobody waits for any more is logged."""
    if not _hold(user_key):
        raise Running
    try:
        task = asyncio.ensure_future(work())
    except BaseException:
        _release(user_key)
        raise
    _running.add(task)
    task.add_done_callback(lambda done: _ended(user_key, done))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        if not task.done():
            task.add_done_callback(_log_failure)
        raise


def _ended(user_key: int, task: asyncio.Future) -> None:
    _running.discard(task)
    _release(user_key)


def _log_failure(task: asyncio.Future) -> None:
    """A guarded task's failure, once its caller was cancelled."""
    if not task.cancelled() and (error := task.exception()) is not None:
        logger.error(f"An import or restore failed after its request ended: {error}",
                     exc_info=error)
