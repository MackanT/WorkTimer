"""The work-item settings both apps read and change (spec next-ui-build-8 D2;
decision 57's Q13, Q15): no UI and no FastAPI.

Four of the user's own files (ConfigLoader.USER_FILES), each found through
the loader's `user_path`:

- **tracker_defaults.yml**, the add form's defaults per tracker and level
  (src/tracker_defaults.py reads them where they are used);
- **description_templates.yml**, the user's description templates per level,
  merged over the shipped ones in config_ui.yml (`merge_description_templates`);
- **devops_contacts.yml**, each customer's contacts, assignees and default
  assignee;
- **devops_tags.yml**, the tags a new work item offers.

**Read fresh, change one.** Every change takes the module's lock, reads the
file from disk, changes only the one entry it is about (one tracker + level,
one level's template, one customer's lists, one tag), keeps everything else
in the file as it was, and writes it beside the file and moves it over it
(os.replace), so a reader never meets half a file. Two tabs, or a tab and
the API, therefore never write back each other's stale copy. Then it
reloads the loader's cached copy (`ConfigLoader.reload_config`), so the
loader's contacts, tags and UI config, which NiceGUI's dialogs read, show
the change; tracker_defaults.yml is read when used and has nothing cached.

A file that is missing reads as empty, except devops_contacts.yml and
devops_tags.yml, which read as their shipped template (config/<file>.template),
as the loader would create them: a first change keeps the template's entries.
A file that is not YAML, or not a mapping, is refused with Unreadable (a
ValueError) before anything is written, since writing over it would drop
what it holds; the reads give nothing from it.

Form defaults: NiceGUI's card saves a tracker + level's whole entry
(`save_form_defaults`); the API's PUT changes only the fields it is sent
(`update_form_defaults`, spec D21 Q21), so a field saved meanwhile in
another tab, or in NiceGUI, is kept.

Contacts: a name that differs from another only in letter case (casefold)
is the same person (spec D21 Q20), in the contacts and in the assignees: a
read lists each person once, in the first spelling the list has; an add
skips one that is there in another case (`has_person`, which NiceGUI's
Fetch members and the API's tick them by too); a removal takes out every
spelling. `default_assignee` is one of the customer's assignees, matched
case aside and given in the assignee's spelling; removing that person from
the Assignees clears it. The contacts file's `default` block is kept as it
is and never read here (57's Q3).

Tags: a tag's name is unique, case aside: an add or a rename onto a name
another tag has is refused with NameTaken ("A tag named 'x' already
exists."). A name holding ";" is refused too, with HoldsSeparator ("A tag
can't contain ;"): Azure DevOps separates its tags with ";", so it would get
two (work_item_add refuses such a tag on an add). HoldsSeparator is a
NameTaken, so whoever shows NameTaken's message (NiceGUI's tag dialog) shows
this one as well. An edit keeps the tag's place in the list, and an icon or
colour left empty keeps the tag's own (its colour, else DEFAULT_TAG_COLOR).

What the settings cards offer (spec next-ui-build-8 D10, D15) is read here
too, for the API's settings routes: each tracker's types for the form
defaults (as NiceGUI's Form defaults card lists them), each with the add
form's State and Initial board column choices for it (work_item_add.options,
so a default chosen among them is one the add applies), the Source choices,
and the levels the description templates are kept for (as NiceGUI's
Description templates card lists them).

Renames (spec next-ui-build-8 D3; 57's Q14): the files are keyed by name, so
once a tracker or a customer is renamed (the API's PUT and NiceGUI's entity
form, after the rename succeeded), `rename_tracker` moves its form defaults
and `rename_customer` its contacts, assignees and default assignee to the new
name, in the old one's place, read fresh and changing that one entry. A new
name that has settings of its own keeps them, and the old name's stay where
they are, with a warning on the caller's log: they are never merged. A
rename never raises for its file: one that cannot be read or written is a
warning too, as the rename itself is done.
"""

import copy
import logging
import os
import threading
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

import yaml

from .config import ConfigLoader, tag_color
from .tracker_defaults import ALL_TYPES, DEFAULT_FIELDS, load_tracker_defaults, normalise_entry

FORM_DEFAULTS_FILE = "tracker_defaults.yml"
TEMPLATES_FILE = "description_templates.yml"
CONTACTS_FILE = "devops_contacts.yml"
TAGS_FILE = "devops_tags.yml"

SHIPPED_UI_FILE = "config_ui.yml"
"""Where the shipped description templates live (the add form's
description_editor field)."""

PEOPLE_FIELDS = ("contacts", "assignees")
"""A customer's two lists of people."""

