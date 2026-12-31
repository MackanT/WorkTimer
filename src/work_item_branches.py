"""Git branches for a work item, for both apps (spec next-ui-build-8 D8;
inventory F): the repositories a branch can be made in, the name it is
suggested, and making one from a source branch, linked to the item.

A plain module over a user's TrackerEngine, with no UI and no FastAPI: the
API's branch routes (src/api/routes_work_items.py, GET and POST
/api/work-items/{customer_id}/{item_id}/branches) answer what it answers, and
the add (src/work_item_add.py) reads the project's first repository, the
branch template and a made branch's link through it.

- **Only a tracker with branches** (the capability `branches`: Azure Repos,
  the Demo Webshop) has any. On another (Jira, the Demo Helpdesk) `load` and
  `create` are refused with "<tracker> has no git branches", and the tracker
  is not called. Not connected: "Not connected to <tracker>", as work_items'
  refusals say it. The tracker is work_items.tracker_label's.
- **The repositories** (`load`, `repositories`) are the item's own project's
  (the tracker finds it from the item, as NiceGUI's dialog asks it), the one
  named like the project first, as the tracker sorts them (azure.py; the
  Demo the same). Each comes with its branches (read in parallel, at most
  MAX_PARALLEL_READS at once) and its default branch, the default first;
  where none could be listed, the default alone, as NiceGUI's add form
  offers it. None found: no repositories and NO_REPOSITORIES as the reason
  (Azure lists none for a token without Code scope).
- **The suggested name** is base.py's suggest_branch_name of the item's type,
  id and title (as cached), with the tracker's per-type template from the
  user's form defaults (tracker_defaults.yml's branch_template, "All types"
  overlaid by the type's own), else <type>/<id>-<slug>.
- **Making one** (`create`): in one of the item's project's repositories (by
  its id: another is a ValueError, before the tracker is called), named as
  given (spaces and "/" around it dropped, as the clients drop them), from the
  source branch's tip, then linked to the item. A refusal answers the
  tracker's message, naming the tracker ("<tracker> says “…”" where its text
  does not, as work_items' refusals). A branch made whose link failed (the
  clients' "Branch '<x>' created, but linking it to #<n> failed: <reason>",
  `not_linked`) is made: ok, with that text as its warning.
- Nothing here writes WorkTimer's copy: the cache has no branches.
- The tracker's calls are blocking and run in worker threads.
"""

import asyncio
import logging
import re
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

from . import board_data, work_items
from .tracker_defaults import defaults_for, load_tracker_defaults
from .trackers.base import suggest_branch_name

NO_REPOSITORIES = "No repositories found — the token may lack Code (Read & Write) scope"
"""Why an item's project shows no repositories: Azure DevOps lists none for a
token without Code scope."""

NO_BRANCHES = "{tracker} has no git branches"
"""The refusal on a tracker without branches (Jira, the Demo Helpdesk)."""

NOT_A_REPOSITORY = "'{repository}' is not a repository of #{id}'s project"
"""A create's repository that is not one of the item's project's."""

NO_NAME = "A branch needs a name"
NO_SOURCE = "A branch needs a source branch"

MAX_PARALLEL_READS = 4
"""The most repositories whose branches are read at once."""

# A branch made whose link to the item failed, as the Azure client
# (tracker_manager.AzureDevOpsClient.create_branch) and the Demo word it.
_NOT_LINKED = re.compile(r"^Branch '.*' created, but linking it to #\d+ failed: (.*)$",
                         re.DOTALL)


@dataclass(frozen=True)
class Repository:
    """A git repository a branch can be made in."""

    id: str
    """The tracker's id of it, which a create names it by."""
    name: str
    default_branch: str
    project_id: str
    """Its project's id, which the link to the item needs."""
    branches: tuple
    """Its branch names, the default first; the default alone where none
    could be listed."""


