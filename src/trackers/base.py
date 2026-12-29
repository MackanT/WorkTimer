"""The tracker-provider contract.

A provider wraps one customer's connection to one issue tracker (Azure DevOps,
Jira, ...). The app consumes providers only through `TrackerManager`, which
multiplexes per customer — so a provider never needs to know about any other
customer or provider.

The load-bearing contract is `fetch_work_items()`: it must return a DataFrame
with exactly the `WORK_ITEM_COLUMNS` schema. Everything downstream (the board,
hierarchy, search, work-item pickers, reports) renders from that frame.
"""

import re
import unicodedata
from abc import ABC, abstractmethod
from dataclasses import dataclass

# Canonical work-item DataFrame schema — the contract every provider's
# fetch_work_items() must satisfy. Types: id/parent_id numeric (parent_id may
# be None/NaN), board_column_done 0/1 int, the rest strings (priority may be
# a numeric or None).
WORK_ITEM_COLUMNS = [
    "customer_name",
    "type",
    "id",
    "title",
    "state",
    "parent_id",
    "board_column",
    "board_column_done",
    "assigned_to",
    "changed_date",
    "priority",
    "description",  # plain-text (tags stripped, truncated) — for search only
    "project",  # the tracker project the item lives in (None if one per customer)
]

def board_key(customer: str, project: str | None = None) -> str:
    """A Board tab's key: the customer — or, for one of a customer's several
    tracker projects, 'Customer · Project'."""
    return f"{customer} · {project}" if project else customer


# Work-item levels root → leaf. Used as the fallback wherever no provider is
# connected (e.g. rendering the board type chips before any data loads).
DEFAULT_TYPE_HIERARCHY = ("Epic", "Feature", "User Story")

# Fallback state names where no provider can say better — matches the classic
# Azure DevOps Agile process the app's config historically assumed.
DEFAULT_STATE_OPTIONS = ("New", "Active", "Resolved", "Closed", "Removed")


@dataclass(frozen=True)
class TrackerCapabilities:
    """What a provider can do — lets the UI hide what a tracker can't offer
    instead of erroring (e.g. a provider with no board columns)."""

    board_columns: bool = True   # has a column-based board (drag-drop moves)
    hierarchy: bool = True       # parent/child work-item levels
    comments: bool = True        # read + post work-item comments
    attachments: bool = True     # upload/fetch attachments (image embedding)
    # Attachments live on an ITEM, not the project (Jira) — image upload is
    # only offered where a work item already exists (the update dialog).
    attachments_require_item: bool = False
    # False when state and board column are the SAME axis (Jira: status is
    # the column) — the UI then hides the redundant board-column input.
    distinct_board_column: bool = True
    # The tracker hosts git repos and can create a branch linked to a work
    # item (Azure Repos). Jira's branches live in Bitbucket/GitHub, out of
    # reach of its API — so the UI hides the button there.
    branches: bool = False


# Letters NFKD can't split into a plain letter and its accent.
_PLAIN_LETTERS = str.maketrans({"ø": "o", "æ": "ae", "ß": "ss", "đ": "d", "ł": "l"})


def _plain(text) -> str:
    """Lower-case text with its accents dropped: å ä ö → a a o, é → e."""
    text = unicodedata.normalize("NFKD", str(text or "").lower().translate(_PLAIN_LETTERS))
    return "".join(c for c in text if not unicodedata.combining(c))


