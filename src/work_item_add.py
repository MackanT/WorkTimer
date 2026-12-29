"""Adding a work item, for both apps (spec next-ui-build-8 D6; decision 57's
Q5–Q8): the create on the customer's own tracker, the steps after it, and
the customers an add form offers.

A plain module over a user's TrackerEngine, with no UI and no FastAPI:
NiceGUI's add dialog creates through it (src/ui/work_item_handlers.py's
add_work_item, the dialog's on_submit and prepare_devops_data_sources in
src/ui/work_item_forms.py), and so does the API's add (ticket 07).

- **What it sends** (`create`'s `values`, ADD_KEYS): the type and the title,
  both required, then what is given of the description, state, priority,
  assignee, parent, project and tags. A value left empty sends nothing: no
  description (57's Q7), the type's first state, no priority, no assignee
  (unassigned). The parent goes only below the project's root level. The
  tags are a list, sent as Azure's System.Tags text "A; B" (57's Q6): Azure
  keeps two tags, and Jira's client makes its labels of it (jira.py splits
  on ";" and ","). The description is markdown; staged images' lines are
  kept out of the create (work_item_images.strip_staged_image_lines).
- **Refused:** the create comes first. A refusal raises AddRefused with the
  tracker's message, naming the tracker as work_items' refusals do ("<tracker>
  says “…”" where its text does not), and nothing after it runs: staged
  images stay staged for the next try. Not connected: "Not connected to
  <tracker>" (AddRefused.connected False), and the tracker is not called.
- **After the create,** on the new item, whose id comes from the tracker's
  answer ("… with ID <n>"):
  1. the user's staged images the description shows, in either URL form
     (work_item_images.take_staged_images: NiceGUI's /staged_image/<token>,
     the API's /api/work-item-images/staged/<token>), uploaded to it and
     written into its description with the tracker's URLs; one the tracker
     does not take is dropped from the text, as is a staged line the user
     does not hold (expired, or another user's);
  2. the initial board column (`column`), on a tracker whose board column
     is its own (Azure: distinct_board_column), not on the task level;
  3. the branch (`branch`), on a tracker with branches (Azure Repos): in the
     first repository of the item's project, named from `branch_name` (a
     name, or a template with {{type}}, {{id}} and {{title}}; empty: the
     tracker's template among the user's form defaults in `settings_folder`,
     else <type>/<id>-<slug>), made from `branch_source` (empty: the
     repository's default branch) and linked to the item. A branch made
     whose link to the item failed (azure.py's and the Demo's "Branch '<x>'
     created, but linking it to #<n> failed: <reason>") is a warning too.

  Each step that fails once the item exists adds a warning in plain words
  ("its board column could not be set: <the tracker's message>") and never
  raises; so do the warnings the create answers itself (jira.py's, after its
  message's " — ": fields its create screen leaves out, an assignee it has
  no user for, the state its workflow refused or whose move failed).
- **Nothing here writes WorkTimer's copy:** the new item arrives with the
  next sync, which the caller starts (NiceGUI's incremental one, as before).
- **Customers** (`add_customers`, 57's Q5): of the user's customers, the
  enabled ones whose own tracker is connected (TrackerEngine.connected),
  with or without cached items.
- The tracker's calls are blocking and run in worker threads.
"""

import asyncio
import logging
import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass

from . import work_items
from .tracker_defaults import defaults_for, load_tracker_defaults
from .trackers.base import suggest_branch_name
from .trackers.jira import TRANSITION_FAILED
from .work_item_images import strip_staged_image_lines, take_staged_images

ADD_KEYS = ("type", "title", "description", "state", "priority", "assignee", "parent",
            "project", "tags", "column", "branch", "branch_name", "branch_source")
"""What `create` takes in its `values`."""

TAG_SEPARATOR = "; "
"""Between two tags in System.Tags: Azure DevOps separates its tags with ";"."""

# The warnings, each of a step that failed once the item existed.
IMAGE_NOT_UPLOADED = "its image {name} could not be uploaded to {tracker}"
IMAGES_NOT_WRITTEN = "its images could not be written into its description: {reason}"
COLUMN_NOT_SET = "its board column could not be set: {reason}"
BRANCH_NOT_MADE = "its branch could not be made: {reason}"
BRANCH_NOT_LINKED = "its branch was created but not linked: {reason}"
NO_REPOSITORIES = "no repositories found (the token may lack Code scope)"
NO_BRANCHES = "{tracker} has no git branches"
FIELDS_LEFT_OUT = "its {fields} could not be set: {verb} not on {tracker}'s create screen"
ASSIGNEE_NOT_SET = "its assignee could not be set: {reason}"
STATE_NOT_SET = "its state could not be set: {reason}"
NO_ID = "its id was not in {tracker}'s answer, so nothing after the create ran"
STEP_FAILED = "{what}: {reason}"