# One change at a time across every file and user: a change reads, changes
# and writes its file, then reloads the loader, and a second one waiting here
# reads what the first wrote.
_lock = threading.Lock()

logger = logging.getLogger(__name__)
"""Where a rename's warning goes when its caller names no log."""


HOLDS_SEPARATOR = "A tag can't contain ;"
"""A tag Azure DevOps would split in two (it separates its tags with ";")."""


class NameTaken(ValueError):
    """A tag add or rename onto a name another tag has (case aside), or one
    no tag can have (HoldsSeparator)."""

    def __init__(self, name: str, message: str | None = None):
        super().__init__(message or f"A tag named '{name}' already exists.")
        self.name = name


class HoldsSeparator(NameTaken):
    """A tag add or rename onto a name holding ";" (HOLDS_SEPARATOR)."""

    def __init__(self, name: str):
        super().__init__(name, HOLDS_SEPARATOR)


class Unreadable(ValueError):
    """The user's file is not YAML, or not a mapping: nothing is written over
    it. `filename` names which."""

    def __init__(self, filename: str, message: str):
        super().__init__(message)
        self.filename = filename


# ── the files ───────────────────────────────────────────────────────────────


def _template_of(loader: ConfigLoader, filename: str) -> Path:
    return loader.config_folder / f"{filename}.template"


def _parse(path: Path) -> dict:
    """`path` as a mapping ({} for an empty file); Unreadable when it is not
    YAML or not a mapping."""
    try:
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
    except (yaml.YAMLError, UnicodeDecodeError) as ex:
        raise Unreadable(path.name, f"{path} is not valid YAML: {ex}") from ex
    if data is None:
        return {}
    if not isinstance(data, dict):
        raise Unreadable(path.name,
                         f"{path} does not hold settings (a mapping of names to values)")
    return data


def _stored(loader: ConfigLoader, filename: str) -> dict:
    """The user's `filename` as a mapping: {} without one, or its shipped
    template where it has one (the contacts and tags). ValueError for a file
    that is not YAML or not a mapping."""
    path = loader.user_path(filename)
    if path.exists():
        return _parse(path)
    template = _template_of(loader, filename)
    return _parse(template) if template.exists() else {}


def _readable(loader: ConfigLoader, filename: str) -> dict:
    """What a read gives: the stored mapping, {} where it cannot be read."""
    try:
        return _stored(loader, filename)
    except (OSError, ValueError):
        return {}


def _write(path: Path, write: Callable) -> None:
    """Write `path` through `write(file)` beside it, then move it over it."""
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(f"{path.name}.saving")
    try:
        with partial.open("w", encoding="utf-8") as f:
            write(f)
        os.replace(partial, path)
    finally:
        partial.unlink(missing_ok=True)  # left only when the write failed


def _dump(data: dict) -> Callable:
    return lambda f: yaml.safe_dump(data, f, allow_unicode=True, default_flow_style=False,
                                    sort_keys=False)


def _reload(loader: ConfigLoader, filename: str) -> None:
    """Refresh the loader's cached copy of `filename`, once it has one (an
    unloaded loader reads every file when it loads)."""
    if loader.configs:
        loader.reload_config(filename)


def _change(loader: ConfigLoader, filename: str, change: Callable[[dict], Any]) -> Any:
    """Read the user's `filename` fresh, let `change` change it in place, and
    write it, then reload the loader: `change`'s answer. Where `change`
    changed nothing, or raised, nothing is written."""
    with _lock:
        data = _stored(loader, filename)
        before = copy.deepcopy(data)
        result = change(data)
        if data != before:
            _write(loader.user_path(filename), _dump(data))
            _reload(loader, filename)
        return result


def _mapping(parent: dict, key: str) -> dict:
    """parent[key] as a mapping, put there when it is missing or not one."""
    value = parent.get(key)
    if not isinstance(value, dict):
        value = parent[key] = {}
    return value


def _text(value) -> str:
    return value.strip() if isinstance(value, str) else ""


def _required(value, what: str) -> str:
    """`value` stripped; ValueError when that leaves nothing."""
    text = _text(value)
    if not text:
        raise ValueError(f"{what} is required.")
    return text


def _key(value, what: str) -> str:
    """A name the file is keyed by (a tracker, a level, a customer) as it is
    given; ValueError for an empty one."""
    _required(value, what)
    return value


# ── form defaults (tracker_defaults.yml) ────────────────────────────────────


