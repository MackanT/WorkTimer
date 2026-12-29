"""The Demo tracker: made-up work items, in memory, for local work and tests.

`DemoProvider` implements the `TrackerProvider` contract without a network or
a token, so the Board, Hierarchy and the stop dialog work on made-up data
(spec next-ui-build-1, B8). It exists only while `WORKTIMER_DEMO=1`
(registry.demo_enabled), which is never set on the server.

A demo customer covers two tracker projects on different processes: WEBSHOP
on Azure DevOps' Agile (Epic → Feature → User Story, Task below) and
DATA_PLATFORM on a Basic-like one (Epic → Issue, Task below). Each provider
starts from the same 30 items; comments, field updates and board moves change
its own copy and are gone when it is.

Field updates speak the Azure field names the handler layer sends
(System.State, System.AssignedTo, Microsoft.VSTS.Common.Priority, ...): None
leaves a field, and "" clears the assignee and the description, as on the
real trackers. Each board's columns are its states in workflow order, Removed
left out, so a board move also sets the state and a state change moves the
card.

What only real trackers did before (spec next-ui-build-7, D1):
- **A split column:** Agile's working board (Stories) splits its Active
  column into Doing and Done (split_columns). DONE_HALF's two stories sit in
  its Done half: board_column_done 1. A move clears it, as Azure's does, and
  so does a state change that takes the card to another column.
- **Open in tracker:** get_work_item_url gives the item's page under SITE, a
  host no one can register (.invalid, RFC 2606).
- **A refused item:** REFUSED_ID refuses every move and every state change
  with REFUSED_MESSAGE, as Azure's rule texts read, and an update that asks
  for one saves nothing (one update, as Azure's is one PATCH). An update of
  its other fields saves.
- **A Jira-like Demo:** a customer whose tracker_project is HELPDESK gets a
  DemoJiraProvider, under the same provider key, so the tracker types stay
  as they are. It is built as jira.py builds a Jira project: no process,
  Epic → Story → Sub-task, the statuses are every type's columns, a move is
  a workflow transition and the titles carry a key. Its own 12 items' ids
  start at 101, so they repeat the Webshop's.
- **After a move** (spec next-ui-build-7 D17's Q28, Q32): move_to_column
  tells the item's state after it, as Azure's answer does (the column's
  state; the Helpdesk's status), and the Helpdesk names its Done category's
  statuses (done_statuses: DONE_STATUSES), as jira.py does; the Azure-like
  Demo names none.

What build 8 added (spec next-ui-build-8, D1):
- **Images:** both flavours take attachments; the Helpdesk only on an
  existing issue (attachments_require_item), as Jira, so an add stages its
  images. Each connection keeps its uploads in memory, so every engine (one
  per user) has its own. Their URLs take the real trackers' path shapes under
  SITE (the Webshop's ATTACHMENT_PATH, the Helpdesk's JIRA_ATTACHMENT_PATH),
  so the rules that find Azure's and Jira's images find them too.
  owns_attachment_url answers only a URL of that shape whose upload this
  connection holds; fetch_attachment gives (bytes, content type) as azure.py
  and jira.py do.
- **A seeded image:** SEEDED_IMAGE, a small PNG drawn in code, is in the
  Webshop's store from the start; Feature SEEDED_IMAGE_ITEM's description and
  its one comment show it.
- **Branches** (the Webshop flavour only, as Azure Repos): REPOSITORIES in
  the Webshop project, each with main (its default) and develop; Data
  Platform has none. create_branch keeps the branch in memory and links it to
  the item (its "branches"); a name the repository has is refused.
- **Tags:** an item keeps them as the tracker would receive them, under its
  "tags": the Webshop the System.Tags text as sent, the Helpdesk the labels
  list jira.py makes of it. Nothing shows them: the work-item frame has no
  tags column.
- **A refused initial column:** an item created on this connection refuses
  its first board move, the add's initial column, when that goes to its
  type's last column (NEW_ITEM_COLUMN_MESSAGE), so an add's initial column
  can fail after the create. After that first move, refused or not, it moves
  as any other. The Helpdesk's moves are transitions and refuse nothing new.
"""

import mimetypes
import re
import struct
import threading
import time
import uuid
import zlib
from urllib.parse import quote, unquote, urlsplit

import pandas as pd

from .base import TrackerCapabilities, TrackerProvider, WORK_ITEM_COLUMNS
from .process import AGILE, COMPLETED, IN_PROGRESS, PROPOSED, REMOVED, Level, Process
from .registry import register_provider

WEBSHOP, DATA_PLATFORM = "Webshop", "Data Platform"

HELPDESK = "Helpdesk"
"""The Jira-like Demo's one project: a customer whose tracker_project names it
gets a DemoJiraProvider."""

SITE = "https://demo.invalid"
"""Where the items' pages would be (get_work_item_url)."""

_BASIC_STATES = {"To Do": PROPOSED, "Doing": IN_PROGRESS, "Done": COMPLETED}

# Azure DevOps' Basic process: Epics, Issues, and Tasks below them.
BASIC = Process(
    levels=(Level("Epics", ("Epic",)), Level("Issues", ("Issue",)),
            Level("Tasks", ("Task",), tasks=True)),
    states={"Epic": _BASIC_STATES, "Issue": _BASIC_STATES, "Task": _BASIC_STATES},
)

PROCESSES = {WEBSHOP: AGILE, DATA_PLATFORM: BASIC}

# The people items are assigned to; list_members offers them.
PEOPLE = ("Alex Demo", "Robin Demo", "Sam Demo")

# The comments' author: the demo connection's own user.
COMMENT_AUTHOR = "Demo user"