@dataclass(frozen=True)
class Branches:
    """What a branch can be made of for one item (`load`)."""

    ok: bool
    repositories: tuple = ()
    """Repository: the item's project's, the one named like it first."""
    suggested: str = ""
    """The branch name to start from."""
    message: str | None = None
    """Refused: "Not connected to <tracker>", NO_BRANCHES, or the tracker's
    error. Ok without repositories: NO_REPOSITORIES. Else None."""
    connected: bool = True
    """False when refused because the tracker is not connected."""


@dataclass(frozen=True)
class Made:
    """What making a branch did (`create`)."""

    ok: bool
    message: str
    """Made: the tracker's words ("Branch '<x>' created and linked"). Refused:
    its message, naming it, or "Not connected to <tracker>", NO_BRANCHES."""
    name: str = ""
    """The branch's name, as made."""
    repository: str = ""
    """The repository's name."""
    warning: str | None = None
    """Made but not linked to the item: the tracker's words for it."""
    connected: bool = True


async def load(engine, customer, item_id, settings_folder=None) -> Branches | None:
    """The repositories a branch for the customer's item `item_id` can be
    made in, each with its branches, and the name it is suggested (the
    module's docstring). None when the customer's cache does not hold the
    item. `settings_folder` (the user's, ConfigLoader.user_folder) holds the
    form defaults the tracker's branch template comes from."""
    row = board_data.cached_row(engine, customer, item_id)
    if row is None:
        return None
    refused = _refused(engine, customer)
    if refused is not None:
        return Branches(False, message=refused.message, connected=refused.connected)
    wid, label = int(row["id"]), work_items.tracker_label(engine, customer)
    suggested = suggested_name(engine, customer, _text(row.get("type")), wid,
                               _text(row.get("title")), settings_folder)
    try:
        found = await asyncio.to_thread(repositories, engine, customer, wid)
    except Exception as exc:  # a client that raised: nothing to offer
        message = f"Could not reach {label}: {exc}"
        _log(engine).warning(f"[BRANCH] No repositories for #{wid} ({customer}): {message}")
        return Branches(False, message=message)
    return Branches(True, found, suggested, None if found else NO_REPOSITORIES)


async def create(engine, customer, item_id, repository, name, source) -> Made | None:
    """Make the branch `name` in the repository whose id is `repository` (one
    of the item's project's), from the tip of `source`, and link it to the
    customer's item `item_id`. None when the customer's cache does not hold
    the item; ValueError for an empty name or source, or a repository the
    item's project has not."""
    row = board_data.cached_row(engine, customer, item_id)
    if row is None:
        return None
    branch = _text(name).strip("/").strip()
    base = _text(source)
    if not branch:
        raise ValueError(NO_NAME)
    if not base:
        raise ValueError(NO_SOURCE)
    refused = _refused(engine, customer)
    if refused is not None:
        return refused
    wid, label, log = int(row["id"]), work_items.tracker_label(engine, customer), _log(engine)
    manager = engine.manager
    try:
        listed = await asyncio.to_thread(manager.list_repositories, customer, wid)
    except Exception as exc:  # a client that raised: nothing made
        message = f"Could not reach {label}: {exc}"
        log.warning(f"[BRANCH] Couldn't make '{branch}' for #{wid} ({customer}): {message}")
        return Made(False, message)
    repo = next((r for r in listed or () if isinstance(r, dict)
                 and _text(r.get("id")) == _text(repository)), None)
    if repo is None:
        raise ValueError(NOT_A_REPOSITORY.format(repository=repository, id=wid))
    try:
        ok, answer = await asyncio.to_thread(
            manager.create_branch, customer, repo["id"], repo.get("project_id"), branch, base,
            wid)
        ours = False
    except Exception as exc:
        ok, answer, ours = False, f"Could not reach {label}: {exc}", True
    if not ok:
        message = work_items._refusal(engine, customer, label, answer, ours, "the branch")
        log.warning(f"[BRANCH] Couldn't make '{branch}' for #{wid} ({customer}): {message}")
        return Made(False, message)
    answer = _text(answer)
    warning = answer if not_linked(answer) is not None else None
    log.info(f"[BRANCH] #{wid} ({customer}): {answer} in {repo.get('name')}")
    return Made(True, answer, branch, _text(repo.get("name")), warning)