def read_form_defaults(loader: ConfigLoader) -> dict:
    """{tracker_name: {level_or_*: {field: value}}}, as
    tracker_defaults.load_tracker_defaults reads it: {} when unconfigured or
    unreadable, a legacy flat entry as the "*" level."""
    return load_tracker_defaults(loader.user_path(FORM_DEFAULTS_FILE).parent)


def _clean_defaults(values: Mapping) -> dict:
    """The values worth keeping, each of DEFAULT_FIELDS: text stripped, empty
    text and None left out. ValueError for another field."""
    unknown = sorted(set(values) - set(DEFAULT_FIELDS))
    if unknown:
        raise ValueError(f"Not a form default: {', '.join(unknown)}")
    clean = {}
    for field in DEFAULT_FIELDS:
        value = values.get(field)
        if isinstance(value, str):
            value = value.strip()
        if value is None or value == "":
            continue
        clean[field] = value
    return clean


def save_form_defaults(loader: ConfigLoader, tracker: str, level: str | None,
                       values: Mapping) -> dict:
    """Make `values` the defaults of `tracker` + `level` (None or "*": all
    types), the tracker's other levels and every other tracker as the file
    has them. Empty values are left out, and with none left the entry goes
    (a tracker with no entries goes too). Returns the entry as saved ({}
    when it went)."""
    tracker = _key(tracker, "A tracker")
    level = level if _text(level) else ALL_TYPES
    clean = _clean_defaults(values)

    def change(data):
        trackers = _mapping(data, "trackers")
        entry = normalise_entry(trackers.get(tracker)) or {}
        if clean:
            entry[level] = clean
        else:
            entry.pop(level, None)
        if entry:
            trackers[tracker] = entry
        else:
            trackers.pop(tracker, None)
        return dict(clean)

    return _change(loader, FORM_DEFAULTS_FILE, change)


def _blank(value) -> bool:
    """A form default's value that keeps none: None, or text with nothing
    but spaces."""
    return value is None or (isinstance(value, str) and not value.strip())


def update_form_defaults(loader: ConfigLoader, tracker: str, level: str | None,
                         changes: Mapping) -> dict:
    """Change only the fields in `changes` of `tracker` + `level`'s defaults
    (None or "*": all types), in the file as it is now (the API's PUT, spec
    D21 Q21): a field left out keeps what the file has for that tracker and
    level, one given as None or "" (or spaces) is cleared, and any other
    value replaces it (text stripped). With no field left the entry goes (a
    tracker with no entries goes too); the tracker's other levels and every
    other tracker stay as the file has them. Returns the entry as saved ({}
    when it went). ValueError for a field that is not a form default
    (DEFAULT_FIELDS), before the file is touched."""
    tracker = _key(tracker, "A tracker")
    level = level if _text(level) else ALL_TYPES
    unknown = sorted(set(changes) - set(DEFAULT_FIELDS))
    if unknown:
        raise ValueError(f"Not a form default: {', '.join(unknown)}")
    cleared = {field for field, value in changes.items() if _blank(value)}
    given = {field: value.strip() if isinstance(value, str) else value
             for field, value in changes.items() if field not in cleared}

    def change(data):
        stored = data.get("trackers")
        entry = (normalise_entry(stored.get(tracker)) if isinstance(stored, dict) else None) or {}
        before = entry.get(level)
        values = {f: v for f, v in (before or {}).items() if f not in cleared}
        values.update(given)
        if values and values == before:
            return dict(values)  # nothing changes: nothing is written
        if not values and before is None:
            return {}  # nothing there, nothing given
        if values:
            entry[level] = values
        else:
            entry.pop(level, None)
        trackers = _mapping(data, "trackers")
        if entry:
            trackers[tracker] = entry
        else:
            trackers.pop(tracker, None)
        return dict(values)

    return _change(loader, FORM_DEFAULTS_FILE, change)


# ── description templates (description_templates.yml) ───────────────────────


def _add_form_field(loader: ConfigLoader, name: str) -> dict:
    """The add form's field `name` as config_ui.yml ships it ({} without
    one, or where the file cannot be read)."""
    try:
        ui_yaml = _parse(loader.user_path(SHIPPED_UI_FILE))
    except (OSError, ValueError):
        return {}
    fields = ((ui_yaml.get("board_devops_forms") or {}).get("add") or {}).get("fields") or []
    return next((f for f in fields if isinstance(f, dict) and f.get("name") == name), {})


def shipped_templates(loader: ConfigLoader) -> dict:
    """{level: text}: the templates config_ui.yml ships ({} where it cannot
    be read)."""
    templates = _add_form_field(loader, "description_editor").get("templates")
    if not isinstance(templates, dict):
        return {}
    return {k: v for k, v in templates.items() if isinstance(v, str)}


