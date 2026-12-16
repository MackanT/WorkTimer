"""Request ids: a repeated start or stop counts once (spec next-ui-build-1 B6).

The browser makes a random id (crypto.randomUUID()) for each start or stop and
sends it along. The first request with an id runs and its answer is kept for
24 hours; a repeat within them gets that answer and changes nothing. Ids are
per user: the same id from another user is another request. Kept in memory
only, so a restart forgets them: fine while nothing sends saved requests later
(a table comes with offline use, if it is built).

A repeat that arrives while the first is still running waits for it and gets
its answer. An answer is a status and a JSON body, refusals (409, 422)
included; a request that failed with an error (a 500) is not answered, so its
repeat runs again: it changed nothing.

Thread-safe: one lock guards the ids. The 24 hours are the server's clock
(time.monotonic), technical timing, not the user's calendar. Ids older than
that are dropped whenever a new one is written, and each user keeps at most
MAX_IDS_PER_USER, the oldest dropped first.
"""

import asyncio
import threading
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field

KEEP_SECONDS = 24 * 60 * 60
MAX_IDS_PER_USER = 10_000


@dataclass(frozen=True)
class Answer:
    """What a request was answered: its HTTP status and JSON body."""

    status: int
    body: dict


@dataclass
class _Entry:
    made: float
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    answer: Answer | None = None


class RequestIds:
    """Each user's request ids of the last KEEP_SECONDS, with their answers."""

    def __init__(self, keep_seconds: float = KEEP_SECONDS,
                 max_per_user: int = MAX_IDS_PER_USER,
                 clock: Callable[[], float] = time.monotonic):
        self._keep = keep_seconds
        self._max = max_per_user
        self._clock = clock
        self._lock = threading.Lock()
        self._users: dict[int, OrderedDict[str, _Entry]] = {}

    async def answer(self, user_key: int, request_id: str | None,
                     run: Callable[[], Awaitable[Answer]]) -> Answer:
        """`run`'s answer, run once per (user, id) in 24 hours: a repeat gets
        the first answer. Without an id, `run` simply runs."""
        if not request_id:
            return await run()
        entry = self._entry(user_key, request_id)
        async with entry.lock:
            if entry.answer is None:
                entry.answer = await run()
            return entry.answer

    def _entry(self, user_key: int, request_id: str) -> _Entry:
        """The id's entry: the kept one, or a new one (dropping old ids)."""
        with self._lock:
            now = self._clock()
            entry = self._users.get(user_key, {}).get(request_id)
            if entry is not None and now - entry.made < self._keep:
                return entry
            self._drop_old(now)  # that one too, if it was old
            ids = self._users.setdefault(user_key, OrderedDict())
            while len(ids) >= self._max:
                ids.popitem(last=False)
            entry = ids[request_id] = _Entry(made=now)
            return entry

    def _drop_old(self, now: float) -> None:
        """Every user's ids older than the time kept (each list is oldest first)."""
        for user_key in list(self._users):
            ids = self._users[user_key]
            while ids and now - next(iter(ids.values())).made >= self._keep:
                ids.popitem(last=False)
            if not ids:
                del self._users[user_key]

    def count(self, user_key: int | None = None) -> int:
        """How many ids are kept: a user's, or everyone's."""
        with self._lock:
            if user_key is not None:
                return len(self._users.get(user_key, ()))
            return sum(len(ids) for ids in self._users.values())
