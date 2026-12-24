"""One import or restore at a time per user, in both apps and until the work
ends (spec next-ui-build-6 D2; ticket 16): src/services/replacing.py.

A held guard refuses a second holder of the same user's, and is free again
once the work ends, however it ends. An /api restore, account import, paste
import or Undo whose request is cancelled (its client left) keeps the user
held until its worker thread returns and its remaining steps have run (the
tracker engine's restart, the slot's emptying). NiceGUI's Import, Excel
import and Undo run nothing while the API holds the guard and warn with
REPLACE_RUNNING; the API refuses while one of them runs.

The routes and pages run on stand-ins for the user, their data layer and
their tab, without Postgres: these tests are about when the guard is taken
and released. The routes' own behaviour, and their 409 for a request that
runs to its end, are tests/test_api_restore.py's, test_api_import.py's and
test_api_paste_import.py's.
"""

import asyncio
import json
import threading
from datetime import date, datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pandas as pd
import pytest
from nicegui import ui

from src import importer
from src.api import routes_data
from src.api.models import Backup, ConfirmImport, ImportPaste
from src.core import app as core_app
from src.pages import excel_import, settings
from src.paste_import import Entry
from src.services import replacing
from src.services.replacing import REPLACE_RUNNING

USER = 1
COUNTS = {"customers": 2, "projects": 2, "time_entries": 5, "trackers": 0, "saved_queries": 1}
BACKUP = Backup(name="worktimer_2026-12-23_101500.json.gz", tag=None, size=100,
                created=datetime(2026, 12, 23, 10, 15, tzinfo=timezone.utc))
PASTE = "Date\tCustomer\tProject\tHours\n2026-12-01\tAcme\tBuild\t2"
PASTED = {"import_batch": "b1", "entries": 1, "skipped": 0, "customers": []}
REPORT = pd.DataFrame([{"customer": "Acme", "entries_before": 5, "entries_after": 5,
                        "hours_before": 9.0, "hours_after": 9.0, "cost_before": 9000.0,
                        "cost_after": 9000.0, "match": True}])


@pytest.fixture(autouse=True)
def nobody_replacing(monkeypatch):
    """No import or restore running, before and after."""
    monkeypatch.setattr(replacing, "_replacing", set())
    monkeypatch.setattr(replacing, "_running", set())


@pytest.fixture
def steps(monkeypatch) -> list[tuple[str, bool]]:
    """The steps a route ran after its worker, each with whether the user was
    held then; the tracker engine's restart is one, and none really starts."""
    ran = []
    monkeypatch.setattr(core_app, "restart_tracker_engine_in_background",
                        lambda user_key, query_engine: ran.append(("restart", _held(user_key))))
    return ran


@pytest.fixture
def notified(monkeypatch) -> list[tuple[str, str]]:
    """What NiceGUI's pages notified: (message, type)."""
    shown = []
    monkeypatch.setattr(ui, "notify", lambda message, **kw: shown.append((message, kw.get("type"))))
    return shown


def _held(user_key: int = USER) -> bool:
    """Whether another holds the user's guard now."""
    with replacing.one_replace(user_key) as mine:
        return not mine


async def _until(condition, seconds: float = 10) -> None:
    for _ in range(int(seconds * 100)):
        if condition():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("still waiting")


class _Worker:
    """A blocking data-layer step: in its worker thread it waits until the
    test lets it return `answer`."""

    def __init__(self, name: str, steps: list, answer=None):
        self.name, self.steps, self.answer = name, steps, answer
        self.entered, self.leave = threading.Event(), threading.Event()

    def __call__(self, *args, **kwargs):
        self.entered.set()
        assert self.leave.wait(10)
        self.steps.append((self.name, _held()))
        return self.answer


class _User:
    """An ApiUser stand-in: user 1, whose data-layer calls `calls` answers in
    a worker thread, as ApiUser.call runs them."""

    key = USER

    def __init__(self, **calls):
        self.calls = calls
        self.query_engine = SimpleNamespace(db=object(), file_name="unused.db")

    async def call(self, method, *args, **kwargs):
        return await asyncio.to_thread(self.calls[method], *args, **kwargs)

    async def timezone(self) -> ZoneInfo:
        return ZoneInfo("Europe/Stockholm")