def own_templates(loader: ConfigLoader) -> dict:
    """{level: text}: the user's own templates, the ones their file holds."""
    templates = _readable(loader, TEMPLATES_FILE).get("templates")
    if not isinstance(templates, dict):
        return {}
    return {k: v for k, v in templates.items() if isinstance(v, str)}


def read_templates(loader: ConfigLoader) -> dict:
    """{level: text}: the shipped templates with the user's own over them,
    as the add form gets them (merge_description_templates); a level the
    user added comes after the shipped ones."""
    return {**shipped_templates(loader), **own_templates(loader)}


def save_template(loader: ConfigLoader, level: str, text: str) -> None:
    """Make `text` the user's template for `level`, every other level as the
    file has it."""
    level = _key(level, "A level")
    text = text if isinstance(text, str) else ""

    def change(data):
        _mapping(data, "templates")[level] = text

    _change(loader, TEMPLATES_FILE, change)


def reset_template(loader: ConfigLoader, level: str) -> str:
    """Drop the user's own template for `level`, so the shipped one applies:
    returns that ("" where none ships). Without one of their own, nothing is
    written."""
    level = _key(level, "A level")

    def change(data):
        templates = data.get("templates")
        if isinstance(templates, dict):
            templates.pop(level, None)

    _change(loader, TEMPLATES_FILE, change)
    return shipped_templates(loader).get(level, "")


# ── contacts and assignees (devops_contacts.yml) ────────────────────────────


@dataclass(frozen=True)
class Contacts:
    """One customer's entry in the contacts file."""

    contacts: tuple = ()
    assignees: tuple = ()
    default_assignee: str | None = None
    """One of the assignees, or None."""


def _person(item) -> str:
    """One entry of a list of people as text, stripped ("" for none)."""
    return str(item).strip() if item is not None else ""


def _people(value) -> list:
    """A list of people as text, each once, case aside, in the first
    spelling the list has; empty ones left out."""
    if not isinstance(value, list):
        return []
    found, seen = [], set()
    for item in value:
        text = _person(item)
        if text and text.casefold() not in seen:
            seen.add(text.casefold())
            found.append(text)
    return found


def _spelling(people: Iterable, name: str) -> str | None:
    """How `people` spell `name`, matched case aside; None when they don't
    hold it."""
    folded = _text(name).casefold()
    if not folded:
        return None
    return next((p for p in people if _person(p).casefold() == folded), None)


def has_person(people: Iterable, name: str) -> bool:
    """`people` (a list of names) hold `name`, case aside: the same person
    (spec D21 Q20). Fetch members ticks and locks such a member, in both
    apps."""
    return _spelling(people, name) is not None


def _customers(data: dict) -> dict:
    customers = data.get("customers")
    return customers if isinstance(customers, dict) else {}


def contact_customers(loader: ConfigLoader) -> list:
    """The customers the contacts file has an entry for, in its order."""
    return [str(name) for name in _customers(_readable(loader, CONTACTS_FILE))]


def customer_contacts(loader: ConfigLoader, customer: str) -> Contacts:
    """`customer`'s contacts, assignees and default assignee: each list with
    each person once, case aside, in the first spelling; the default in its
    assignee's spelling (matched case aside), None when it is not one of the
    assignees. Empty for a customer the file has no entry for."""
    entry = _customers(_readable(loader, CONTACTS_FILE)).get(customer)
    if not isinstance(entry, dict):
        return Contacts()
    assignees = _people(entry.get("assignees"))
    return Contacts(contacts=tuple(_people(entry.get("contacts"))),
                    assignees=tuple(assignees),
                    default_assignee=_spelling(assignees, entry.get("default_assignee")))


def _field(field: str) -> str:
    if field not in PEOPLE_FIELDS:
        raise ValueError(f"Not a list of people: {field}")
    return field


def _entry(data: dict, customer: str) -> dict:
    """The customer's entry, put there when it is missing."""
    return _mapping(_mapping(data, "customers"), customer)


def _list(entry: dict, field: str) -> list:
    value = entry.get(field)
    if not isinstance(value, list):
        value = entry[field] = []
    return value


def add_people(loader: ConfigLoader, customer: str, field: str, names: Iterable) -> int:
    """Add each of `names` to the customer's `field` (contacts or assignees)
    that it lacks, case aside (a name there in another letter case is the
    same person, and so are two of `names`), after the ones it has, as
    spelled; the customer's entry is made when it has none. Returns how many
    were added."""
    customer = _key(customer, "A customer")
    field = _field(field)
    wanted = [n for n in (_text(name) for name in names) if n]
    if not wanted:
        return 0

    def change(data):
        listed = _list(_entry(data, customer), field)
        held = {person.casefold() for person in _people(listed)}
        added = 0
        for name in wanted:
            if name.casefold() not in held:
                listed.append(name)
                held.add(name.casefold())
                added += 1
        return added

    return _change(loader, CONTACTS_FILE, change)