def repositories(engine, customer, work_item_id=None, project=None) -> tuple:
    """The repositories of the item's project (else `project`, else the
    customer's main one), the one named like the project first, each with its
    branches and default branch. Blocking: run it in a worker thread."""
    listed = [r for r in engine.manager.list_repositories(customer, work_item_id, project) or ()
              if isinstance(r, dict) and _text(r.get("id"))]
    if not listed:
        return ()

    def read(repo):
        return _repository(engine, customer, repo, work_item_id, project)

    with ThreadPoolExecutor(max_workers=min(MAX_PARALLEL_READS, len(listed))) as pool:
        return tuple(pool.map(read, listed))


def first_repository(engine, customer, project=None) -> Repository | None:
    """The first repository of the customer's tracker `project` (its main
    one by default), where an add's branch is made, with its branches and
    default branch; None where there is none or it can't be read (logged).
    Blocking: run it in a worker thread."""
    try:
        listed = [r for r in engine.manager.list_repositories(customer, None, project) or ()
                  if isinstance(r, dict) and _text(r.get("id"))]
        return _repository(engine, customer, listed[0], None, project) if listed else None
    except Exception as exc:
        _log(engine).warning(f"[BRANCH] No repositories for {customer} "
                             f"({project or 'its main project'}): {exc}")
        return None


def branch_template(engine, customer, wtype, settings_folder) -> str | None:
    """The tracker's branch template for the type among the user's form
    defaults (tracker_defaults.yml in `settings_folder`); None without one,
    or without a folder."""
    if settings_folder is None:
        return None
    stored = load_tracker_defaults(Path(settings_folder))
    return defaults_for(stored, engine.tracker_name(customer) or "", wtype).get(
        "branch_template") or None


def suggested_name(engine, customer, wtype, item_id, title, settings_folder=None) -> str:
    """The branch name an item of `wtype` is suggested: the tracker's
    template for it filled in, else <type>/<id>-<slug>."""
    return suggest_branch_name(wtype, item_id, title,
                               branch_template(engine, customer, wtype, settings_folder))


def not_linked(message) -> str | None:
    """Why a made branch was not linked to its item, from the tracker's
    message ("Branch '<x>' created, but linking it to #<n> failed:
    <reason>"); None for a message that says no such thing."""
    match = _NOT_LINKED.match(_text(message))
    return match.group(1) if match else None


# ── internals ───────────────────────────────────────────────────────────────


def _refused(engine, customer) -> Made | None:
    """Why nothing can be done with the customer's branches: not connected,
    or a tracker without them; None when it can."""
    name = work_items.tracker_label(engine, customer)
    if engine is None or not engine.connected(customer):
        return Made(False, f"Not connected to {name}", connected=False)
    if not engine.capabilities(customer).branches:
        return Made(False, NO_BRANCHES.format(tracker=name))
    return None


def _repository(engine, customer, repo: dict, work_item_id, project) -> Repository:
    """One listed repository with its branches, the default first; the
    default alone where none could be listed (a failed read logged)."""
    default = _text(repo.get("default_branch"))
    try:
        names = engine.manager.list_branches(customer, repo["id"], work_item_id, project)
    except Exception as exc:
        _log(engine).warning(f"[BRANCH] No branches of {repo.get('name')} ({customer}): {exc}")
        names = []
    names = list(dict.fromkeys(t for t in map(_text, names or ()) if t))
    if default in names:
        names.remove(default)
        names.insert(0, default)
    elif not names and default:
        names = [default]
    return Repository(id=_text(repo["id"]), name=_text(repo.get("name")), default_branch=default,
                      project_id=_text(repo.get("project_id")), branches=tuple(names))


def _log(engine) -> logging.Logger:
    """The engine's logger: the user's (events.user_logger)."""
    return getattr(engine, "log", None) or logging.getLogger(__name__)


def _text(value) -> str:
    return "" if value is None else str(value).strip()