# (id, project, type, title, state, parent, assigned to, priority, changed)
_ITEMS = (
    (101, WEBSHOP, "Epic", "Checkout redesign", "Active", None, "Alex Demo", 1,
     "2026-10-05T08:30:00Z"),
    (102, WEBSHOP, "Feature", "One-page checkout", "Active", 101, "Alex Demo", 1,
     "2026-10-12T09:10:00Z"),
    (103, WEBSHOP, "User Story", "Show the order summary beside the payment form", "Active",
     102, "Alex Demo", 2, "2026-11-20T13:45:00Z"),
    (104, WEBSHOP, "Task", "Build the summary component", "Active", 103, "Alex Demo", 2,
     "2026-11-24T10:05:00Z"),
    (105, WEBSHOP, "Task", "Write tests for the summary", "New", 103, "", 3,
     "2026-11-24T10:20:00Z"),
    (106, WEBSHOP, "User Story", "Save the delivery address for next time", "New", 102, "",
     3, "2026-10-28T15:00:00Z"),
    (107, WEBSHOP, "User Story", "Check postal codes while typing", "Resolved", 102,
     "Robin Demo", 2, "2026-11-27T11:30:00Z"),
    (108, WEBSHOP, "Feature", "Payment options", "New", 101, "", 2,
     "2026-10-12T09:40:00Z"),
    (109, WEBSHOP, "User Story", "Pay by invoice", "Active", 108, "", 2,
     "2026-10-30T14:15:00Z"),
    (110, WEBSHOP, "User Story", "Remember the last payment method", "Closed", 108,
     "Robin Demo", 3, "2026-11-06T16:50:00Z"),
    (111, WEBSHOP, "Epic", "Product search", "New", None, "", 2, "2026-10-07T08:00:00Z"),
    (112, WEBSHOP, "Feature", "Search suggestions", "New", 111, "", 2,
     "2026-10-14T10:30:00Z"),
    (113, WEBSHOP, "User Story", "Suggest products while typing", "Active", 112,
     "Sam Demo", 2, "2026-11-03T09:00:00Z"),
    (114, WEBSHOP, "User Story", "Highlight the matched words", "Removed", 112, "", 4,
     "2026-11-10T12:00:00Z"),
    (115, WEBSHOP, "Epic", "Faster product pages", "Closed", None, "Sam Demo", 2,
     "2026-10-31T17:00:00Z"),
    (116, WEBSHOP, "Feature", "Load images on demand", "Closed", 115, "Sam Demo", 2,
     "2026-10-31T16:40:00Z"),
    (117, WEBSHOP, "User Story", "Load product images on scroll", "Closed", 116,
     "Sam Demo", 2, "2026-10-29T15:20:00Z"),
    (118, WEBSHOP, "Task", "Measure the page load before and after", "Closed", 117,
     "Sam Demo", 3, "2026-10-29T15:25:00Z"),
    (201, DATA_PLATFORM, "Epic", "Sales reporting", "Doing", None, "Robin Demo", 1,
     "2026-10-06T08:15:00Z"),
    (202, DATA_PLATFORM, "Issue", "Load the daily orders into the warehouse", "Doing", 201,
     "Robin Demo", 1, "2026-11-25T09:30:00Z"),
    (203, DATA_PLATFORM, "Task", "Map the order columns", "Done", 202, "Robin Demo", 2,
     "2026-11-18T14:00:00Z"),
    (204, DATA_PLATFORM, "Task", "Schedule the nightly load", "Doing", 202, "Robin Demo", 2,
     "2026-11-26T08:45:00Z"),
    (205, DATA_PLATFORM, "Issue", "Monthly sales dashboard", "To Do", 201, "", 2,
     "2026-10-20T10:00:00Z"),
    (206, DATA_PLATFORM, "Issue", "Duplicate rows in the customer list", "Done", 201,
     "Sam Demo", 1, "2026-11-12T13:10:00Z"),
    (207, DATA_PLATFORM, "Epic", "Data quality", "To Do", None, "", 2,
     "2026-10-08T11:00:00Z"),
    (208, DATA_PLATFORM, "Issue", "Alert when a load fails", "To Do", 207, "", 2,
     "2026-11-04T09:20:00Z"),
    (209, DATA_PLATFORM, "Task", "Pick an alert channel", "To Do", 208, "", 3,
     "2026-11-04T09:25:00Z"),
    (210, DATA_PLATFORM, "Issue", "Check row counts after each load", "Doing", 207,
     "Alex Demo", 2, "2026-11-28T10:40:00Z"),
    (211, DATA_PLATFORM, "Epic", "Archive old data", "Done", None, "Sam Demo", 3,
     "2026-10-27T15:30:00Z"),
    (212, DATA_PLATFORM, "Issue", "Move orders older than five years", "Done", 211,
     "Sam Demo", 3, "2026-10-27T15:10:00Z"),
)

SPLIT_COLUMNS = frozenset({"Active"})
"""The columns of Agile's working board (Stories) split into Doing and Done;
no other board splits one."""

DONE_HALF = frozenset({109, 113})
"""The Webshop stories in the Done half of Active (board_column_done 1), till
a move takes them out."""

REFUSED_ID = 107
"""The Webshop story that refuses every move and every state change."""

REFUSED_MESSAGE = "The field Acceptance Criteria must have a value."
"""What it answers then, as Azure DevOps words a rule that a save breaks."""

NEW_ITEM_COLUMN_MESSAGE = "Demo: a new item can't start in {column}"
"""What an item created on this connection answers when its first move goes
to its type's last column (Closed on Agile, Done on Basic)."""

ATTACHMENT_PATH = "/_apis/wit/attachments/"
"""Where the Webshop's uploads live under SITE, as Azure DevOps' do under an
organisation."""

JIRA_ATTACHMENT_PATH = "/rest/api/3/attachment/content/"
"""Where the Helpdesk's uploads live under SITE, as Jira Cloud's do under a
site."""

REPOSITORIES = {WEBSHOP: ("webshop", "webshop-infra")}
"""The git repositories per project (none in Data Platform), each starting
with REPOSITORY_BRANCHES."""

REPOSITORY_BRANCHES = ("main", "develop")
"""Every repository's branches at the start, its default first."""