def add_person(loader: ConfigLoader, customer: str, field: str, name: str) -> bool:
    """Add `name` to the customer's `field` (contacts or assignees): True
    when it was added, False when it was there already, in any letter
    case."""
    return add_people(loader, customer, field, [_required(name, "A name")]) == 1


def remove_person(loader: ConfigLoader, customer: str, field: str, name: str) -> bool:
    """Take `name` out of the customer's `field`, every spelling of it (case
    aside): True when it was there. Removing the default assignee (in any
    letter case) from the assignees clears the default."""
    customer = _key(customer, "A customer")
    field = _field(field)
    folded = _required(name, "A name").casefold()

    def change(data):
        entry = _customers(data).get(customer)
        listed = entry.get(field) if isinstance(entry, dict) else None
        if not isinstance(listed, list):
            return False
        kept = [item for item in listed if _person(item).casefold() != folded]
        entry[field] = kept
        if (field == "assignees"
                and _person(entry.get("default_assignee")).casefold() == folded):
            entry["default_assignee"] = None
        return len(kept) != len(listed)

    return _change(loader, CONTACTS_FILE, change)


def set_default_assignee(loader: ConfigLoader, customer: str, name: str | None) -> None:
    """Make `name` the customer's default assignee (None or "": none), in
    the spelling its assignees have it (matched case aside). ValueError for
    a name that is not one of its assignees."""
    customer = _key(customer, "A customer")
    name = _text(name) or None

    def change(data):
        entry = _customers(data).get(customer)
        if name is None:
            if isinstance(entry, dict) and _person(entry.get("default_assignee")):
                entry["default_assignee"] = None
            return
        listed = (_spelling(_people(entry.get("assignees")), name)
                  if isinstance(entry, dict) else None)
        if listed is None:
            raise ValueError(f"{name} is not one of {customer}'s assignees")
        entry["default_assignee"] = listed

    _change(loader, CONTACTS_FILE, change)


def add_customer(loader: ConfigLoader, customer: str) -> bool:
    """Give `customer` an empty entry: True when it had none (NiceGUI's Add
    customer)."""
    customer = _key(customer, "A customer")

    def change(data):
        customers = _mapping(data, "customers")
        if isinstance(customers.get(customer), dict):
            return False
        customers[customer] = {"contacts": [], "assignees": [], "default_assignee": None}
        return True

    return _change(loader, CONTACTS_FILE, change)


def delete_customer(loader: ConfigLoader, customer: str) -> bool:
    """Drop `customer`'s entry: True when it had one (NiceGUI's Delete
    customer)."""

    def change(data):
        return _customers(data).pop(customer, None) is not None

    return _change(loader, CONTACTS_FILE, change)


def _reset_to_template(loader: ConfigLoader, filename: str) -> None:
    """Replace the user's `filename` with its shipped template's text, then
    reload the loader. A file that holds that text already is left as it is
    (nothing written, its mtime kept): a change that changes nothing writes
    nothing. FileNotFoundError without a template."""
    template = _template_of(loader, filename)
    if not template.exists():
        raise FileNotFoundError(f"{template} not found")
    content = template.read_text(encoding="utf-8")
    path = loader.user_path(filename)
    with _lock:
        if _text_of(path) != content:
            _write(path, lambda f: f.write(content))
        _reload(loader, filename)


def _text_of(path: Path) -> str | None:
    """The file's text as a write of it would read back; None when it is
    missing or cannot be read as text."""
    try:
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None


def reset_contacts(loader: ConfigLoader) -> None:
    """Replace the contacts file with its shipped template (NiceGUI's Reset
    contacts); one that holds it already is not written. FileNotFoundError
    without one."""
    _reset_to_template(loader, CONTACTS_FILE)


# ── tags (devops_tags.yml) ──────────────────────────────────────────────────


@dataclass(frozen=True)
class Tag:
    name: str
    icon: str | None
    color: str
    """Its colour as it loads: DEFAULT_TAG_COLOR when it has none."""


def _tag(entry: dict) -> Tag:
    return Tag(name=_text(entry.get("name")), icon=_text(entry.get("icon")) or None,
               color=tag_color(entry.get("color")))


def _tag_list(data: dict) -> list:
    tags = data.get("devops_tags")
    if not isinstance(tags, list):
        tags = data["devops_tags"] = []
    return tags