def _counts(steps):
    def counts():
        steps.append(("counts", _held()))
        return COUNTS
    return counts


# Each route on its stand-ins: (start the request, its worker, the steps from
# the worker on, as they must run).

def _restore(monkeypatch, steps):
    worker = _Worker("load", steps)

    async def prepared(user, name):
        return SimpleNamespace(problems=[])

    monkeypatch.setattr(routes_data, "_prepared", prepared)
    monkeypatch.setattr(routes_data, "_back_up", lambda user, zone, tag=None: BACKUP)
    monkeypatch.setattr(importer, "load", worker)
    user = _User(account_counts=_counts(steps))
    return (lambda: routes_data.restore_backup(user, BACKUP.name), worker,
            ["load", "restart", "counts"])


def _confirm(monkeypatch, steps):
    worker = _Worker("load_with_backup", steps, importer.Loaded(REPORT, None))
    monkeypatch.setattr(routes_data, "_waiting", lambda user_key: (Path("upload"), "its stat"))
    monkeypatch.setattr(importer, "prepare", lambda path, db: SimpleNamespace(
        problems=[], kind="WorkTimer backup", note_files={}, setting_files={}))
    monkeypatch.setattr(importer, "load_with_backup", worker)
    monkeypatch.setattr(routes_data, "_empty_slot",
                        lambda user_key, only=None: steps.append(("emptied", _held())))
    user = _User(account_counts=_counts(steps))
    return (lambda: routes_data.confirm_import(user, ConfirmImport(replace=True)), worker,
            ["load_with_backup", "emptied", "restart", "counts"])


def _paste_import(monkeypatch, steps):
    worker = _Worker("import_pasted_entries", steps, PASTED)
    user = _User(check_pasted_entries=lambda entries: {"acme": {"already_here": 0}},
                 import_pasted_entries=worker)
    body = ImportPaste(text=PASTE, customers=["Acme"])
    return lambda: routes_data.import_paste(user, body), worker, ["import_pasted_entries"]


def _undo(monkeypatch, steps):
    worker = _Worker("undo_import", steps, 2)
    user = _User(get_imports=lambda: pd.DataFrame([{"import_batch": "b1", "entries": 2}]),
                 undo_import=worker)
    return lambda: routes_data.undo_paste_import(user, "b1"), worker, ["undo_import"]


# ── The guard ───────────────────────────────────────────────────────────────


async def test_a_held_guard_refuses_a_second_holder_and_is_free_once_the_work_ends():
    ran = []

    async def work(name):
        ran.append(name)
        return name

    with replacing.one_replace(USER) as first:
        assert first
        with pytest.raises(replacing.Running) as refused:
            await replacing.guarded(USER, lambda: work("second"))
        assert str(refused.value) == REPLACE_RUNNING
        assert await replacing.guarded(2, lambda: work("another user's")) == "another user's"
    assert ran == ["another user's"]  # the refused work never started

    gate = asyncio.Event()

    async def slow():
        await gate.wait()
        return "done"

    running = asyncio.create_task(replacing.guarded(USER, slow))
    await _until(_held)
    with pytest.raises(replacing.Running):
        await replacing.guarded(USER, lambda: work("beside it"))
    gate.set()
    assert await running == "done"
    assert not _held()

    async def broken():
        raise RuntimeError("the disk is full")

    with pytest.raises(RuntimeError, match="the disk is full"):
        await replacing.guarded(USER, broken)
    assert not _held()
    assert await replacing.guarded(USER, lambda: work("after")) == "after"
    assert not _held() and replacing._running == set()


# ── A cancelled request ─────────────────────────────────────────────────────


@pytest.mark.parametrize("route", [_restore, _confirm, _paste_import, _undo],
                         ids=["restore", "confirm", "paste import", "undo"])