def _png(width: int, height: int, pixel) -> bytes:
    """A PNG of `width` × `height` RGB pixels, `pixel(x, y)` giving each."""
    def chunk(kind: bytes, data: bytes) -> bytes:
        return (struct.pack(">I", len(data)) + kind + data
                + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF))

    rows = b"".join(
        b"\x00" + bytes(c for x in range(width) for c in pixel(x, y)) for y in range(height))
    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)  # 8-bit RGB
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
            + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b""))


def _sketch_pixel(x: int, y: int) -> tuple:
    """The seeded sketch: a search box and three suggestions below it, the
    first one marked."""
    ground, line, box, text = (248, 250, 252), (100, 116, 139), (255, 255, 255), (148, 163, 184)
    if 4 <= x <= 59 and 4 <= y <= 13:  # the search box
        if x in (4, 59) or y in (4, 13):
            return line
        return text if 8 <= x <= 30 and 8 <= y <= 9 else box
    for top, length, fill in ((17, 34, (191, 219, 254)), (25, 26, (226, 232, 240)),
                              (33, 40, (226, 232, 240))):
        if 4 <= x <= 59 and top <= y <= top + 5:
            return text if 8 <= x <= 8 + length and top + 2 <= y <= top + 3 else fill
    return ground


SEEDED_IMAGE = _png(64, 40, _sketch_pixel)
"""A small made-up PNG, in the Webshop's store from the start."""

SEEDED_IMAGE_ID = "5eeded00-0000-4000-8000-000000000112"
SEEDED_IMAGE_URL = f"{SITE}{ATTACHMENT_PATH}{SEEDED_IMAGE_ID}"

SEEDED_IMAGE_ITEM = 112
"""The Webshop feature whose description and one comment show SEEDED_IMAGE:
no other test reads either."""

SEEDED_IMAGE_COMMENT = {
    "author": "Sam Demo", "date": "2026-10-14T10:25:00Z",
    "text": f"The sketch from the review:\n\n![image]({SEEDED_IMAGE_URL})",
}
"""SEEDED_IMAGE_ITEM's one comment at the start."""


def _content_type(file_name, content: bytes) -> str:
    """An upload's type, as a tracker serves it back: a raster image's by
    its first bytes, else by its name, else application/octet-stream."""
    head = content[:12]
    for magic, kind in ((b"\x89PNG\r\n\x1a\n", "image/png"), (b"\xff\xd8\xff", "image/jpeg"),
                        (b"GIF87a", "image/gif"), (b"GIF89a", "image/gif")):
        if head.startswith(magic):
            return kind
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    return mimetypes.guess_type(str(file_name or ""))[0] or "application/octet-stream"


def _labels(tags) -> list:
    """Jira's labels from System.Tags text, as jira.py's _translate_fields
    makes them: split on ";" and ",", spaces as "-"."""
    return [t.strip().replace(" ", "-") for t in re.split(r"[;,]", str(tags or "")) if t.strip()]


# The Azure field names the handler layer writes → the item's keys.
_FIELDS = {
    "System.Title": "title",
    "System.State": "state",
    "System.Description": "description",
    "System.AssignedTo": "assigned_to",
    "Microsoft.VSTS.Common.Priority": "priority",
    "System.Tags": "tags",
}

_CLEARABLE = frozenset({"System.AssignedTo", "System.Description"})
"""The fields "" clears, as Azure's and Jira's updates clear them (spec
next-ui-build-7, D6 c): unassigned, an empty description."""


def _changes(fields) -> dict:
    """The fields an update writes: None leaves a field, and so does "",
    except in _CLEARABLE, where it clears the field."""
    return {name: value for name, value in (fields or {}).items()
            if value is not None and (value != "" or name in _CLEARABLE)}


def _now() -> str:
    """The demo tracker's own clock, as a changed date: UTC, ISO."""
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _stamp(value) -> str:
    """An ISO date-time cut to seconds, without an offset (UTC): the sync's
    watermarks and the items' changed dates compare as text."""
    return str(value or "")[:19]


def _project_name(value) -> str | None:
    """A stored tracker_project value as a name, or None for the
    sentinels of 'no value' (None, NaN, '', 'none', 'null')."""
    try:
        if value is None or pd.isna(value):
            return None
    except (TypeError, ValueError):
        pass
    text = str(value).strip()
    return text if text and text.lower() not in ("none", "null", "nan") else None


def _new_items() -> dict:
    """A fresh copy of the made-up items, by id: SEEDED_IMAGE_ITEM's
    description and comment show the seeded image."""
    items = {
        wid: {
            "id": wid, "project": project, "type": wtype, "title": title, "state": state,
            "parent_id": parent, "assigned_to": assigned, "priority": priority,
            "changed_date": changed, "tags": "",
            "description": f"{title}. A made-up work item of the Demo tracker.",
            "board_column": _column_for(PROCESSES[project], wtype, state),
            "board_column_done": int(wid in DONE_HALF),
            "comments": [], "branches": [],
        }
        for wid, project, wtype, title, state, parent, assigned, priority, changed in _ITEMS
    }
    seeded = items[SEEDED_IMAGE_ITEM]
    seeded["description"] += f"\n\nThe list as sketched:\n\n![image]({SEEDED_IMAGE_URL})"
    seeded["comments"].append(dict(SEEDED_IMAGE_COMMENT))
    return items


def _new_repositories() -> dict:
    """A fresh copy of the git repositories, by project: [{id, name,
    default_branch, project_id, branches}]."""
    return {
        project: [
            {"id": f"demo-repo-{name}", "name": name,
             "default_branch": REPOSITORY_BRANCHES[0],
             "project_id": f"demo-project-{project.lower().replace(' ', '-')}",
             "branches": list(REPOSITORY_BRANCHES)}
            for name in names
        ]
        for project, names in REPOSITORIES.items()
    }


def _columns(process: Process, wtype) -> list:
    """The columns of the board `wtype` lives on: its states in workflow
    order, Removed left out. Empty on the task level, which has no board."""
    if process.board(wtype) is None:
        return []
    return [s for s, c in process.states.get(wtype, {}).items() if c != REMOVED]