def suggest_branch_name(item_type, item_id, title, template=None) -> str:
    """Branch name for a work item. With no template:
    '<level>/<id>-<title-slug>' ('User Story' → 'story'). A template (the
    tracker's per-type "Branch name template" setting) may place
    {{type}}, {{id}} and {{title}} freely, e.g. 'feat/{{id}}-{{title}}'.
    Editable in the dialog — a starting point, not an enforced convention."""
    words = _plain(item_type).strip().split()
    type_part = re.sub(r"[^a-z0-9]+", "", words[-1]) if words else ""
    slug = re.sub(r"[^a-z0-9]+", "-", _plain(title)).strip("-")[:40]
    slug = slug.rstrip("-")
    tpl = str(template or "").strip()
    if tpl:
        out = re.sub(r"\{\{\s*type\s*\}\}", type_part or "item", tpl)
        out = re.sub(r"\{\{\s*id\s*\}\}", str(item_id), out)
        out = re.sub(r"\{\{\s*title\s*\}\}", slug, out)
        out = re.sub(r"-{2,}", "-", out).strip("-/ ")
        if out:
            return out
    head = f"{type_part or 'item'}/{item_id}"
    return f"{head}-{slug}" if slug else head


class TrackerProvider(ABC):
    """One customer's connection to one issue tracker.

    Concrete providers set `provider_key`, register themselves via
    `registry.register_provider`, and implement the abstract methods. Method
    names intentionally match the historical AzureDevOpsClient surface so the Azure
    provider implements most of this by inheritance.
    """

    # Registry key, matched against customers.integration_type (e.g. "devops").
    provider_key: str = ""

    # Human name for UI labels ("Open in Azure DevOps" / "Open in Jira").
    display_name: str = "Tracker"

    # Set by from_customer_row(); included in fetch_work_items() output.
    customer_name: str = ""

    # Populated by connect(); feeds the customer form's project picker.
    available_projects: list = []

    # ── identity / classification ─────────────────────────────────────────
    @classmethod
    def type_hierarchy(cls) -> tuple:
        """Work-item levels root → leaf (e.g. Epic, Feature, User Story)."""
        return DEFAULT_TYPE_HIERARCHY

    @classmethod
    def capabilities(cls) -> TrackerCapabilities:
        return TrackerCapabilities()

    @classmethod
    def preferred_type(cls) -> str:
        """The default working level for boards — usually the leaf (e.g.
        User Story), but a provider whose leaf is auxiliary (Jira's Sub-task)
        can point at the level people actually work at."""
        return cls.type_hierarchy()[-1]

    def list_members(self):
        """(True, [display names]) of people usable as assignees on this
        connection, or (False, msg). Default: not supported."""
        return (False, "Member listing is not supported for this tracker")

    def list_repositories(self, project=None) -> list:
        """Git repos available for branch creation — in `project` where a
        customer has several: [{id, name, default_branch, project_id}]. Empty
        where the tracker hosts none (capabilities().branches gates the UI)."""
        return []

    def list_branches(self, repo_id, project=None) -> list:
        """Branch names in a repo (for the base-branch picker). Empty where
        unsupported."""
        return []

    def create_branch(
        self, repo_id, project_id, branch_name, source_branch, work_item_id=None
    ):
        """Create a branch from the source branch's tip and link it to the
        work item. (ok, message). Default: not supported."""
        return (False, "Branch creation is not supported for this tracker")

    def process(self, project=None):
        """The work-item process of `project` (levels, boards, states with
        their category — see process.py), or None where the tracker has none
        to read: the class-level type_hierarchy() etc. then apply."""
        return None

    def split_columns(self, board_type, project=None) -> set[str]:
        """The columns of the board `board_type` (in `project`, where a
        customer has several) that are split into a Doing and a Done half,
        an item's `board_column_done` telling which. Default: none (Jira)."""
        return set()

    def done_statuses(self, project=None):
        """The statuses (in `project`, where a customer has several) in the
        tracker's own Done category, for a tracker whose status is its board
        column (Jira's statusCategory "done": a "Won't Do" counts, a "Closed"
        outside it does not); its names as the tracker writes them, compared
        case aside. None where the tracker names none or they can't be read
        (spec next-ui-build-7 D17's Q28). May make one blocking call."""
        return None

    def state_options(self) -> list:
        """State names for this tracker's work items, offered by the State
        dropdowns. Instance-level (may need a live call, e.g. Jira statuses);
        the default list matches the app's historical Azure config."""
        return list(DEFAULT_STATE_OPTIONS)

    @classmethod
    @abstractmethod
    def from_customer_row(cls, row, log):
        """Build an (unconnected) provider from a customers-table row, or None
        when the row lacks the credentials this provider needs."""

    # ── connection ────────────────────────────────────────────────────────
    @abstractmethod
    def connect(self):
        """Open/validate the connection; populate available_projects. Raises
        on failure (the manager logs and skips the customer)."""

    # ── data ──────────────────────────────────────────────────────────────
    @abstractmethod
    def fetch_work_items(self, min_id=None, min_changed_date=None):
        """Return a DataFrame in the WORK_ITEM_COLUMNS schema. `min_id` /
        `min_changed_date` support incremental refresh (only newer/edited
        items); both None means a full fetch.

        A fetch that fails raises; it never returns an empty frame. An empty
        frame means the tracker has no (new) items, so a failure must not look
        like one: the customer would be taken as synced (spec D2)."""

    @abstractmethod
    def get_work_item_description(self, work_item_id):
        """(status, description_or_error, format, live_fields) 4-tuple."""

    @abstractmethod
    def get_work_item_url(self, work_item_id):
        """The tracker's web URL for a work item, or None."""

    # ── mutations ─────────────────────────────────────────────────────────
    @abstractmethod
    def create_item(
        self, type_key, title, description=None, additional_fields=None,
        markdown=False, parent=None, project=None,
    ):
        """Create a work item of `type_key` (a value from type_hierarchy()) —
        in `project`, where a customer has several. Returns (status, payload)."""

    @abstractmethod
    def update_work_item_fields(self, work_item_id, fields, markdown=False):
        """Update fields of a work item. Returns (status, msg)."""

    @abstractmethod
    def set_board_column(self, work_item_id, column_name):
        """Move a work item to a board column. Returns (status, msg)."""

    def move_to_column(self, work_item_id, column_name) -> tuple:
        """Move a work item to a board column, as set_board_column does, and
        tell the state the move gave it (Azure maps each column to a state;
        spec next-ui-build-7 D17's Q32): (status, msg, state). The state is
        None when the move was refused or the tracker does not tell it, as
        here, by default."""
        ok, message = self.set_board_column(work_item_id, column_name)
        return (ok, message, None)

    # ── comments ──────────────────────────────────────────────────────────
    @abstractmethod
    def add_comment_to_work_item(self, work_item_id, comment_text):
        """Post a comment. Returns (status, msg)."""

    @abstractmethod
    def get_work_item_comments(self, work_item_id):
        """(True, [{author, date, text}, ...]) or (False, msg)."""

    # ── attachments ───────────────────────────────────────────────────────
    @abstractmethod
    def upload_attachment(self, file_name, content, work_item_id=None, project=None):
        """Upload bytes; return an embeddable URL or None. `work_item_id`
        targets item-scoped stores (Jira); project-scoped ones use it (or
        `project`) to pick the project."""

    @staticmethod
    def owned_url(url, base: str, prefix: str = "", contains: str = "") -> bool:
        """`url` on exactly `base`'s scheme and host, inside `base`'s path
        (then `prefix`), with `contains` in it — no userinfo, no '.' or '..'
        segments. The SSRF guard behind owns_attachment_url."""
        from urllib.parse import unquote, urlsplit

        u, b = urlsplit(str(url)), urlsplit(str(base))
        if (not b.netloc or u.scheme != b.scheme or u.netloc.lower() != b.netloc.lower()
                or u.username or u.password):
            return False
        path = unquote(u.path)
        if {".", ".."} & set(path.split("/")):
            return False
        return path.startswith(b.path.rstrip("/") + (prefix or "/")) and contains in path

    @abstractmethod
    def owns_attachment_url(self, url) -> bool:
        """True when `url` is an attachment URL served by this provider's
        backend (used to route proxy fetches and as an SSRF guard)."""

    @abstractmethod
    def fetch_attachment(self, url):
        """Fetch an owned attachment's bytes. (content, content_type) or None."""
