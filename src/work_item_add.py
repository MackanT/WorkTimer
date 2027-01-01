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
     no longer holds (staged over an hour ago, gone with a restart, or
     another user's), with a warning to insert it again;
  2. the initial board column (`column`), on a tracker whose board column
     is its own (Azure: distinct_board_column), not on the task level;
  3. the branch (`branch`), on a tracker with branches (Azure Repos): in the
     first repository of the item's project, named from `branch_name` (a
     name, or a template with {{type}}, {{id}} and {{title}}; empty: the
     tracker's template among the user's form defaults in `settings_folder`,
     else <type>/<id>-<slug>: work_item_branches.branch_template), made from
     `branch_source` (empty: the repository's default branch) and linked to
     the item. A branch made whose link to the item failed (azure.py's and
     the Demo's "Branch '<x>' created, but linking it to #<n> failed:
     <reason>", work_item_branches.not_linked) is a warning too. The answer
     names the branch made (AddResult.branch: its name, the new id filled
     in, and its repository), also one made but not linked, so a form says
     "Branch <name> made in <repo>" from it, never from the warnings' words;
     None when none was asked for or it could not be made.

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
- **The form's choices** (`options`, spec D7; the API's GET
  /api/work-items/new, ticket 07): for one connected customer, one of its
  tracker projects (the main one unless another of its own is asked for)
  and one type (the project's preferred one unless another of its own is
  asked for): the customer's projects, the project's types root → leaf
  (tasks included) and its preferred one; whether the tracker's status is
  its board column (Jira, the Demo Helpdesk: the capability
  distinct_board_column off), so the form names the state "Status" as the
  update drawer does; the type's states, its board columns (where the
  tracker's column is its own, Azure, and not on the task level: its
  board's columns as the tracker gives them, through
  TrackerEngine.columns_cache, which NiceGUI's add form fills too), whether
  it takes a parent and the parents to choose from (the project's cached
  items on a strictly higher level, as NiceGUI's _parent_options), and
  whether it shows Source and Contact person (the working level); the
  customer's contacts, assignees and default assignee
  (work_item_settings.customer_contacts: the contacts file's `default`
  block is never read, 57's Q3); the user's tags; the form defaults for the
  customer's tracker and the type (a state or column the type does not
  offer, a priority outside 1–4 and a branch template without branches left
  out); the description template for the type (the type's level:
  work_item_settings.read_templates) with the placeholders it carries; the
  capabilities (attachments, staging, branches); and with branches the
  project's first repository, where an add's branch is made, with its
  branches and default branch (work_item_branches.first_repository; none
  where the project has no repositories, as Data Platform on the Demo).
- **Checked against them** (`check`): an add's project, type, state,
  parent, column and branch must be ones `options` offers for its project
  and type, and no tag may hold ";" (Azure would split it in two):
  ValueError otherwise, before anything reaches the tracker.
- The tracker's calls are blocking and run in worker threads; so does
  `options` (Jira's statuses, Azure's board columns, once each, and the
  first repository's branches, each time it is asked for them: the add
  form's choices, not the create's check).
"""

import asyncio
import logging
import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass

from . import work_item_branches, work_item_settings, work_items
from .tracker_defaults import defaults_for
from .trackers.base import TrackerCapabilities, board_key, suggest_branch_name
from .trackers.jira import TRANSITION_FAILED
from .work_item_images import staged_line_urls, strip_staged_image_lines, take_staged_images

ADD_KEYS = ("type", "title", "description", "state", "priority", "assignee", "parent",
            "project", "tags", "column", "branch", "branch_name", "branch_source")
"""What `create` takes in its `values`."""

TAG_SEPARATOR = "; "
"""Between two tags in System.Tags: Azure DevOps separates its tags with ";"."""

# The warnings, each of a step that failed once the item existed.
IMAGE_NOT_UPLOADED = "its image {name} could not be uploaded to {tracker}"
IMAGE_GONE = ("an image could not be added: it was pasted over an hour ago or is no longer "
              "there, so insert it again")
IMAGES_GONE = ("{count} images could not be added: they were pasted over an hour ago or are "
               "no longer there, so insert them again")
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

# Jira's create-screen fields by the add form's labels.
_JIRA_FIELDS = {"description": "Description", "priority": "Priority", "labels": "Tags",
                "assignee": "Assigned To", "parent": "Parent"}

# The label the clients put before the tracker's own text (Azure's
# set_board_column: "Error: <its message>").
_LABEL = "Error: "


@dataclass(frozen=True)
class AddedBranch:
    """A branch an add made for its new item, in its project's first
    repository."""

    name: str
    """Its name, as made: the template filled in, the new id among it."""
    repository: str
    """The repository's name."""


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
    branch: AddedBranch | None = None
    """The git branch made for it (also one made but not linked, which a
    warning names); None when none was asked for or it could not be made."""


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
    branch = None
    if wid is None:
        if _asked(engine, customer, new):
            warnings.append(NO_ID.format(tracker=name))
    else:
        after, branch = await asyncio.to_thread(
            _after_create, engine, customer, new, wid, name, settings_folder)
        warnings += after
    log.info(f"[ADD] {customer}: created {new.type} "
             f"{f'#{wid} ' if wid is not None else ''}'{new.title}' in {name}")
    for warning in warnings:
        log.warning(f"[ADD] {f'#{wid}' if wid is not None else new.title} ({customer}): "
                    f"{warning}")
    return AddResult(wid, new.title, tuple(warnings), branch)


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


def _after_create(engine, customer, new: _New, wid: int, name, settings_folder) -> tuple:
    """The steps after the create, in order: (each one's warnings, the
    branch made or None). A step that raised is a warning too, and the next
    one still runs."""
    warnings = []
    for step, what in ((_place_images, "its images could not be placed"),
                       (_set_column, "its board column could not be set")):
        try:
            warnings += step(engine, customer, new, wid, name, settings_folder)
        except Exception as exc:
            warnings.append(STEP_FAILED.format(what=what, reason=exc))
    try:
        found, branch = _make_branch(engine, customer, new, wid, name, settings_folder)
    except Exception as exc:
        found, branch = [STEP_FAILED.format(what="its branch could not be made",
                                            reason=exc)], None
    return warnings + found, branch


def _place_images(engine, customer, new: _New, wid, name, _folder) -> list:
    """The user's staged images the description shows, uploaded to the new
    item and written into its description with the tracker's URLs (one the
    tracker did not take, dropped from it). A staged line the user no longer
    holds stayed out of the create and is a warning (IMAGE_GONE)."""
    staged = take_staged_images(new.description, _user_key(engine))
    held = {url for url, _name, _content in staged}
    gone = [url for url in staged_line_urls(new.description) if url not in held]
    warnings = [_gone(len(gone))] if gone else []
    if not staged:
        return warnings
    text = new.description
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
    # A staged line the user does not hold (expired, gone, another's) stays out too.
    text = strip_staged_image_lines(text)
    if text.strip() == strip_staged_image_lines(new.description).strip():
        return warnings  # what the create sent: nothing to write
    ok, message = engine.manager.update_work_item_fields(
        customer, wid, {"System.Description": text}, markdown=True)
    if not ok:
        warnings.append(IMAGES_NOT_WRITTEN.format(reason=_reason(message, name)))
    return warnings


def _gone(count: int) -> str:
    """The warning for `count` staged lines the user no longer holds."""
    return IMAGE_GONE if count == 1 else IMAGES_GONE.format(count=count)


def _takes_column(engine, customer, new: _New) -> bool:
    """The new item has an initial board column to set: its tracker's column
    is its own (Azure, not Jira's status) and its type is above the task
    level, which has no board."""
    return _has_column(engine, customer, new.project, new.type)


def _has_column(engine, customer, project, wtype) -> bool:
    """A `wtype` item in the customer's `project` has a board column of its
    own: its tracker's column is not its status (Azure, not Jira) and the
    type is above the task level, which has no board."""
    return bool(engine.capabilities(customer).distinct_board_column
                and wtype not in engine.task_types(customer, project))


def _set_column(engine, customer, new: _New, wid, name, _folder) -> list:
    """The initial board column, where the item takes one."""
    if not new.column or not _takes_column(engine, customer, new):
        return []
    ok, message = engine.manager.set_board_column(
        customer_name=customer, work_item_id=wid, column_name=new.column)
    return [] if ok else [COLUMN_NOT_SET.format(reason=_reason(message, name))]


def _make_branch(engine, customer, new: _New, wid, name, settings_folder) -> tuple:
    """The branch, when asked: in the first repository of the item's
    project, from the source branch (the repository's default when none is
    given), linked to the item. (Its warnings, the branch made or None);
    made but not linked: the branch, and a warning too."""
    if not new.branch:
        return [], None
    if not engine.capabilities(customer).branches:
        return [BRANCH_NOT_MADE.format(reason=NO_BRANCHES.format(tracker=name))], None
    manager = engine.manager
    repos = manager.list_repositories(customer, wid)
    if not repos:
        return [BRANCH_NOT_MADE.format(reason=NO_REPOSITORIES)], None
    repo = repos[0]
    template = new.branch_name or work_item_branches.branch_template(
        engine, customer, new.type, settings_folder)
    branch = suggest_branch_name(new.type, wid, new.title, template)
    source = new.branch_source or repo["default_branch"]
    ok, message = manager.create_branch(customer, repo["id"], repo["project_id"], branch,
                                        source, wid)
    if not ok:
        return [BRANCH_NOT_MADE.format(reason=_reason(message, name))], None
    made = AddedBranch(name=branch, repository=_text(repo.get("name")))
    _log(engine).info(f"[ADD] #{wid} ({customer}): {message} in {made.repository}")
    unlinked = work_item_branches.not_linked(message)
    if unlinked is not None:
        return [BRANCH_NOT_LINKED.format(reason=_reason(unlinked, name))], made
    return [], made


# ── the form's choices (spec D7) ────────────────────────────────────────────

PRIORITIES = (1, 2, 3, 4)
"""The priorities a new item takes, 1 the highest."""

# What `check` refuses, each a value the choices do not offer.
NOT_A_PROJECT = "'{project}' is not one of {customer}'s tracker projects"
NOT_A_TYPE = "'{type}' is not a work item type of {place}"
NOT_A_STATE = "'{state}' is not a state of {type}"
TAKES_NO_PARENT = "{type} items take no parent"
NOT_A_PARENT = "#{parent} can't be the parent of a new {type}: it is not one of its choices"
TAKES_NO_COLUMN = "{type} items have no board column of their own to start in"
NOT_A_COLUMN = "'{column}' is not a board column of {type}"
NO_BRANCH = "{tracker} has no git branches"
TAG_HOLDS_SEPARATOR = "A tag can't contain ;"
"""A tag Azure DevOps would split in two (it separates its tags with ";")."""

# A template's placeholders, as helpers.fill_template finds them
# (_TEMPLATE_PLACEHOLDER_RE), and the aliases it reads them by.
_PLACEHOLDER = re.compile(r"\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}")
_PLACEHOLDER_ALIASES = {"contact": "contact_person", "date": "today"}


@dataclass(frozen=True)
class ParentChoice:
    """An item a new one can go under: one of the project's cached items on
    a higher level."""

    id: int
    type: str
    title: str


@dataclass(frozen=True)
class Defaults:
    """The form defaults for a tracker and type (work_item_settings'), as the
    form can use them: a value the type does not offer left out (None)."""

    state: str | None = None
    """One of the type's states."""
    priority: int | None = None
    """One of PRIORITIES."""
    column: str | None = None
    """One of the type's board columns: never where it has none."""
    source: str | None = None
    contact_person: str | None = None
    branch_template: str | None = None
    """The branch name's template ({{type}}, {{id}}, {{title}}): only where
    the tracker makes branches."""


@dataclass(frozen=True)
class Choices:
    """What an add form offers for one customer, one of its tracker projects
    and one type (`options`)."""

    customer: str
    tracker: str | None
    """The name of the customer's tracker row, which the refusals name."""
    projects: tuple
    """The customer's tracker projects, the main one first; () for a tracker
    without projects of its own (Jira)."""
    project: str | None
    """The project the rest is for: the one asked for when it is one of
    `projects`, else the main one; None without projects."""
    types: tuple
    """The project's types, root → leaf, the task level included."""
    preferred: str
    """The type the project's board opens on: its working level's."""
    type: str
    """The type the rest is for: the one asked for when it is one of `types`,
    else `preferred`."""
    states: tuple
    """The type's states, in workflow order (Jira: the project's statuses)."""
    columns: tuple
    """The board columns a new item of the type can start in; () where it
    has none of its own (the task level, Jira)."""
    status_is_column: bool
    """The tracker's status is its board column (Jira, the Demo Helpdesk:
    the capability distinct_board_column off): the form says "Status"."""
    takes_parent: bool
    """The type is below the root level."""
    parents: tuple
    """ParentChoice: the project's cached items on a strictly higher level,
    in the cache's order; () where it takes none."""
    shows_source: bool
    """The type is on the working level: the form shows Source and Contact
    person."""
    contacts: work_item_settings.Contacts
    """The customer's contacts, assignees and default assignee."""
    tags: tuple
    """work_item_settings.Tag: the user's tags, in their order."""
    defaults: Defaults
    template: str
    """The description template of the type's level, with its placeholders
    unfilled; "" where it has none."""
    placeholders: tuple
    """The placeholders the template carries, by the names fill_template
    reads ({{contact}} as contact_person, {{date}} as today), each once."""
    capabilities: TrackerCapabilities
    repository: work_item_branches.Repository | None
    """With branches: the project's first repository, where an add's branch
    is made, with its branches (the default first) and default branch; None
    without branches, or where the project has no repositories."""


def options(engine, loader, customer: str, project: str | None = None,
            wtype: str | None = None, *, with_repository: bool = True) -> Choices:
    """What the add form offers for the customer (one whose own tracker is
    connected), in its tracker `project` (the main one when that is not one
    of the customer's) for a `wtype` item (the project's preferred type when
    that is not one of its types): see the module's docstring. `loader` is
    the user's ConfigLoader. `with_repository` False leaves the repository
    out (None), unread: `check` needs none of it, so an add's create reads
    no branches. Blocking (Jira's statuses, Azure's board columns once per
    board, the first repository's branches): run it in a worker thread."""
    projects = tuple(engine.projects(customer) or ())
    if project not in projects:
        project = projects[0] if projects else None
    levels = [tuple(level) for level in engine.levels(customer, project)]
    types = tuple(t for level in levels for t in level)
    preferred = engine.preferred_type(customer, project)
    if wtype not in types:
        wtype = preferred if preferred in types or not types else types[0]
    at = next((i for i, level in enumerate(levels) if wtype in level), 0)
    above = {t for level in levels[:at] for t in level}
    states = tuple(_unique(engine.state_options(customer, project, wtype)))
    columns = (_board_columns(engine, customer, project, wtype)
               if _has_column(engine, customer, project, wtype) else ())
    capabilities = engine.capabilities(customer)
    tracker = engine.tracker_name(customer)
    template = work_item_settings.read_templates(loader).get(wtype, "")
    stored = defaults_for(work_item_settings.read_form_defaults(loader), tracker or "", wtype)
    return Choices(
        customer=customer, tracker=tracker, projects=projects, project=project,
        types=types, preferred=preferred, type=wtype, states=states, columns=columns,
        status_is_column=not capabilities.distinct_board_column, takes_parent=at > 0, parents=_parents(engine, customer, project, above),
        shows_source=any(wtype in level and preferred in level for level in levels),
        contacts=work_item_settings.customer_contacts(loader, customer),
        tags=tuple(work_item_settings.read_tags(loader)),
        defaults=_defaults(stored, states, columns, capabilities.branches),
        template=template, placeholders=_placeholders(template), capabilities=capabilities,
        repository=(work_item_branches.first_repository(engine, customer, project)
                    if capabilities.branches and with_repository else None))


def check(choices: Choices, values: Mapping) -> None:
    """Refuse an add whose values `choices` (options' for the values' own
    project and type) do not offer, before anything reaches the tracker:
    ValueError for another tracker project, a type, state, parent or initial
    board column the choices lack, a tag holding ";", or a branch on a
    tracker without branches; as `create` does for a value that is no
    add's."""
    new = _new(values)
    if new.project is not None and new.project not in choices.projects:
        raise ValueError(NOT_A_PROJECT.format(project=new.project, customer=choices.customer))
    if new.type not in choices.types:
        place = choices.project or choices.customer
        raise ValueError(NOT_A_TYPE.format(type=new.type, place=place))
    if new.state and new.state not in choices.states:
        raise ValueError(NOT_A_STATE.format(state=new.state, type=new.type))
    if new.parent is not None:
        if not choices.takes_parent:
            raise ValueError(TAKES_NO_PARENT.format(type=new.type))
        if new.parent not in {p.id for p in choices.parents}:
            raise ValueError(NOT_A_PARENT.format(parent=new.parent, type=new.type))
    if new.column:
        if not choices.columns:
            raise ValueError(TAKES_NO_COLUMN.format(type=new.type))
        if new.column not in choices.columns:
            raise ValueError(NOT_A_COLUMN.format(column=new.column, type=new.type))
    if any(";" in tag for tag in new.tags):
        raise ValueError(TAG_HOLDS_SEPARATOR)
    if new.branch and not choices.capabilities.branches:
        raise ValueError(NO_BRANCH.format(
            tracker=choices.tracker or work_items.UNKNOWN_TRACKER))


def _board_columns(engine, customer, project, wtype) -> tuple:
    """The columns of the board `wtype`'s cards live on in the customer's
    `project`, as its tracker gives them: from TrackerEngine.columns_cache,
    else read once and kept there as NiceGUI's add form keeps them (under the
    project's board key where the customer has several projects, and the
    customer's for its main one). () where they can't be had: a failed read
    is kept as none, as NiceGUI's, and logged."""
    multi = bool(project) and len(engine.projects(customer) or ()) > 1
    key = board_key(customer, project) if multi else customer
    cache = engine.columns_cache
    cached = cache.get(key, {}).get(wtype)
    if cached is not None:
        return tuple(_unique(cached))
    client = (engine.manager.clients or {}).get(customer) if engine.manager else None
    fetch = getattr(client, "get_board_columns_via_team_autodetect", None)
    process = engine.process(customer, project)
    board = process.board(wtype) if process is not None else wtype
    if fetch is None or board is None:
        return ()
    try:
        ok, columns = fetch(board_type=board, **({"project": project} if multi else {}))
    except Exception as exc:
        ok, columns = False, exc
    if not ok or not isinstance(columns, list):
        _log(engine).warning(f"[ADD] No {wtype} board columns for {key}: {columns}")
        columns = []
    cache.setdefault(key, {})[wtype] = columns
    if multi and project == getattr(client, "project_name", None):
        cache.setdefault(customer, {})[wtype] = columns
    return tuple(_unique(columns))


def _parents(engine, customer, project, above) -> tuple:
    """The project's cached items of the `above` types (the levels over the
    new item's), in the cache's order, as NiceGUI's _parent_options."""
    df = engine.df
    if not above or df is None or df.empty:
        return ()
    rows = df[engine.project_mask(df, customer, project) & df["type"].isin(above)]
    found = []
    for record in rows.to_dict("records"):
        wid = _whole_or_none(record.get("id"))
        if wid is not None:
            found.append(ParentChoice(wid, _text(record.get("type")),
                                      _text(record.get("title"))))
    return tuple(found)


def _defaults(stored: Mapping, states, columns, branches: bool) -> Defaults:
    """The stored form defaults as the form can use them: a state or column
    the type does not offer, a priority outside PRIORITIES, and a branch
    template on a tracker without branches left out."""
    state, column = _text(stored.get("state")), _text(stored.get("board_column"))
    priority = _whole_or_none(stored.get("priority"))
    return Defaults(
        state=state if state in states else None,
        priority=priority if priority in PRIORITIES else None,
        column=column if column in columns else None,
        source=_text(stored.get("source")) or None,
        contact_person=_text(stored.get("contact_person")) or None,
        branch_template=(_text(stored.get("branch_template")) or None) if branches else None,
    )


def _placeholders(template: str) -> tuple:
    """The placeholders `template` carries, by the names fill_template reads
    them by, each once, in their order."""
    return tuple(_unique(_PLACEHOLDER_ALIASES.get(name, name)
                         for name in _PLACEHOLDER.findall(template or "")))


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
    """The engine's user (one engine per user), as TrackerEngine tells it
    (it always has one). RuntimeError for an engine that names none: the
    staged store is per user, so falling back to another user's key would
    fail open."""
    key = getattr(getattr(engine, "query_engine", None), "user_key", None)
    if key is None:
        raise RuntimeError("The tracker engine names no user, so no staged image is taken")
    return key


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


def _whole_or_none(value) -> int | None:
    """A whole number (a cached id may be a float), None for anything else:
    None, NaN, text that is no number."""
    try:
        return int(value)
    except (TypeError, ValueError, OverflowError):
        return None


def _unique(values) -> list:
    """Each value once, as text without the spaces around it, empty ones left
    out, in their order."""
    return list(dict.fromkeys(t for t in map(_text, values) if t))


def _text(value) -> str:
    return "" if value is None else str(value).strip()