def read_tags(loader: ConfigLoader) -> list:
    """The user's tags as [Tag], in their order (entries without a name left
    out)."""
    tags = _readable(loader, TAGS_FILE).get("devops_tags")
    if not isinstance(tags, list):
        return []
    return [_tag(t) for t in tags if isinstance(t, dict) and _text(t.get("name"))]


def _named(tags: list, name: str) -> dict | None:
    return next((t for t in tags if isinstance(t, dict) and _text(t.get("name")) == name), None)


def _tag_name(value) -> str:
    """A tag's name, stripped: ValueError when that leaves nothing,
    HoldsSeparator when it holds ";"."""
    name = _required(value, "Name")
    if ";" in name:
        raise HoldsSeparator(name)
    return name


def _refuse_taken(tags: list, name: str, own: dict | None = None) -> None:
    folded = name.casefold()
    for t in tags:
        if t is not own and isinstance(t, dict) and _text(t.get("name")).casefold() == folded:
            raise NameTaken(name)


def add_tag(loader: ConfigLoader, name: str, icon: str | None = None,
            color: str | None = None) -> Tag:
    """Add a tag after the others. NameTaken when one has its name, case
    aside; HoldsSeparator for a name holding ";"."""
    name = _tag_name(name)

    def change(data):
        tags = _tag_list(data)
        _refuse_taken(tags, name)
        entry: dict = {"name": name}
        if _text(icon):
            entry["icon"] = _text(icon)
        entry["color"] = tag_color(color)
        tags.append(entry)
        return _tag(entry)

    return _change(loader, TAGS_FILE, change)


def edit_tag(loader: ConfigLoader, original: str, name: str, icon: str | None = None,
             color: str | None = None) -> Tag:
    """Change the tag named `original` in its place: its name (a rename),
    its icon and colour, an empty one keeping the tag's own. A tag gone
    meanwhile is added anew. NameTaken for a new name another tag has, case
    aside; HoldsSeparator for a name holding ";"."""
    name = _tag_name(name)

    def change(data):
        tags = _tag_list(data)
        tag = _named(tags, _text(original))
        if tag is None or name != _text(original):
            _refuse_taken(tags, name, own=tag)
        if tag is None:
            tag = {"name": name}
            tags.append(tag)
        tag["name"] = name
        if _text(icon):
            tag["icon"] = _text(icon)
        tag["color"] = tag_color(_text(color) or tag.get("color"))
        return _tag(tag)

    return _change(loader, TAGS_FILE, change)


def delete_tag(loader: ConfigLoader, name: str) -> bool:
    """Drop the tag named `name`: True when there was one."""

    def change(data):
        tags = _tag_list(data)
        kept = [t for t in tags if not (isinstance(t, dict) and _text(t.get("name")) == name)]
        data["devops_tags"] = kept
        return len(kept) != len(tags)

    return _change(loader, TAGS_FILE, change)


def reset_tags(loader: ConfigLoader) -> None:
    """Replace the tags with the shipped template's; a file that holds them
    already is not written. FileNotFoundError without one."""
    _reset_to_template(loader, TAGS_FILE)


# ── what the cards offer (the API's settings routes) ────────────────────────


def sources(loader: ConfigLoader) -> list:
    """Source's choices: the add form's, as config_ui.yml ships them (Teams,
    Email, …); free entry is allowed besides."""
    options = _add_form_field(loader, "source").get("options")
    if not isinstance(options, list):
        return []
    return list(dict.fromkeys(_text(o) for o in options if _text(o)))


def engine_types(engine, customers: Iterable | None = None) -> list:
    """Every work-item type of the connected customers' tracker projects (all
    of them, or those among `customers`), root → leaf, the task level
    included (Basic's Issue, Scrum's Product Backlog Item, a Bug on the task
    level …), each once, as NiceGUI's settings page lists them. Empty without
    an engine or a connection."""
    manager = getattr(engine, "manager", None) if engine is not None else None
    clients = (manager.clients or {}) if manager else {}
    wanted = None if customers is None else set(customers)
    types: list = []
    for customer in clients:
        if wanted is not None and customer not in wanted:
            continue
        for project in engine.projects(customer) or [None]:
            types += [t for level in engine.levels(customer, project) for t in level]
    return list(dict.fromkeys(types))