def _column_for(process: Process, wtype, state) -> str:
    """An item's board column: its state, where that is a column."""
    return state if state in _columns(process, wtype) else ""


@register_provider
class DemoProvider(TrackerProvider):
    """One customer's connection to the Demo tracker: made-up items, in memory."""

    provider_key = "demo"
    display_name = "Demo"

    attachment_path = ATTACHMENT_PATH
    """Where this flavour's uploads live under SITE."""

    def __init__(self, log, project_name=None):
        self.log = log
        self.customer_name = ""
        self.configured_project = _project_name(project_name)
        self.project_name = None  # the main project, after connect()
        self.projects: list = []
        self.available_projects: list = []
        self._lock = threading.RLock()  # syncs and edits run in worker threads
        self._items = self._made_up_items()
        self._created: set = set()  # created here, their first move to come
        self._attachments: dict = self._made_up_attachments()  # id → (bytes, type)
        self._repositories: dict = _new_repositories()

    def _made_up_items(self) -> dict:
        """The items this provider starts from, by id."""
        return _new_items()

    def _made_up_attachments(self) -> dict:
        """The uploads this provider starts with: the seeded image."""
        return {SEEDED_IMAGE_ID: (SEEDED_IMAGE, "image/png")}

    @classmethod
    def type_hierarchy(cls) -> tuple:
        """The class default (Agile); each project's own: process(project)."""
        return AGILE.types

    @classmethod
    def capabilities(cls) -> TrackerCapabilities:
        return TrackerCapabilities(
            board_columns=True, hierarchy=True, comments=True, attachments=True,
            branches=True)

    @classmethod
    def from_customer_row(cls, row, log):
        """Build from a customers row: no credentials needed, so never None.
        `tracker_project` names the main project (default: WEBSHOP); HELPDESK
        gives the Jira-like Demo, a DemoJiraProvider."""
        project = _project_name(row.get("tracker_project"))
        kind = DemoJiraProvider if project == HELPDESK else DemoProvider
        provider = kind(log, project_name=project)
        provider.customer_name = str(row.get("customer_name") or "")
        return provider

    # ── connection ────────────────────────────────────────────────────────
    def connect(self):
        """Always works: both projects, the configured one first."""
        self.available_projects = list(PROCESSES)
        main = self.configured_project
        if main not in PROCESSES:
            if main:
                self.log.warning(f"Demo project '{main}' does not exist; using '{WEBSHOP}'")
            main = WEBSHOP
        self.project_name = main
        self.projects = [main] + [p for p in PROCESSES if p != main]

    def _target_project(self, project=None) -> str:
        """`project` when it is one of this customer's, else the main one."""
        if project in PROCESSES:
            return project
        return self.project_name or WEBSHOP

    def process(self, project=None):
        """The process of `project`, one of this customer's (default: the main one)."""
        return PROCESSES[self._target_project(project)]

    def project_for(self, work_item_id=None) -> str:
        """The project a work item lives in (the main one when unknown)."""
        item = self._items.get(self._id(work_item_id))
        return item["project"] if item else self._target_project()

    def state_options(self) -> list:
        return self.process().state_options()

    def split_columns(self, board_type, project=None) -> set:
        """The columns of a board split into Doing and Done: SPLIT_COLUMNS on
        Agile's working board (Stories), none on any other. `board_type`
        names the board, as get_board_columns_via_team_autodetect takes it
        (none: the working level's), in `project` (default: the main one)."""
        process = self.process(project)
        name = board_type or process.board(process.working_type)
        if process is AGILE and name == AGILE.board(AGILE.working_type):
            return set(SPLIT_COLUMNS)
        return set()

    def list_members(self):
        return (True, sorted(PEOPLE))

    # ── git branches ──────────────────────────────────────────────────────
    def _repository(self, repo_id, project=None) -> dict | None:
        """The repository `repo_id` of `project` (default: the main one).
        With the lock held."""
        repos = self._repositories.get(self._target_project(project), [])
        return next((r for r in repos if r["id"] == repo_id), None)

    def list_repositories(self, project=None) -> list:
        """The repositories of `project` (default: the main one) as
        azure.py lists them, the one named like the project first: [{id,
        name, default_branch, project_id}]. None in Data Platform."""
        target = self._target_project(project)
        with self._lock:
            repos = [{k: r[k] for k in ("id", "name", "default_branch", "project_id")}
                     for r in self._repositories.get(target, [])]
        return sorted(repos, key=lambda r: (r["name"].lower() != target.lower(),
                                            r["name"].lower()))

    def list_branches(self, repo_id, project=None) -> list:
        """A repository's branch names, main / master first, as azure.py
        sorts them; [] for a repository `project` has not."""
        with self._lock:
            repo = self._repository(repo_id, project)
            names = list(repo["branches"]) if repo else []
        return sorted(names, key=lambda n: (n not in ("main", "master"), n.lower()))

    def create_branch(self, repo_id, project_id, branch_name, source_branch,
                      work_item_id=None):
        """Make a branch at the source branch's tip, in the work item's
        project's repository (the main project's without an item), and link
        it to the item, as azure.py does: (ok, message) in its words. A name
        the repository has, its case aside, is refused."""
        name = str(branch_name or "").strip().strip("/")
        source = str(source_branch or "").strip().replace("refs/heads/", "")
        with self._lock:
            project = self.project_for(work_item_id)
            repo = self._repository(repo_id, project)
            if repo is None:
                return (False, f"Could not read the repo: {project} has no repository "
                               f"'{repo_id}'")
            if not name:
                return (False, "Branch create refused: the branch has no name")
            if source not in repo["branches"]:
                return (False, f"Source branch '{source}' not found")
            if name.lower() in {b.lower() for b in repo["branches"]}:
                return (False, f"Branch create refused: a branch named '{name}' already "
                               f"exists in {repo['name']}")
            repo["branches"].append(name)
            if work_item_id and project_id:
                item = self._items.get(self._id(work_item_id))
                if item is None:
                    return (True, f"Branch '{name}' created, but linking it to "
                                  f"#{work_item_id} failed: {self._missing(work_item_id)}")
                item["branches"].append({"repository": repo["name"], "branch": name})
                item["changed_date"] = _now()
        self.log.info(f"Demo tracker: created branch '{name}' (linked to #{work_item_id})")
        return (True, f"Branch '{name}' created and linked")

    # ── data ──────────────────────────────────────────────────────────────
    def fetch_work_items(self, min_id=None, min_changed_date=None):
        """The items as the canonical work-item frame: all of them, or with
        `min_id` / `min_changed_date` only those created or changed since."""
        since = _stamp(min_changed_date) if min_changed_date else None

        def wanted(item) -> bool:
            if min_id is None and since is None:
                return True
            newer = min_id is not None and item["id"] > int(min_id)
            changed = since is not None and _stamp(item["changed_date"]) > since
            return newer or changed

        with self._lock:
            rows = [
                {
                    "customer_name": self.customer_name,
                    "type": item["type"],
                    "id": item["id"],
                    "title": item["title"],
                    "state": item["state"],
                    "parent_id": item["parent_id"],
                    "board_column": item["board_column"],
                    "board_column_done": item["board_column_done"],
                    "assigned_to": item["assigned_to"],
                    "changed_date": item["changed_date"],
                    "priority": item["priority"],
                    "description": item["description"][:2000],
                    "project": item["project"],
                }
                for item in self._items.values() if wanted(item)
            ]
        return pd.DataFrame(rows, columns=WORK_ITEM_COLUMNS)

    @staticmethod
    def _id(work_item_id):
        try:
            return int(work_item_id)
        except (TypeError, ValueError):
            return None

    def _missing(self, work_item_id) -> str:
        return f"Work item with ID {work_item_id} does not exist."

    def get_work_item_description(self, work_item_id):
        with self._lock:
            item = self._items.get(self._id(work_item_id))
            if item is None:
                return (False, self._missing(work_item_id), "markdown", {})
            live = {
                "board_column": item["board_column"],
                "board_column_done": item["board_column_done"],
                "state": item["state"],
                "assigned_to": item["assigned_to"],
                "priority": item["priority"],
                "changed_date": item["changed_date"],
            }
            return (True, item["description"], "markdown", live)

    def get_work_item_url(self, work_item_id):
        """The item's page under SITE, built as Azure DevOps' is:
        <site>/<project>/_workitems/edit/<id>, the project URL-quoted. None
        for an id that is not a number."""
        wid = self._id(work_item_id)
        if wid is None:
            return None
        return f"{SITE}/{quote(self.project_for(wid), safe='')}/_workitems/edit/{wid}"

    # ── mutations ─────────────────────────────────────────────────────────
    def create_item(
        self, type_key, title, description=None, additional_fields=None,
        markdown=False, parent=None, project=None,
    ):
        """Create an item of `type_key` in `project` (default: the main one);
        the root level takes no parent. Its state is the one given, else the
        type's first; its tags the System.Tags text as sent. Its first board
        move, to its type's last column, is refused (set_board_column)."""
        target = self._target_project(project)
        process = PROCESSES[target]
        states = process.states.get(type_key)
        if not states:
            return (False, f"{target} has no work item type '{type_key}'")
        fields = additional_fields or {}
        state = fields.get("System.State") or next(iter(states))
        if state not in states:
            return (False, f"'{state}' is not a state of {type_key}")
        with self._lock:
            if type_key in process.root_types:
                parent = None
            elif parent is not None and self._id(parent) not in self._items:
                return (False, f"Parent work item {parent} does not exist.")
            wid = max(self._items) + 1
            self._items[wid] = {
                "id": wid, "project": target, "type": type_key, "title": str(title),
                "state": state, "parent_id": self._id(parent),
                "assigned_to": str(fields.get("System.AssignedTo") or ""),
                "priority": self._priority(fields.get("Microsoft.VSTS.Common.Priority")),
                "changed_date": _now(), "tags": str(fields.get("System.Tags") or ""),
                "description": str(description or ""),
                "board_column": _column_for(process, type_key, state),
                "board_column_done": 0,
                "comments": [], "branches": [],
            }
            self._created.add(wid)
        self.log.info(f"Demo tracker: created {type_key} {wid} in {target}")
        return (True, f"Created {type_key} with ID {wid}")

    @staticmethod
    def _priority(value):
        return None if value in (None, "") else int(value)

    def _stored(self, key, value):
        """A field update's value as the item keeps it: the priority a
        number, the rest as text."""
        return self._priority(value) if key == "priority" else str(value)

    def update_work_item_fields(self, work_item_id, fields, markdown=False):
        """Update an item from Azure field names. None leaves a field, and ""
        clears the assignee and the description, as Azure's client does; ""
        in any other field leaves it too (_changes). A new state moves the
        card to its column (out of a Done half, when that is another column).
        REFUSED_ID refuses a new state, and then saves nothing."""
        changes = _changes(fields)
        unknown = sorted(set(changes) - set(_FIELDS))
        if unknown:
            return (False, f"The Demo tracker has no field {', '.join(unknown)}")
        with self._lock:
            item = self._items.get(self._id(work_item_id))
            if item is None:
                return (False, self._missing(work_item_id))
            if not changes:
                return (True, f"No changes needed for work item {work_item_id}")
            process = PROCESSES[item["project"]]
            state = changes.get("System.State")
            if state is not None and state not in process.states.get(item["type"], {}):
                return (False, f"'{state}' is not a state of {item['type']}")
            if state is not None and state != item["state"] and item["id"] == REFUSED_ID:
                return (False, REFUSED_MESSAGE)
            for name, value in changes.items():
                key = _FIELDS[name]
                item[key] = self._stored(key, value)
            if state is not None:
                column = _column_for(process, item["type"], state)
                if column != item["board_column"]:
                    item["board_column"], item["board_column_done"] = column, 0
            item["changed_date"] = _now()
        return (True, f"Updated work item {work_item_id} successfully")

    def set_board_column(self, work_item_id, column_name):
        """Move an item's card; the column is a state, so the state follows.
        The card leaves a Done half: Azure's move sets the column's Done
        field false. REFUSED_ID refuses a move to another column. An item
        created on this connection refuses its first move, an add's initial
        column, when it goes to its type's last column
        (NEW_ITEM_COLUMN_MESSAGE); after that first call, refused or not, it
        moves as any other."""
        with self._lock:
            item = self._items.get(self._id(work_item_id))
            if item is None:
                return (False, self._missing(work_item_id))
            first_move = item["id"] in self._created
            self._created.discard(item["id"])
            process = PROCESSES[item["project"]]
            board = process.board(item["type"])
            if board is None:
                return (False, f"{item['type']} {work_item_id} has no board column")
            columns = _columns(process, item["type"])
            if column_name not in columns:
                return (False, f"No column '{column_name}' on the {board} board")
            if first_move and column_name == columns[-1]:
                return (False, NEW_ITEM_COLUMN_MESSAGE.format(column=column_name))
            if column_name != item["board_column"] and item["id"] == REFUSED_ID:
                return (False, REFUSED_MESSAGE)
            item["board_column"] = item["state"] = column_name
            item["board_column_done"] = 0
            item["changed_date"] = _now()
        return (True, f"Moved work item {work_item_id} to '{column_name}'")

    def move_to_column(self, work_item_id, column_name) -> tuple:
        """set_board_column's move, telling the item's state after it, as
        Azure's answer tells it: the column's state here, the status on the
        Helpdesk (DemoJiraProvider). None when the move was refused."""
        with self._lock:
            ok, message = self.set_board_column(work_item_id, column_name)
            item = self._items.get(self._id(work_item_id))
            return (ok, message, item["state"] if ok and item is not None else None)

    def get_board_columns_via_team_autodetect(self, board_type: str = None,
                                              project: str = None) -> tuple:
        """(True, columns) of the board named `board_type` in `project` (the
        main one by default; no name: its working level's board)."""
        target = self._target_project(project)
        process = PROCESSES[target]
        name = board_type or process.board(process.working_type)
        level = next((lv for lv in process.levels if lv.name == name and not lv.tasks), None)
        if level is None:
            return (False, f"No board '{name}' in {target}")
        return (True, _columns(process, level.types[0]))

    # ── comments ──────────────────────────────────────────────────────────
    def add_comment_to_work_item(self, work_item_id, comment_text):
        with self._lock:
            item = self._items.get(self._id(work_item_id))
            if item is None:
                return (False, self._missing(work_item_id))
            item["comments"].append(
                {"author": COMMENT_AUTHOR, "date": _now(), "text": str(comment_text or "")})
        self.log.info(f"Demo tracker: comment added to {work_item_id}")
        return (True, "Comment added successfully.")

    def get_work_item_comments(self, work_item_id):
        """(True, comments newest first) or (False, message)."""
        with self._lock:
            item = self._items.get(self._id(work_item_id))
            if item is None:
                return (False, self._missing(work_item_id))
            return (True, [dict(c) for c in reversed(item["comments"])])

    # ── attachments ───────────────────────────────────────────────────────
    def _keep(self, file_name, content) -> str:
        """Keep an upload in memory; its URL under SITE."""
        data = bytes(content)
        attachment_id = str(uuid.uuid4())
        with self._lock:
            self._attachments[attachment_id] = (data, _content_type(file_name, data))
        self.log.info(f"Demo tracker: attachment '{file_name}' kept ({len(data)} bytes)")
        return f"{SITE}{self.attachment_path}{attachment_id}"

    def upload_attachment(self, file_name, content, work_item_id=None, project=None):
        """Keep the bytes and return their URL, as azure.py does: Azure's
        attachments belong to a project, so no work item is needed."""
        return self._keep(file_name, content)

    def _attachment_id(self, url) -> str | None:
        """The upload id in `url` when it has this flavour's shape (SITE,
        then attachment_path and one segment), else None."""
        if not self.owned_url(url, SITE, prefix=self.attachment_path):
            return None
        rest = unquote(urlsplit(str(url)).path)[len(self.attachment_path):]
        return rest if rest and "/" not in rest else None

    def owns_attachment_url(self, url) -> bool:
        """True only for this flavour's URL shape with an upload this
        connection holds: the manager then asks the connection that has it."""
        attachment_id = self._attachment_id(url)
        with self._lock:
            return attachment_id is not None and attachment_id in self._attachments

    def fetch_attachment(self, url):
        """(bytes, content type) of an upload this connection holds, as
        azure.py and jira.py answer; None for any other URL."""
        if not self.owns_attachment_url(url):
            return None
        with self._lock:
            return self._attachments.get(self._attachment_id(url))