# The new item's id in the tracker's answer: "Created User Story with ID 123",
# Jira's "Created Story with ID 10042 (KEY-7)".
_NEW_ID = re.compile(r"\bID (\d+)")

# What puts the create's own warnings after its message, and between them:
# jira.py's (and the Demo Helpdesk's) "Created … — <warning>; <warning>".
_WARNINGS, _BETWEEN = " — ", "; "

# jira.py's create warnings, by how each starts.
_SKIPPED = "not on the create screen, skipped:"
_NO_USER = "no Jira user found for "
_WORKFLOW = "The workflow allows no move"
_MOVE_FAILED = TRANSITION_FAILED.split("{state}")[0]

# A branch made whose link to the item failed, as the Azure client
# (tracker_manager.AzureDevOpsClient.create_branch) and the Demo word it.
_NOT_LINKED = re.compile(r"^Branch '.*' created, but linking it to #\d+ failed: (.*)$",
                         re.DOTALL)

# Jira's create-screen fields by the add form's labels.
_JIRA_FIELDS = {"description": "Description", "priority": "Priority", "labels": "Tags",
                "assignee": "Assigned To", "parent": "Parent"}

# The label the clients put before the tracker's own text (Azure's
# set_board_column: "Error: <its message>").
_LABEL = "Error: "


@dataclass(frozen=True)
class AddResult:
    """What an add did: the item exists."""

    id: int | None
    """The new item's id, from the tracker's answer; None when the answer
    named none (nothing after the create ran then, and a warning says so)."""
    title: str
    """Its title, as sent."""
    warnings: tuple = ()
    """Each step that failed once the item existed, in plain words, the
    create's own warnings first."""


class AddRefused(RuntimeError):
    """Nothing was created: the tracker refused the create (its message), or
    the customer is not connected. Nothing after the create ran."""

    def __init__(self, message: str, connected: bool = True):
        super().__init__(message)
        self.message = message
        self.connected = connected
        """False when the customer is not connected: the tracker was not called."""


@dataclass(frozen=True)
class _New:
    """`create`'s values, checked."""

    type: str
    title: str
    description: str
    state: str
    priority: int | None
    assignee: str
    parent: int | None
    project: str | None
    tags: tuple
    column: str
    branch: bool
    branch_name: str
    branch_source: str


def add_customers(engine, customers: Iterable) -> list:
    """The customers an add form offers (57's Q5): those of `customers`, the
    user's (the data layer's get_customer_list rows, mappings with a
    customer_name, or names), that are enabled and whose own tracker is
    connected, with or without cached items, in their order; none without
    an engine."""
    if engine is None:
        return []
    return [c for c in customers if _enabled(c) and engine.connected(_name(c))]


async def create(engine, customer: str, values: Mapping, *,
                 settings_folder=None) -> AddResult:
    """Create the customer's new work item from `values` (ADD_KEYS) on its
    own tracker, then the steps after it (the module's docstring), and
    answer what was made with each failed step's warning. AddRefused when
    the tracker refused the create or the customer is not connected;
    ValueError for another key, no type or title, or a priority or parent
    that is no number. `settings_folder` (the user's, ConfigLoader.
    user_folder) holds the form defaults a branch without a name takes its
    tracker's template from."""
    new = _new(values)
    name = work_items.tracker_label(engine, customer)
    if engine is None or not engine.connected(customer):
        raise AddRefused(f"Not connected to {name}", connected=False)
    log = _log(engine)

    ok, message = await asyncio.to_thread(_create, engine, customer, new)
    if not ok:
        refusal = work_items._refusal(engine, customer, name, message, False, "the create")
        log.warning(f"[ADD] Couldn't create {new.type} '{new.title}' ({customer}): {refusal}")
        raise AddRefused(refusal)

    answer, warnings = _answer(message, name)
    match = _NEW_ID.search(answer)
    wid = int(match.group(1)) if match else None
    if wid is None:
        if _asked(engine, customer, new):
            warnings.append(NO_ID.format(tracker=name))
    else:
        warnings += await asyncio.to_thread(
            _after_create, engine, customer, new, wid, name, settings_folder)
    log.info(f"[ADD] {customer}: created {new.type} "
             f"{f'#{wid} ' if wid is not None else ''}'{new.title}' in {name}")
    for warning in warnings:
        log.warning(f"[ADD] {f'#{wid}' if wid is not None else new.title} ({customer}): "
                    f"{warning}")
    return AddResult(wid, new.title, tuple(warnings))


# ── the create ──────────────────────────────────────────────────────────────