@dataclass(frozen=True)
class DefaultsLevel:
    """One of the Form defaults card's work-item types: ALL_TYPES ("All
    types") or a type, with what its State and Initial board column offer:
    the add form's choices for it (work_item_add.options), so a default
    chosen among them is one the add applies."""

    level: str
    states: tuple = ()
    """The type's states, as the add form offers them (All types: every
    type's, each once); empty while no customer of the tracker that has the
    type is connected."""
    columns: tuple = ()
    """Its initial board columns, as the add form offers them: none on the
    task level or where the status is the column (Jira); All types: every
    type's, each once."""


@dataclass(frozen=True)
class DefaultsTracker:
    """One of the user's trackers on the Form defaults card."""

    name: str
    kind: str | None
    """Its integration type (devops, jira, demo)."""
    board_column: bool
    """An Initial board column default applies: False on Jira, whose status
    is its board column."""
    branches: bool
    """It makes git branches: a Branch name template applies."""
    levels: tuple
    """DefaultsLevel: All types first, then its types root → leaf."""
    status_is_column: bool
    """Its status is its board column (the capability distinct_board_column
    off: Jira, the Demo Helpdesk), as work_item_add.options decides it for
    the add form: the card says "Status" for State (spec D21 Q23)."""


def tracker_shows(kind: str | None) -> tuple[bool, bool]:
    """(board_column, branches) for a tracker of integration type `kind`:
    whether an Initial board column default applies (not on Jira, whose
    status is its column) and a Branch name template (its type makes git
    branches), as NiceGUI's Form defaults card shows and saves them."""
    from .trackers.registry import get_provider_class

    provider = get_provider_class(kind or "devops")
    return kind != "jira", bool(provider and provider.capabilities().branches)


def _status_is_column(engine, customers: list, kind: str | None) -> bool:
    """The tracker's status is its board column: each of its connected
    `customers`' trackers has no board column of its own (the capability
    distinct_board_column off), as work_item_add.options decides it for the
    add form; with none connected, its tracker type's own capability (Jira:
    True; Azure DevOps and the Demo: False)."""
    from .trackers.registry import get_provider_class

    manager = getattr(engine, "manager", None) if engine is not None else None
    clients = (manager.clients or {}) if manager else {}
    connected = [c for c in clients if c in customers]
    if connected:
        return not any(engine.capabilities(c).distinct_board_column for c in connected)
    provider = get_provider_class(kind or "devops")
    return bool(provider) and not provider.capabilities().distinct_board_column


def _type_places(engine, customers: list) -> dict:
    """{type: (customer, project)}: each type of the connected `customers`'
    tracker projects, root → leaf as engine_types lists them, with the first
    customer and project that has it."""
    manager = getattr(engine, "manager", None) if engine is not None else None
    clients = (manager.clients or {}) if manager else {}
    places: dict = {}
    for customer in clients:
        if customer not in customers:
            continue
        for project in engine.projects(customer) or [None]:
            for level in engine.levels(customer, project):
                for wtype in level:
                    places.setdefault(wtype, (customer, project))
    return places


def _type_choices(engine, loader: ConfigLoader, place: tuple, wtype: str) -> tuple:
    """(states, columns) the add form offers a `wtype` item at `place`
    (customer, project); ((), ()) where they can't be had (logged)."""
    from . import work_item_add

    customer, project = place
    try:
        offered = work_item_add.options(engine, loader, customer, project, wtype,
                                        with_repository=False)
    except Exception as ex:
        logger.warning(f"The {wtype} choices of {customer} could not be read: {ex}")
        return (), ()
    return tuple(offered.states), tuple(offered.columns)


def form_default_trackers(engine, loader: ConfigLoader, trackers: Mapping,
                          customer_trackers: Mapping) -> list:
    """The Form defaults card's trackers: `trackers` {name: integration type}
    in their order, each with All types and its types as NiceGUI's card lists
    them (those of its connected customers' projects, as engine_types; with
    none connected, its tracker type's own hierarchy), and for each type the
    add form's State and Initial board column choices, from the first
    connected customer and project that has it, and whether its status is
    its board column (_status_is_column). `customer_trackers` is
    {customer: its tracker's name}; `engine` the user's ready tracker engine
    or None; `loader` the user's ConfigLoader. Blocking (Jira's statuses,
    Azure's board columns once per board): run it in a worker thread."""
    from .trackers.registry import get_provider_class

    found = []
    for name, kind in trackers.items():
        customers = [c for c, t in customer_trackers.items() if t == name]
        places = _type_places(engine, customers)
        types = list(places)
        if not types:  # none of its customers connected: its tracker type's own
            provider = get_provider_class(kind or "devops")
            types = list(dict.fromkeys(provider.type_hierarchy())) if provider else []
        choices = {t: (_type_choices(engine, loader, places[t], t) if t in places else ((), ()))
                   for t in types}
        every = DefaultsLevel(
            ALL_TYPES,
            states=tuple(dict.fromkeys(s for states, _ in choices.values() for s in states)),
            columns=tuple(dict.fromkeys(c for _, columns in choices.values() for c in columns)))
        board_column, branches = tracker_shows(kind)
        found.append(DefaultsTracker(
            name=name, kind=kind or None, board_column=board_column, branches=branches,
            levels=(every, *(DefaultsLevel(t, *choices[t]) for t in types if t != ALL_TYPES)),
            status_is_column=_status_is_column(engine, customers, kind)))
    return found