# ── the Jira-like Demo ────────────────────────────────────────────────────

JIRA_TYPES = ("Epic", "Story", "Sub-task")
"""Its levels root → leaf, as jira.py names Jira's issue types. Story is the
level people work at; with no process there is no task level."""

STATUSES = ("To Do", "In Progress", "In Review", "Done")
"""Every type's statuses in workflow order, which are also its board's
columns, as on Jira's (the status is the column)."""

DONE_STATUSES = frozenset({"Done"})
"""The statuses in Jira's done category: board_column_done 1, as jira.py's
fetch reads it from the status category."""

WORKFLOW = {"In Review": ("In Progress", "Done")}
"""The statuses a status may move to, where its workflow limits them. From
any other status every other one can be reached."""

HELP_KEY, KEY_OFFSET = "HELP", 17
"""An item's key is HELP-<id + KEY_OFFSET> (HELP-118 for 101): numbered apart
from its id, as a Jira issue's key is from its internal id."""

# (id, type, summary, status, parent, assigned to, priority, changed)
_HELPDESK_ITEMS = (
    (101, "Epic", "Customer portal", "In Progress", None, "Alex Demo", 2,
     "2026-10-09T08:20:00Z"),
    (102, "Story", "Reset a password without calling support", "In Review", 101,
     "Robin Demo", 2, "2026-11-26T14:10:00Z"),
    (103, "Sub-task", "Send the reset link by email", "Done", 102, "Robin Demo", 3,
     "2026-11-19T10:30:00Z"),
    (104, "Sub-task", "Expire the link after an hour", "In Progress", 102, "Robin Demo", 3,
     "2026-11-25T09:15:00Z"),
    (105, "Story", "Show open tickets on the start page", "To Do", 101, "", 3,
     "2026-10-21T13:00:00Z"),
    (106, "Story", "Attach files to a ticket", "In Progress", 101, "Sam Demo", 2,
     "2026-11-27T11:45:00Z"),
    (107, "Sub-task", "Limit the size of an attached file", "To Do", 106, "", None,
     "2026-11-27T11:50:00Z"),
    (108, "Epic", "Faster first answers", "To Do", None, "", 2, "2026-10-13T09:00:00Z"),
    (109, "Story", "Suggest help articles while typing", "To Do", 108, "Alex Demo", 3,
     "2026-11-05T15:30:00Z"),
    (110, "Story", "Reply automatically outside office hours", "Done", 108, "Sam Demo", 4,
     "2026-11-13T16:00:00Z"),
    (111, "Epic", "Ticket tags", "Done", None, "Sam Demo", 3, "2026-10-30T12:20:00Z"),
    (112, "Story", "Tag tickets by product", "Done", 111, "Sam Demo", 3,
     "2026-10-30T12:00:00Z"),
)