async def test_a_cancelled_request_keeps_the_user_held_until_its_worker_returns(
        route, monkeypatch, steps):
    start, worker, sequence = route(monkeypatch, steps)
    request = asyncio.create_task(start())
    try:
        assert await asyncio.to_thread(worker.entered.wait, 10)
        request.cancel()  # the client left
        with pytest.raises(asyncio.CancelledError):
            await request
        assert _held()  # its worker still runs
        assert steps == []
    finally:
        worker.leave.set()

    await _until(lambda: not _held())
    # Every step ran after the worker, in its place, with the user held.
    assert steps == [(step, True) for step in sequence]
    assert replacing._running == set()


async def test_a_second_restore_waits_for_a_cancelled_ones_worker(monkeypatch, steps):
    start, worker, _ = _restore(monkeypatch, steps)
    request = asyncio.create_task(start())
    try:
        assert await asyncio.to_thread(worker.entered.wait, 10)
        request.cancel()
        with pytest.raises(asyncio.CancelledError):
            await request
        busy = await start()  # beside the cancelled one, whose worker runs on
    finally:
        worker.leave.set()
    await _until(lambda: not _held())

    assert busy.status_code == 409 and json.loads(busy.body) == {"detail": REPLACE_RUNNING}
    restored = await start()  # the worker is done: the next one runs
    assert restored.counts.model_dump() == COUNTS
    assert not _held()


# ── NiceGUI's Import, Excel import and Undo ─────────────────────────────────


def _tab(written: list):
    """A NiceGUI tab's AppCore stand-in, user 1's, its data layer recording
    every write."""
    answers = {"import_pasted_entries": PASTED, "undo_import": 2}

    async def function_db(method, *args, **kwargs):
        written.append(method)
        return answers[method]

    return SimpleNamespace(user_key=USER, config_loader=None, query_engine=SimpleNamespace(
        db=object(), file_name="unused.db", function_db=function_db))


async def test_nicegui_runs_nothing_while_the_api_holds_the_guard(monkeypatch, steps, notified):
    written = []
    monkeypatch.setattr(importer, "load_with_backup",
                        lambda *args, **kwargs: written.append("load_with_backup") or "loaded")
    tab = _tab(written)
    prepared = SimpleNamespace(problems=[], note_files={}, setting_files={})
    entry = Entry(row=2, day=date(2026, 12, 1), customer="Acme", project="Build", hours=2,
                  start=None, end=None, comment="")
    start, worker, _ = _restore(monkeypatch, steps)
    restore = asyncio.create_task(start())
    try:
        assert await asyncio.to_thread(worker.entered.wait, 10)
        answers = [await settings.import_account(tab, prepared, True),
                   await excel_import.import_entries(tab, [entry], {}, set()),
                   await excel_import.undo_entries(tab, "b1")]
    finally:
        worker.leave.set()

    assert answers == [None, None, None]
    assert notified == [(REPLACE_RUNNING, "warning")] * 3
    assert written == []
    assert (await restore).counts.model_dump() == COUNTS  # the API's restore ran to its end
    assert not _held()

    # Free again: each runs, and frees the guard after.
    assert await settings.import_account(tab, prepared, True) == ("loaded", None)
    assert await excel_import.import_entries(tab, [entry], {}, set()) == PASTED
    assert await excel_import.undo_entries(tab, "b1") == 2
    assert written == ["load_with_backup", "import_pasted_entries", "undo_import"]
    assert notified == [(REPLACE_RUNNING, "warning")] * 3
    assert not _held()


async def test_the_api_refuses_while_a_nicegui_import_runs(monkeypatch, steps, notified):
    gate = threading.Event()

    def import_pasted_entries(*args, **kwargs):
        assert gate.wait(10)
        return PASTED

    tab = _tab([])
    tab.query_engine.function_db = lambda method, *args, **kwargs: asyncio.to_thread(
        import_pasted_entries, *args, **kwargs)
    start, _, _ = _undo(monkeypatch, steps)
    importing = asyncio.create_task(excel_import.import_entries(tab, [], {}, set()))
    try:
        await _until(_held)
        busy = await start()
    finally:
        gate.set()

    assert busy.status_code == 409 and json.loads(busy.body) == {"detail": REPLACE_RUNNING}
    assert await importing == PASTED
    assert notified == [] and steps == []
    assert not _held()