def template_levels(loader: ConfigLoader, engine=None) -> list:
    """The levels the Description templates card offers, as NiceGUI's lists
    them: the connected projects' types (engine_types), every registered
    tracker type's hierarchy, then any other level the user's templates have;
    Epic, Feature and User Story when that leaves none."""
    from .trackers.registry import available_providers, get_provider_class

    levels = engine_types(engine)
    for key in available_providers():
        try:
            hierarchy = get_provider_class(key).type_hierarchy()
        except Exception:
            continue
        levels += [t for t in dict.fromkeys(hierarchy) if t not in levels]
    levels += [level for level in read_templates(loader) if level not in levels]
    return levels or ["Epic", "Feature", "User Story"]


# ── renames (tracker_defaults.yml, devops_contacts.yml) ─────────────────────


def _empty(value) -> bool:
    """Nothing worth keeping: None, blank text, or a list or mapping holding
    only such values (NiceGUI's Add customer gives an entry with empty lists
    and no default)."""
    if value is None:
        return True
    if isinstance(value, str):
        return not value.strip()
    if isinstance(value, (list, tuple)):
        return all(_empty(v) for v in value)
    if isinstance(value, dict):
        return all(_empty(v) for v in value.values())
    return False


def _rename(loader: ConfigLoader, filename: str, section: str, old: str, new: str,
            what: str, settings: str, log: logging.Logger | None) -> bool:
    """Move `filename`'s `section`.<old> to `section`.<new>, in its place:
    True when it moved. `what` ("Tracker", "Customer") and `settings` (what
    the entry holds) name them in the warnings."""
    log = log or logger
    if not (_text(old) and _text(new)) or old == new:
        return False

    def change(data):
        entries = data.get(section)
        if not isinstance(entries, dict) or old not in entries:
            return "none"  # nothing to carry
        if new in entries and not _empty(entries[new]):
            return "none" if _empty(entries[old]) else "kept"
        # The new name's empty entry, if any, gives way to the old name's.
        data[section] = {(new if name == old else name): value
                         for name, value in entries.items() if name != new}
        return "moved"

    try:
        outcome = _change(loader, filename, change)
    except (OSError, ValueError) as ex:
        log.warning(f"{what} renamed to '{new}', but its {settings} could not be moved from "
                    f"'{old}': {ex}")
        return False
    if outcome == "kept":
        log.warning(f"{what} renamed to '{new}', but '{new}' has {settings} of its own: they "
                    f"are kept, and those of '{old}' stay under '{old}' in {filename}")
    return outcome == "moved"


def rename_tracker(loader: ConfigLoader, old: str, new: str,
                   log: logging.Logger | None = None) -> bool:
    """After the tracker `old` was renamed `new`: its form defaults (every
    level) move to `new`, in its place in tracker_defaults.yml, every other
    tracker's as the file has them. True when they moved; False when it had
    none, the name is the same, or `new` has form defaults of its own: they
    are kept, `old`'s stay under `old`, and a warning goes to `log` (the
    user's log; this module's logger without one), as it does when the file
    cannot be read or written. Never raises for the file."""
    return _rename(loader, FORM_DEFAULTS_FILE, "trackers", old, new, "Tracker",
                   "form defaults", log)


def rename_customer(loader: ConfigLoader, old: str, new: str,
                    log: logging.Logger | None = None) -> bool:
    """After the customer `old` was renamed `new`: its contacts, assignees
    and default assignee move to `new`, in its place in devops_contacts.yml,
    every other customer's (and the `default` block) as the file has them.
    True when they moved; False when it had none, the name is the same, or
    `new` has contacts or assignees of its own: they are kept, `old`'s stay
    under `old`, and a warning goes to `log` (the user's log; this module's
    logger without one), as it does when the file cannot be read or
    written. An empty entry of `new`'s (NiceGUI's Add customer) gives way.
    Never raises for the file."""
    return _rename(loader, CONTACTS_FILE, "customers", old, new, "Customer",
                   "contacts and assignees", log)