def _key(work_item_id) -> str:
    """An item's key: HELP-118 for 101."""
    return f"{HELP_KEY}-{int(work_item_id) + KEY_OFFSET}"


def _new_helpdesk_items() -> dict:
    """A fresh copy of the Helpdesk's made-up items, by id."""
    return {
        wid: {
            "id": wid, "project": HELPDESK, "type": wtype, "title": summary, "state": status,
            "parent_id": parent, "assigned_to": assigned, "priority": priority,
            "changed_date": changed, "tags": [],
            "description": f"{summary}. A made-up issue of the Jira-like Demo.",
            "board_column": status, "board_column_done": int(status in DONE_STATUSES),
            "comments": [],
        }
        for wid, wtype, summary, status, parent, assigned, priority, changed in _HELPDESK_ITEMS
    }


class DemoJiraProvider(DemoProvider):
    """One customer's connection to the Jira-like Demo: the Helpdesk project,
    as jira.py builds a Jira project. Not registered: DemoProvider's
    from_customer_row makes it, under the same provider key."""

    attachment_path = JIRA_ATTACHMENT_PATH

    @classmethod
    def type_hierarchy(cls) -> tuple:
        return JIRA_TYPES

    @classmethod
    def preferred_type(cls) -> str:
        # Sub-task is the leaf, but Story is the level people work at (as Jira's).
        return "Story"

    @classmethod
    def capabilities(cls) -> TrackerCapabilities:
        return TrackerCapabilities(
            board_columns=True, hierarchy=True, comments=True, attachments=True,
            attachments_require_item=True,  # per issue, as Jira's: an add stages them
            distinct_board_column=False)  # the status is the board column

    def _made_up_items(self) -> dict:
        return _new_helpdesk_items()

    def _made_up_attachments(self) -> dict:
        """None: the seeded image is the Webshop's."""
        return {}

    def _stored(self, key, value):
        """As the Webshop's, but the tags as Jira's labels (_labels)."""
        return _labels(value) if key == "tags" else super()._stored(key, value)

    # ── git branches (none: Jira's live outside its API) ──────────────────
    def list_repositories(self, project=None) -> list:
        return TrackerProvider.list_repositories(self, project)

    def list_branches(self, repo_id, project=None) -> list:
        return TrackerProvider.list_branches(self, repo_id, project)

    def create_branch(self, repo_id, project_id, branch_name, source_branch,
                      work_item_id=None):
        return TrackerProvider.create_branch(
            self, repo_id, project_id, branch_name, source_branch, work_item_id)

    # ── attachments (per issue) ───────────────────────────────────────────
    def upload_attachment(self, file_name, content, work_item_id=None, project=None):
        """Keep the bytes on an existing issue and return their URL, as
        jira.py does: None without an issue, or for one there is not."""
        if not work_item_id:
            self.log.warning("Jira attachments are per-issue — no work item given, skipped")
            return None
        with self._lock:
            known = self._id(work_item_id) in self._items
        if not known:
            self.log.error(f"Jira attachment upload failed for {work_item_id}: "
                           f"{self._missing(work_item_id)}")
            return None
        return self._keep(file_name, content)

    # ── connection ────────────────────────────────────────────────────────
    def connect(self):
        """Always works: its one project, which its items do not name (as a
        Jira customer's, one project each). It lists every project the Demo
        tracker has, as a Jira connection lists its site's: the customer
        form offers one connection's list for all its tracker's customers
        (GET /api/trackers/{name}/projects)."""
        self.available_projects = [*PROCESSES, HELPDESK]
        self.project_name = HELPDESK
        self.projects = []

    def _target_project(self, project=None) -> str:
        return HELPDESK

    def process(self, project=None):
        """None: Jira has no process to read (levels from type_hierarchy)."""
        return None

    def project_for(self, work_item_id=None) -> str:
        return HELPDESK

    def state_options(self) -> list:
        return list(STATUSES)

    def split_columns(self, board_type, project=None) -> set:
        """None: Jira's columns are its statuses, none split."""
        return set()

    def done_statuses(self, project=None):
        """DONE_STATUSES: its statuses in Jira's Done category, as jira.py's
        done_statuses names a project's."""
        return DONE_STATUSES

    def get_board_columns_via_team_autodetect(self, board_type: str = None,
                                              project: str = None) -> tuple:
        """(True, STATUSES): every type's board has the statuses as columns."""
        return (True, list(STATUSES))

    # ── data ──────────────────────────────────────────────────────────────
    def fetch_work_items(self, min_id=None, min_changed_date=None):
        """The items as jira.py's fetch builds them: the key before the
        summary in the title, the status as the column, board_column_done
        from its category, no project. Incremental by the changed date only:
        `min_id` is ignored, as Jira's fetch ignores it."""
        since = _stamp(min_changed_date) if min_changed_date else None
        with self._lock:
            rows = [
                {
                    "customer_name": self.customer_name,
                    "type": item["type"],
                    "id": item["id"],
                    "title": f"{_key(item['id'])} {item['title']}".strip(),
                    "state": item["state"],
                    "parent_id": item["parent_id"],
                    "board_column": item["state"],
                    "board_column_done": int(item["state"] in DONE_STATUSES),
                    "assigned_to": item["assigned_to"],
                    "changed_date": item["changed_date"],
                    "priority": item["priority"],
                    "description": item["description"][:2000],
                    "project": None,
                }
                for item in self._items.values()
                if since is None or _stamp(item["changed_date"]) > since
            ]
        return pd.DataFrame(rows, columns=WORK_ITEM_COLUMNS)

    def get_work_item_description(self, work_item_id):
        """The description and the live fields jira.py reads: the status,
        the assignee and the priority."""
        with self._lock:
            item = self._items.get(self._id(work_item_id))
            if item is None:
                return (False, self._missing(work_item_id), "markdown", {})
            live = {"state": item["state"], "assigned_to": item["assigned_to"],
                    "priority": item["priority"]}
            return (True, item["description"], "markdown", live)

    # ── mutations ─────────────────────────────────────────────────────────
    def _transition(self, item, status_name) -> tuple:
        """Move `item` to the named status when its status's workflow allows
        it (WORKFLOW): (ok, message), worded as jira.py's _transition_to
        words them. With the lock held."""
        target = str(status_name or "").strip()
        current = item["state"]
        if current.lower() == target.lower():
            return (True, f"Already in '{current}'")
        allowed = WORKFLOW.get(current, tuple(s for s in STATUSES if s != current))
        match = next((s for s in allowed if s.lower() == target.lower()), None)
        if match is None:
            names = ", ".join(sorted(allowed))
            return (False,
                    f"The workflow allows no move from '{current}' to '{target}'"
                    + (f" (allowed: {names})" if names else ""))
        item["state"] = item["board_column"] = match
        item["board_column_done"] = int(match in DONE_STATUSES)
        item["changed_date"] = _now()
        return (True, f"Moved to '{target}'")

    def create_item(
        self, type_key, title, description=None, additional_fields=None,
        markdown=False, parent=None, project=None,
    ):
        """Create an issue of `type_key` in To Do, as jira.py does: a parent
        where given (none on an Epic), then a requested state as a transition,
        which, refused, is a warning in the message. Its tags are the labels
        jira.py makes of the System.Tags text (_labels)."""
        if type_key not in JIRA_TYPES:
            return (False, f"Jira create failed: Project {HELPDESK} has no issue type at "
                           f"the '{type_key}' level")
        fields = additional_fields or {}
        warnings = []
        with self._lock:
            if type_key == JIRA_TYPES[0]:
                parent = None
            elif parent is not None and self._id(parent) not in self._items:
                return (False, f"Jira create failed: Parent work item {parent} does not exist.")
            wid = max(self._items) + 1
            item = self._items[wid] = {
                "id": wid, "project": HELPDESK, "type": type_key, "title": str(title).strip(),
                "state": STATUSES[0], "parent_id": self._id(parent),
                "assigned_to": str(fields.get("System.AssignedTo") or ""),
                "priority": self._priority(fields.get("Microsoft.VSTS.Common.Priority")),
                "changed_date": _now(), "tags": _labels(fields.get("System.Tags")),
                "description": str(description or ""),
                "board_column": STATUSES[0], "board_column_done": 0,
                "comments": [],
            }
            state = fields.get("System.State")
            if state:
                ok, msg = self._transition(item, str(state))
                if not ok:
                    warnings.append(msg)
        msg = f"Created {type_key} with ID {wid} ({_key(wid)})"
        if warnings:
            msg += " — " + "; ".join(warnings)
        self.log.info(f"Demo tracker: {msg}")
        return (True, msg)

    def update_work_item_fields(self, work_item_id, fields, markdown=False):
        """Update an issue as jira.py does: the fields first, then a new state
        as a workflow transition. A transition the workflow refuses leaves
        the fields written and comes back as a warning in the message. None
        leaves a field, and "" clears the assignee and the description, as
        jira.py's update does (_changes)."""
        changes = _changes(fields)
        unknown = sorted(set(changes) - set(_FIELDS))
        if unknown:
            return (False, f"The Demo tracker has no field {', '.join(unknown)}")
        warnings = []
        with self._lock:
            item = self._items.get(self._id(work_item_id))
            if item is None:
                return (False, self._missing(work_item_id))
            state = changes.pop("System.State", None)
            if not changes and state is None:
                return (True, f"No changes needed for work item {work_item_id}")
            for name, value in changes.items():
                key = _FIELDS[name]
                item[key] = self._stored(key, value)
            if changes:
                item["changed_date"] = _now()
            if state is not None:
                ok, msg = self._transition(item, str(state))
                if not ok:
                    warnings.append(msg)
        msg = f"Updated work item {work_item_id}"
        if warnings:
            msg += " — " + "; ".join(warnings)
        self.log.info(f"Demo tracker: {msg}")
        return (True, msg)

    def set_board_column(self, work_item_id, column_name):
        """A board move is a workflow transition: the column is the status."""
        with self._lock:
            item = self._items.get(self._id(work_item_id))
            if item is None:
                return (False, self._missing(work_item_id))
            return self._transition(item, column_name)