def _new(values: Mapping) -> _New:
    """The values checked: ValueError for another key, no type or title, or
    a priority or parent that is no number."""
    unknown = sorted(set(values) - set(ADD_KEYS))
    if unknown:
        raise ValueError(f"Not a work item's value: {', '.join(map(str, unknown))}")
    wtype, title = _text(values.get("type")), _text(values.get("title"))
    if not wtype:
        raise ValueError("A work item needs a type")
    if not title:
        raise ValueError("A work item needs a title")
    tags = values.get("tags") or ()
    if isinstance(tags, str):
        raise ValueError("The tags are a list")
    return _New(
        type=wtype, title=title,
        description=str(values.get("description") or ""),
        state=_text(values.get("state")),
        priority=_whole(values.get("priority"), "A priority"),
        assignee=_text(values.get("assignee")),
        parent=_whole(values.get("parent"), "A parent"),
        project=_text(values.get("project")) or None,
        tags=tuple(dict.fromkeys(t for t in map(_text, tags) if t)),
        column=_text(values.get("column")),
        branch=bool(values.get("branch")),
        branch_name=_text(values.get("branch_name")),
        branch_source=_text(values.get("branch_source")),
    )


def _create(engine, customer, new: _New) -> tuple:
    """The tracker's create: (ok, its message). Only what is given is sent;
    the parent only below the root level; the description without its staged
    images' lines, and none when that leaves it empty."""
    description = strip_staged_image_lines(new.description)
    fields = {
        "System.State": new.state or None,
        "Microsoft.VSTS.Common.Priority": new.priority,
        "System.AssignedTo": new.assignee or None,
        "System.Tags": TAG_SEPARATOR.join(new.tags) or None,
    }
    levels = engine.levels(customer, new.project)
    root = levels[0] if levels else ()
    try:
        return engine.manager.create_item(
            customer_name=customer, type_key=new.type, title=new.title,
            description=description if description.strip() else None,
            additional_fields={k: v for k, v in fields.items() if v is not None},
            markdown=True, parent=None if new.type in root else new.parent,
            project=new.project)
    except Exception as exc:  # a client that raised: refused, nothing made
        return False, str(exc)


def _answer(message, name) -> tuple:
    """(the create's message, [its own warnings in plain words]): jira.py's
    "Created … — <warning>; <warning>"."""
    answer, _, rest = str(message or "").partition(_WARNINGS)
    return answer, [_plain(w.strip(), name) for w in rest.split(_BETWEEN) if w.strip()]


def _plain(warning, name) -> str:
    """One of jira.py's create warnings in plain words; another as it is."""
    keys = [k.strip() for k in warning[len(_SKIPPED):].split(",") if k.strip()]
    if warning.startswith(_SKIPPED) and keys:
        labels = [_JIRA_FIELDS.get(k, k) for k in keys]
        return FIELDS_LEFT_OUT.format(fields=_and(labels), tracker=name,
                                      verb="they are" if len(labels) > 1 else "it is")
    if warning.startswith(_NO_USER):
        return ASSIGNEE_NOT_SET.format(reason=warning)
    if warning.startswith((_WORKFLOW, _MOVE_FAILED)):
        return STATE_NOT_SET.format(reason=warning)
    return warning


def _asked(engine, customer, new: _New) -> bool:
    """Any step after the create was asked for: staged images in the
    description, an initial column where it is set, a branch."""
    return bool(strip_staged_image_lines(new.description) != new.description
                or (new.column and _takes_column(engine, customer, new)) or new.branch)


# ── after the create ────────────────────────────────────────────────────────


def _after_create(engine, customer, new: _New, wid: int, name, settings_folder) -> list:
    """The steps after the create, in order, each one's warnings: a step
    that raised is a warning too, and the next one still runs."""
    warnings = []
    for step, what in ((_place_images, "its images could not be placed"),
                       (_set_column, "its board column could not be set"),
                       (_make_branch, "its branch could not be made")):
        try:
            warnings += step(engine, customer, new, wid, name, settings_folder)
        except Exception as exc:
            warnings.append(STEP_FAILED.format(what=what, reason=exc))
    return warnings


