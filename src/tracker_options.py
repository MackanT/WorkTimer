"""The stop dialog's tracker choices (spec next-ui-build-1 B7).

Plain functions over a user's TrackerEngine, with no UI: the NiceGUI dialogs
(pages/time_tracking.build_devops_selector) and the API (GET
/api/tracker/options) both show what these answer.

The Tracker-ID list holds a customer's open work items (not started or in
progress, by their own process' state categories), newest (highest id) first.
When the project has a default work item, that item and its whole subtree (an
Epic's features and stories, a Feature's stories) come first as the
recommended picks. A customer with several tracker projects picks the project
first, the default item's, else the main one, and the list holds that
project's items. No items loaded yet (the engine's `df` None, during the
user's first sync) lists none.
"""

from dataclasses import dataclass

import pandas as pd

# The columns an empty frame needs, before the user's first sync loads items.
_NO_ITEMS = ["customer_name", "id", "state", "display_name"]


@dataclass(frozen=True)
class ItemOption:
    """A work item the Tracker-ID list offers."""

    id: int
    label: str
    """Its display name, "User Story: 103 - Title": what extract_devops_id reads."""
    recommended: bool
    """In the project's default item's subtree: listed first, marked."""


@dataclass(frozen=True)
class TrackerChoices:
    """What the stop dialog's tracker section offers for a customer."""

    projects: list
    """The customer's tracker projects, main first."""
    project: str | None
    """The project whose items are listed, when the customer has several to
    pick from; None lists all the customer's items."""
    items: list
    """The ItemOptions, recommended first."""
    selected_id: int | None
    """The default work item, when it is listed: the preselected one."""


def recommended_first(cust_df: pd.DataFrame, selectable_labels: list, default_id) -> tuple:
    """Order work-item options so the project's default item and its whole
    subtree come first (BFS: the item, then children, then grandchildren —
    each level newest-id first), the remaining options after, original order
    kept.

    Returns (ordered_labels, recommended_count) — the first `recommended_count`
    entries belong to the default item's subtree, so callers can mark them.

    `cust_df` is the customer's full work-item frame (all states, so parent
    chains stay intact); `selectable_labels` are the display names actually
    offered in the dropdown. Unknown/missing default → order unchanged."""
    try:
        default_id = int(default_id)
    except (TypeError, ValueError):
        return selectable_labels, 0

    children: dict = {}
    labels_by_id: dict = {}
    for _, r in cust_df.iterrows():
        try:
            rid = int(r["id"])
        except (TypeError, ValueError):
            continue
        labels_by_id[rid] = r.get("display_name")
        pid = r.get("parent_id")
        if pid is not None and not pd.isna(pid):
            children.setdefault(int(pid), []).append(rid)

    order, seen = [], set()
    queue = [default_id]
    while queue:
        cur = queue.pop(0)
        if cur in seen:
            continue
        seen.add(cur)
        order.append(cur)
        queue.extend(sorted(children.get(cur, []), reverse=True))

    selectable = set(selectable_labels)
    rec = [labels_by_id[i] for i in order if labels_by_id.get(i) in selectable]
    rec_set = set(rec)
    return rec + [lbl for lbl in selectable_labels if lbl not in rec_set], len(rec)


def default_item(git_id) -> int | None:
    """A project's default work item as an id: None for none (0, empty, not
    a number)."""
    try:
        item = int(git_id)
    except (TypeError, ValueError):
        return None
    return item if item > 0 else None


def customer_items(engine, customer: str) -> pd.DataFrame:
    """The customer's cached work items, every state (so parent chains stay
    whole); none before the user's first sync has loaded any."""
    df = engine.df
    if df is None:
        df = pd.DataFrame(columns=_NO_ITEMS)
    return df[df["customer_name"] == customer]


def listed_project(engine, customer: str, default_id=None, items=None) -> str | None:
    """The tracker project to list first for a customer with several (whose
    cached items know their project): the default item's when it is one of
    them, else the main one. None for a customer with one: its list holds all
    its items. `items`: customer_items(), when the caller has them."""
    items = customer_items(engine, customer) if items is None else items
    projects = engine.projects(customer)
    if len(projects) < 2 or "project" not in items.columns:
        return None
    default_id = default_item(default_id)
    if default_id is not None:
        own = items.loc[items["id"] == default_id, "project"].dropna()
        if not own.empty and own.iloc[0] in projects:
            return own.iloc[0]
    return projects[0]


def item_options(engine, customer: str, project: str | None = None, default_id=None,
                 items=None) -> list:
    """The Tracker-ID list: the customer's open items (in `project`, when
    given), newest first, the default item's subtree first and marked
    recommended. `items`: customer_items(), when the caller has them."""
    items = customer_items(engine, customer) if items is None else items
    in_project = (items if project is None
                  else items[engine.project_mask(items, customer, project)])
    # Newest (highest id) first — most likely related to current work.
    open_items = in_project[engine.open_mask(in_project)][
        ["display_name", "id"]
    ].dropna().sort_values("id", ascending=False)
    labels = open_items["display_name"].tolist()
    count = 0
    default_id = default_item(default_id)
    if default_id is not None:
        labels, count = recommended_first(in_project, labels, default_id)
    ids = dict(zip(open_items["display_name"], open_items["id"]))
    return [ItemOption(int(ids[label]), str(label), i < count) for i, label in enumerate(labels)]


def tracker_choices(engine, customer: str, default_id=None,
                    project: str | None = None) -> TrackerChoices:
    """What the stop dialog offers for a timer of `customer` on a project
    whose default work item is `default_id` (none: 0 or None). The list is
    listed_project()'s, or `project`'s when that is another of the
    customer's tracker projects; the default item is preselected when it is
    in the list."""
    default_id = default_item(default_id)
    items = customer_items(engine, customer)
    projects = list(engine.projects(customer))
    listed = listed_project(engine, customer, default_id, items)
    if listed is not None and project in projects:
        listed = project
    options = item_options(engine, customer, listed, default_id, items)
    selected = default_id if any(o.id == default_id for o in options) else None
    return TrackerChoices(projects, listed, options, selected)