def _place_images(engine, customer, new: _New, wid, name, _folder) -> list:
    """The user's staged images the description shows, uploaded to the new
    item and written into its description with the tracker's URLs (one the
    tracker did not take, dropped from it)."""
    staged = take_staged_images(new.description, _user_key(engine))
    if not staged:
        return []
    text, warnings = new.description, []
    for url, file_name, content in staged:
        try:
            real = engine.upload_attachment(customer, file_name, content, wid)
        except Exception as exc:
            _log(engine).warning(f"[ADD] Image '{file_name}' for #{wid} ({customer}): {exc}")
            real = None
        if real:
            text = text.replace(url, real)
        else:
            text = re.sub(rf"!\[[^\]]*\]\({re.escape(url)}\)", "", text)
            warnings.append(IMAGE_NOT_UPLOADED.format(name=file_name, tracker=name))
    # A staged line the user does not hold (expired, another's) stays out too.
    text = strip_staged_image_lines(text)
    if text.strip() == strip_staged_image_lines(new.description).strip():
        return warnings  # what the create sent: nothing to write
    ok, message = engine.manager.update_work_item_fields(
        customer, wid, {"System.Description": text}, markdown=True)
    if not ok:
        warnings.append(IMAGES_NOT_WRITTEN.format(reason=_reason(message, name)))
    return warnings


def _takes_column(engine, customer, new: _New) -> bool:
    """The new item has an initial board column to set: its tracker's column
    is its own (Azure, not Jira's status) and its type is above the task
    level, which has no board."""
    return bool(engine.capabilities(customer).distinct_board_column
                and new.type not in engine.task_types(customer, new.project))


def _set_column(engine, customer, new: _New, wid, name, _folder) -> list:
    """The initial board column, where the item takes one."""
    if not new.column or not _takes_column(engine, customer, new):
        return []
    ok, message = engine.manager.set_board_column(
        customer_name=customer, work_item_id=wid, column_name=new.column)
    return [] if ok else [COLUMN_NOT_SET.format(reason=_reason(message, name))]


def _make_branch(engine, customer, new: _New, wid, name, settings_folder) -> list:
    """The branch, when asked: in the first repository of the item's
    project, from the source branch (the repository's default when none is
    given), linked to the item. Made but not linked: a warning too."""
    if not new.branch:
        return []
    if not engine.capabilities(customer).branches:
        return [BRANCH_NOT_MADE.format(reason=NO_BRANCHES.format(tracker=name))]
    manager = engine.manager
    repos = manager.list_repositories(customer, wid)
    if not repos:
        return [BRANCH_NOT_MADE.format(reason=NO_REPOSITORIES)]
    repo = repos[0]
    template = new.branch_name or _branch_template(engine, customer, new.type, settings_folder)
    branch = suggest_branch_name(new.type, wid, new.title, template)
    source = new.branch_source or repo["default_branch"]
    ok, message = manager.create_branch(customer, repo["id"], repo["project_id"], branch,
                                        source, wid)
    if not ok:
        return [BRANCH_NOT_MADE.format(reason=_reason(message, name))]
    _log(engine).info(f"[ADD] #{wid} ({customer}): {message} in {repo['name']}")
    unlinked = _NOT_LINKED.match(_text(message))
    if unlinked:
        return [BRANCH_NOT_LINKED.format(reason=_reason(unlinked.group(1), name))]
    return []


def _branch_template(engine, customer, wtype, settings_folder) -> str | None:
    """The tracker's branch template for the type among the user's form
    defaults (tracker_defaults.yml in `settings_folder`); None without one."""
    if settings_folder is None:
        return None
    stored = load_tracker_defaults(settings_folder)
    return defaults_for(stored, engine.tracker_name(customer) or "", wtype).get(
        "branch_template")


# ── helpers ─────────────────────────────────────────────────────────────────


def _reason(message, name) -> str:
    """The tracker's words for a refused step, without the client's "Error: "
    label."""
    text = _text(message)
    if text.startswith(_LABEL):
        text = text[len(_LABEL):].strip()
    return text or f"{name} gave no reason"


def _and(items) -> str:
    """"A", "A and B", "A, B and C"."""
    items = list(items)
    return items[0] if len(items) == 1 else f"{', '.join(items[:-1])} and {items[-1]}"


def _name(customer) -> str | None:
    if isinstance(customer, str):
        return customer
    if isinstance(customer, Mapping):
        return customer.get("customer_name")
    return getattr(customer, "customer_name", None)


def _enabled(customer) -> bool:
    if isinstance(customer, str):
        return True
    if isinstance(customer, Mapping):
        return bool(customer.get("enabled", True))
    return bool(getattr(customer, "enabled", True))


def _user_key(engine) -> int:
    """The engine's user (one engine per user), as TrackerEngine tells it."""
    return getattr(getattr(engine, "query_engine", None), "user_key", 1)


def _log(engine) -> logging.Logger:
    """The engine's logger: the user's (events.user_logger)."""
    return getattr(engine, "log", None) or logging.getLogger(__name__)


def _whole(value, what) -> int | None:
    """A whole number; None for None or "". ValueError for anything else
    that is no number."""
    if value is None or (isinstance(value, str) and not value.strip()):
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        raise ValueError(f"{what} is a number: {value!r}") from None


def _text(value) -> str:
    return "" if value is None else str(value).strip()
