"""The work-item settings and the tags (spec next-ui-build-8 D10, ticket 15):
the routes behind the new Settings' Work items section (Form defaults,
Description templates, Contacts and assignees) and its Tags section, through
src/work_item_settings.py, the plain module NiceGUI's settings cards save
through too. Each card has one GET, and each change is one call to that
module, which reads the file fresh, changes the one entry it is about and
writes it back, so two tabs (or a tab and NiceGUI) saving different entries
both keep theirs.

- GET /api/settings/work-items/form-defaults answers the user's trackers by
  name, each with its type, whether an Initial board column applies (not on
  Jira) and a Branch name template (a tracker type with branches), whether
  its status is its board column (`status_is_column`: the capability
  distinct_board_column off, Jira and the Demo Helpdesk, as the add form
  decides it, so the card says "Status" for State), and its Work item type
  choices: All types ("*") and the tracker's types root → leaf (its
  connected customers' projects', else its tracker type's own levels), each
  with the add form's State and Initial board column choices for it
  (work_item_add.options, from the first connected customer and project
  that has it; All types: every type's) and its defaults as stored, a
  column or template the tracker doesn't show left out; plus Source's
  choices and the trackers' state as GET /api/tracker/sync says it (the
  choices come from the connected customers once ready; it never waits).
  PUT …/form-defaults {tracker, type, state?, priority?, column?, source?,
  contact_person?, branch_template?} changes only the fields it is sent, of
  that tracker + type alone, in the file as it is then
  (work_item_settings.update_form_defaults, spec D21 Q21): a field left out
  keeps what the file has, one sent as null or "" is cleared, and with no
  field left the entry goes. A column sent for a tracker without one (Jira),
  or a branch template for one without branches, is cleared, as NiceGUI's
  card leaves them out. It answers the whole entry as saved (as GET shows
  it), so a body of all six fields saves what NiceGUI's card would.
- GET /api/settings/work-items/templates answers the levels as NiceGUI's
  card lists them, each with its template (the user's own, else the shipped
  one) and whether that is the shipped text. PUT …/templates {level, text}
  saves one level's; POST …/templates/reset {level} drops the user's own, so
  the shipped one applies; both answer that level as it is then.
- GET /api/settings/work-items/contacts answers the user's enabled
  customers linked to a tracker (ids, names, tracker), and with customer_id
  that customer's contacts, assignees and default assignee. POST
  …/contacts/people {customer_id, field, names} adds each name its list
  lacks (Add, and Fetch members' Import selected), answering how many and
  the lists; DELETE …/contacts/people?customer_id=&field=&name= takes one
  out (the default assignee removed from the Assignees: no default); PUT
  …/contacts/default-assignee {customer_id, name} sets the default, one of
  the assignees (else 422) or null. GET …/contacts/members?customer_id= is
  Fetch members: the people the customer's own tracker knows
  (TrackerManager.list_members; on Azure DevOps every project of the
  customer's), each marked when it is an assignee already; 409 "Connecting
  to <tracker>…" while the trackers connect (started in the background,
  never waited for), "Not connected to <tracker>" without a live connection,
  or the tracker's message when it could not list them. Names are matched
  case aside (spec D21 Q20): "alice smith" and "Alice Smith" are one person,
  so a list gives each once, an add skips a name there in another case, a
  removal takes out every spelling, the default assignee is one of the
  assignees in any case (answered in the assignee's spelling), and a member
  is marked added when an assignee has their name in any case (members
  listed once each, in the first spelling).
- GET /api/settings/tags answers the user's tags in their order. POST
  {name, icon?, color?} adds one after them (201), PUT {original, name,
  icon?, color?} changes one in its place (a rename included), DELETE
  ?name= drops one, POST /api/settings/tags/reset puts back the shipped
  tags: each answers the tags as they are after it. A name another tag has,
  case aside, is 409 "A tag named 'x' already exists."; one holding ";" is
  422 "A tag can't contain ;" (Azure DevOps separates its tags with it).

Tracker, customer, level and tag names travel in the body or the query,
never as a path segment (a name can hold "/"); customers by their key. A
change answers 409 "Your <file> could not be read, so nothing was saved: fix
or remove it, then save again" when the user's file is not settings
WorkTimer can read, as writing over it would drop what it holds.

Every route acts as the signed-in user (401 without one), on their own
settings files (ConfigLoader.USER_FILES) and their own trackers and
customers (row-level security): a tracker that is not one of theirs is a
404, and so is a customer that is not one of their enabled ones; one without
a tracker is 409 "<customer> has no tracker". A 404 is returned as a
JSONResponse (NiceGUI turns a raised one into its HTML page). The changes
are state-changing requests, so the cross-site guard (src/http_safety.py)
refuses another site's.
"""

import asyncio
from typing import Annotated

from fastapi import APIRouter, Query, status
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from .. import work_item_settings as settings
from ..tracker_defaults import ALL_TYPES
from .deps import ApiUser, CurrentUser
from .models import (
    MAX_CUSTOMER_KEY,
    MAX_FIELD_CHARS,
    AddPeople,
    AddTag,
    ApiError,
    ContactsCustomer,
    ContactsSettings,
    CustomerPeople,
    DescriptionTemplate,
    DescriptionTemplates,
    EditTag,
    FormDefaults,
    FormDefaultsSettings,
    FormDefaultsTracker,
    FormDefaultsType,
    PeopleAdded,
    PeopleField,
    ResetDescriptionTemplate,
    SaveDefaultAssignee,
    SaveDescriptionTemplate,
    SaveFormDefaults,
    Tag,
    TrackerMember,
    TrackerMembers,
)
from .routes_board import _tracker_kinds
from .routes_tracker import _sync_state
from .routes_work_item_images import NO_TRACKER, _connected

NO_SUCH_TRACKER = "No such tracker"
NO_SUCH_CUSTOMER = "No such customer"
UNREADABLE = ("Your {file} could not be read, so nothing was saved: fix or remove it, then "
              "save again")
NO_SHIPPED_TAGS = "The shipped tags could not be found"
NOT_LISTED = "Could not list the members of {tracker}"
ALL_TYPES_LABEL = "All types"

router = APIRouter(tags=["work item settings"])

_UNREADABLE = ("the user's file is not settings WorkTimer can read (\"Your <file> could not "
               "be read, so nothing was saved: …\")")
_NO_CUSTOMER = {404: {"model": ApiError,
                      "description": "No such enabled customer of the user's "
                                     f"(\"{NO_SUCH_CUSTOMER}\")"}}
_NO_TRACKER = ("the customer has no tracker (\"<customer> has no tracker\")")


# ── Form defaults ───────────────────────────────────────────────────────────


@router.get("/settings/work-items/form-defaults", response_model=FormDefaultsSettings)
async def form_defaults(user: CurrentUser) -> JSONResponse:
    """The Form defaults card: the user's trackers with their types, what
    each type's fields offer and its defaults as stored, and Source's
    choices. Never waits for a connection: until ready, the types are each
    tracker type's own and offer no states or columns."""
    state, engine = await _sync_state(user)
    trackers = _tracker_kinds(await user.call("get_tracker_types"))
    customers = await user.call("get_customer_tracker_names")
    found = await asyncio.to_thread(settings.form_default_trackers, engine,
                                    user.config_loader, trackers, customers)
    stored = settings.read_form_defaults(user.config_loader)
    return _answer(FormDefaultsSettings(
        state=state, trackers=[_tracker(t, stored.get(t.name) or {}) for t in found],
        sources=settings.sources(user.config_loader)))


@router.put(
    "/settings/work-items/form-defaults",
    response_model=FormDefaults,
    responses={
        404: {"model": ApiError,
              "description": f"No such tracker of the user's (\"{NO_SUCH_TRACKER}\")"},
        409: {"model": ApiError, "description": f"Nothing was saved: {_UNREADABLE}"},
        422: {"description": "A request that fails validation (an empty tracker or type, a "
                             "priority outside 1–4, a key it doesn't take): FastAPI's list"},
    },
)
async def save_form_defaults(user: CurrentUser, body: SaveFormDefaults) -> JSONResponse:
    """Change only the fields sent, of that tracker + type alone, and answer
    the whole entry as saved: a field left out keeps what the file has, one
    sent as null or "" is cleared, and with no field left the entry goes. A
    column sent for Jira, or a branch template for a tracker without
    branches, is cleared."""
    trackers = _tracker_kinds(await user.call("get_tracker_types"))
    if body.tracker not in trackers:
        return _error(status.HTTP_404_NOT_FOUND, NO_SUCH_TRACKER)
    board_column, branches = settings.tracker_shows(trackers[body.tracker])
    changes = {_STORED_AS[field]: getattr(body, field)
               for field in body.model_fields_set if field in _STORED_AS}
    if not board_column and "board_column" in changes:
        changes["board_column"] = None
    if not branches and "branch_template" in changes:
        changes["branch_template"] = None
    try:
        saved = await asyncio.to_thread(settings.update_form_defaults, user.config_loader,
                                        body.tracker, body.type, changes)
    except settings.Unreadable as e:
        return _unreadable(e)
    return _answer(_shown(_form_defaults(saved), board_column, branches))


# ── Description templates ───────────────────────────────────────────────────


@router.get("/settings/work-items/templates", response_model=DescriptionTemplates)
async def description_templates(user: CurrentUser) -> JSONResponse:
    """The Description templates card: every level it offers, with its
    template and whether that is the shipped one."""
    _, engine = await _sync_state(user)
    levels = await asyncio.to_thread(settings.template_levels, user.config_loader, engine)
    texts = settings.read_templates(user.config_loader)
    shipped = settings.shipped_templates(user.config_loader)
    return _answer(DescriptionTemplates(levels=[_template(level, texts, shipped)
                                                for level in levels]))


@router.put(
    "/settings/work-items/templates",
    response_model=DescriptionTemplate,
    responses={409: {"model": ApiError, "description": f"Nothing was saved: {_UNREADABLE}"}},
)
async def save_description_template(user: CurrentUser,
                                    body: SaveDescriptionTemplate) -> JSONResponse:
    """Make the text the user's template for the level, every other level
    as it is stored, and answer the level."""
    try:
        await asyncio.to_thread(settings.save_template, user.config_loader, body.level,
                                body.text)
    except settings.Unreadable as e:
        return _unreadable(e)
    return _answer(_level(user, body.level))


@router.post(
    "/settings/work-items/templates/reset",
    response_model=DescriptionTemplate,
    responses={409: {"model": ApiError, "description": f"Nothing was reset: {_UNREADABLE}"}},
)
async def reset_description_template(user: CurrentUser,
                                     body: ResetDescriptionTemplate) -> JSONResponse:
    """Drop the user's own template for the level, so the shipped one
    applies, and answer the level."""
    try:
        await asyncio.to_thread(settings.reset_template, user.config_loader, body.level)
    except settings.Unreadable as e:
        return _unreadable(e)
    return _answer(_level(user, body.level))


# ── Contacts and assignees ──────────────────────────────────────────────────

CustomerId = Annotated[int, Query(gt=0, le=MAX_CUSTOMER_KEY, description="The customer's key")]


@router.get(
    "/settings/work-items/contacts",
    response_model=ContactsSettings,
    responses={**_NO_CUSTOMER,
               409: {"model": ApiError, "description": f"With customer_id: {_NO_TRACKER}"}},
)
async def contacts(
    user: CurrentUser,
    customer_id: Annotated[int | None, Query(
        gt=0, le=MAX_CUSTOMER_KEY,
        description="The customer whose lists to answer too; none: the customers only")
    ] = None,
) -> JSONResponse:
    """The Contacts and assignees card: the customers linked to a tracker
    and, with a customer_id, that customer's lists and default assignee."""
    customers = await _tracker_customers(user)
    people = None
    if customer_id is not None:
        found = await _customer(user, customer_id)
        if isinstance(found, JSONResponse):
            return found
        people = _people(user, found)
    return _answer(ContactsSettings(customers=customers, people=people))


@router.post(
    "/settings/work-items/contacts/people",
    response_model=PeopleAdded,
    responses={**_NO_CUSTOMER,
               409: {"model": ApiError,
                     "description": f"Nothing was added: {_NO_TRACKER}, or {_UNREADABLE}"}},
)
async def add_people(user: CurrentUser, body: AddPeople) -> JSONResponse:
    """Add each of the names the customer's list lacks, after the ones it
    has, and answer how many were added and the lists."""
    found = await _customer(user, body.customer_id)
    if isinstance(found, JSONResponse):
        return found
    try:
        added = await asyncio.to_thread(settings.add_people, user.config_loader,
                                        found.customer, body.field, body.names)
    except settings.Unreadable as e:
        return _unreadable(e)
    return _answer(PeopleAdded(added=added, people=_people(user, found)))


@router.delete(
    "/settings/work-items/contacts/people",
    response_model=CustomerPeople,
    responses={**_NO_CUSTOMER,
               409: {"model": ApiError,
                     "description": f"Nothing was removed: {_NO_TRACKER}, or {_UNREADABLE}"}},
)
async def remove_person(
    user: CurrentUser,
    customer_id: CustomerId,
    field: Annotated[PeopleField, Query(description="Which list")],
    name: Annotated[str, Query(min_length=1, max_length=MAX_FIELD_CHARS,
                               description="The person, in any letter case: every spelling "
                                           "of them goes")],
) -> JSONResponse:
    """Take the person out of the customer's list, every spelling of them
    (case aside), and answer the lists: removing the default assignee from
    the Assignees leaves no default. One the list lacks changes nothing."""
    found = await _customer(user, customer_id)
    if isinstance(found, JSONResponse):
        return found
    try:
        await asyncio.to_thread(settings.remove_person, user.config_loader, found.customer,
                                field, name)
    except settings.Unreadable as e:
        return _unreadable(e)
    except ValueError as e:  # a name of nothing but spaces
        return _error(422, str(e))
    return _answer(_people(user, found))


@router.put(
    "/settings/work-items/contacts/default-assignee",
    response_model=CustomerPeople,
    responses={**_NO_CUSTOMER,
               409: {"model": ApiError,
                     "description": f"Nothing was saved: {_NO_TRACKER}, or {_UNREADABLE}"},
               422: {"description": "A name that is not one of the customer's assignees "
                                    "(\"<name> is not one of <customer>'s assignees\"), or "
                                    "FastAPI's list for a request that fails validation"}},
)
async def save_default_assignee(user: CurrentUser, body: SaveDefaultAssignee) -> JSONResponse:
    """Make the name, one of the customer's assignees, its default assignee
    (null or "": none), and answer the lists."""
    found = await _customer(user, body.customer_id)
    if isinstance(found, JSONResponse):
        return found
    try:
        await asyncio.to_thread(settings.set_default_assignee, user.config_loader,
                                found.customer, body.name)
    except settings.Unreadable as e:
        return _unreadable(e)
    except ValueError as e:  # not one of its assignees (removed meanwhile, say)
        return _error(422, str(e))
    return _answer(_people(user, found))


@router.get(
    "/settings/work-items/contacts/members",
    response_model=TrackerMembers,
    responses={**_NO_CUSTOMER,
               409: {"model": ApiError,
                     "description": "The trackers are connecting (\"Connecting to "
                                    "<tracker>…\"), the customer's tracker is not connected "
                                    f"(\"Not connected to <tracker>\"), {_NO_TRACKER}, or the "
                                    "tracker could not list them, in its words"}},
)
async def tracker_members(user: CurrentUser, customer_id: CustomerId) -> JSONResponse:
    """Fetch members: the people the customer's own tracker knows, each
    marked when it is one of the customer's assignees already."""
    found = await _customer(user, customer_id)
    if isinstance(found, JSONResponse):
        return found
    engine = await _connected(user, found.customer)
    if isinstance(engine, JSONResponse):
        return engine
    try:
        listed, names = await asyncio.to_thread(engine.manager.list_members, found.customer)
    except Exception as e:  # a tracker's own error, said as it is
        listed, names = False, f"{NOT_LISTED.format(tracker=found.tracker)}: {e}"
    if not listed:
        return _error(status.HTTP_409_CONFLICT,
                      str(names or NOT_LISTED.format(tracker=found.tracker)))
    assignees = settings.customer_contacts(user.config_loader, found.customer).assignees
    once: dict = {}  # each person once, case aside, in the first spelling
    for name in names or ():
        once.setdefault(str(name).casefold(), str(name))
    members = [TrackerMember(name=name, added=settings.has_person(assignees, name))
               for name in once.values()]
    return _answer(TrackerMembers(customer_id=found.customer_id, customer=found.customer,
                                  tracker=found.tracker, members=members))


# ── Tags ────────────────────────────────────────────────────────────────────

_TAG_REFUSED = {
    409: {"model": ApiError,
          "description": "Nothing was saved: another tag has the name, case aside (\"A tag "
                         f"named 'x' already exists.\"), or {_UNREADABLE}"},
    422: {"description": f"A name holding \";\" (\"{settings.HOLDS_SEPARATOR}\"), or "
                         "FastAPI's list for a request that fails validation"},
}


@router.get("/settings/tags", response_model=list[Tag])
async def tags(user: CurrentUser) -> JSONResponse:
    """The user's tags, in their order."""
    return _answer(_tags(user))


@router.post("/settings/tags", response_model=list[Tag], status_code=status.HTTP_201_CREATED,
             responses=_TAG_REFUSED)
async def add_tag(user: CurrentUser, body: AddTag) -> JSONResponse:
    """Add the tag after the others, and answer the tags."""
    refused = await _tag_change(settings.add_tag, user.config_loader, body.name, body.icon,
                                body.color)
    return refused or _answer(_tags(user), status.HTTP_201_CREATED)


@router.put("/settings/tags", response_model=list[Tag], responses=_TAG_REFUSED)
async def edit_tag(user: CurrentUser, body: EditTag) -> JSONResponse:
    """Change the tag named `original` in its place (its name, icon and
    colour; an icon or colour left out keeps the tag's own), and answer the
    tags. One gone meanwhile is added anew."""
    refused = await _tag_change(settings.edit_tag, user.config_loader, body.original,
                                body.name, body.icon, body.color)
    return refused or _answer(_tags(user))


@router.delete(
    "/settings/tags",
    response_model=list[Tag],
    responses={409: {"model": ApiError, "description": f"Nothing was deleted: {_UNREADABLE}"}},
)
async def delete_tag(
    user: CurrentUser,
    name: Annotated[str, Query(min_length=1, max_length=MAX_FIELD_CHARS,
                               description="The tag's name")],
) -> JSONResponse:
    """Drop the tag of that name, and answer the tags (one gone already
    changes nothing)."""
    try:
        await asyncio.to_thread(settings.delete_tag, user.config_loader, name.strip())
    except settings.Unreadable as e:
        return _unreadable(e)
    return _answer(_tags(user))


@router.post(
    "/settings/tags/reset",
    response_model=list[Tag],
    responses={409: {"model": ApiError,
                     "description": f"The shipped tags are missing (\"{NO_SHIPPED_TAGS}\")"}},
)
async def reset_tags(user: CurrentUser) -> JSONResponse:
    """Replace the user's tags with the shipped ones, and answer them."""
    try:
        await asyncio.to_thread(settings.reset_tags, user.config_loader)
    except FileNotFoundError:
        return _error(status.HTTP_409_CONFLICT, NO_SHIPPED_TAGS)
    return _answer(_tags(user))


# ── internals ───────────────────────────────────────────────────────────────


def _tracker(found: settings.DefaultsTracker, stored: dict) -> FormDefaultsTracker:
    def defaults(level: str) -> FormDefaults:
        return _shown(_form_defaults(stored.get(level) or {}), found.board_column,
                      found.branches)

    return FormDefaultsTracker(
        tracker=found.name, kind=found.kind, board_column=found.board_column,
        branches=found.branches, status_is_column=found.status_is_column,
        types=[FormDefaultsType(type=level.level,
                                label=ALL_TYPES_LABEL if level.level == ALL_TYPES else level.level,
                                states=list(level.states), columns=list(level.columns),
                                defaults=defaults(level.level))
               for level in found.levels])


_STORED_AS = {"state": "state", "priority": "priority", "column": "board_column",
              "source": "source", "contact_person": "contact_person",
              "branch_template": "branch_template"}
"""SaveFormDefaults' fields by the names tracker_defaults.yml keeps them
under."""


def _shown(defaults: FormDefaults, board_column: bool, branches: bool) -> FormDefaults:
    """The defaults as the card shows them: a column on a tracker without one
    (Jira) and a branch template on one without branches left out, though
    stored."""
    hidden = {} if board_column else {"column": None}
    if not branches:
        hidden["branch_template"] = None
    return defaults.model_copy(update=hidden)


def _form_defaults(entry: dict) -> FormDefaults:
    """One stored entry as the card shows it: text as text, a priority 1–4."""
    return FormDefaults(
        state=_stored_text(entry.get("state")), priority=_priority(entry.get("priority")),
        column=_stored_text(entry.get("board_column")), source=_stored_text(entry.get("source")),
        contact_person=_stored_text(entry.get("contact_person")),
        branch_template=_stored_text(entry.get("branch_template")))


def _stored_text(value) -> str | None:
    if isinstance(value, bool) or not isinstance(value, (str, int, float)):
        return None
    return str(value).strip() or None


def _priority(value) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, str) and value.strip().isdigit():
        value = int(value.strip())
    return value if isinstance(value, int) and 1 <= value <= 4 else None


def _template(level: str, texts: dict, shipped: dict) -> DescriptionTemplate:
    """The level's template among `texts` (read_templates), and whether it
    is the one `shipped` (shipped_templates) holds."""
    text = texts.get(level, "")
    return DescriptionTemplate(level=level, text=text, shipped=text == shipped.get(level, ""))


def _level(user: ApiUser, level: str) -> DescriptionTemplate:
    """One level's template as it is now."""
    return _template(level, settings.read_templates(user.config_loader),
                     settings.shipped_templates(user.config_loader))


async def _tracker_customers(user: ApiUser) -> list[ContactsCustomer]:
    """The user's enabled customers linked to a tracker, in the Time
    Tracker's order."""
    trackers = await user.call("get_customer_tracker_names")
    return [ContactsCustomer(customer_id=c.customer_id, customer=c.customer_name,
                             tracker=trackers[c.customer_name])
            for c in await user.call("get_customer_list")
            if c.enabled and trackers.get(c.customer_name)]


async def _customer(user: ApiUser, customer_id: int) -> ContactsCustomer | JSONResponse:
    """The user's enabled customer of that key, with its tracker; else 404,
    or 409 for one without a tracker."""
    customer = next((c for c in await user.call("get_customer_list")
                     if c.enabled and c.customer_id == customer_id), None)
    if customer is None:
        return _error(status.HTTP_404_NOT_FOUND, NO_SUCH_CUSTOMER)
    tracker = (await user.call("get_customer_tracker_names")).get(customer.customer_name)
    if not tracker:
        return _error(status.HTTP_409_CONFLICT,
                      NO_TRACKER.format(customer=customer.customer_name))
    return ContactsCustomer(customer_id=customer_id, customer=customer.customer_name,
                            tracker=tracker)


def _people(user: ApiUser, found: ContactsCustomer) -> CustomerPeople:
    listed = settings.customer_contacts(user.config_loader, found.customer)
    return CustomerPeople(
        customer_id=found.customer_id, customer=found.customer, tracker=found.tracker,
        contacts=list(listed.contacts), assignees=list(listed.assignees),
        default_assignee=listed.default_assignee)


def _tags(user: ApiUser) -> list[Tag]:
    return [Tag(name=t.name, icon=t.icon, color=t.color)
            for t in settings.read_tags(user.config_loader)]


async def _tag_change(change, *args) -> JSONResponse | None:
    """Run a tag's add or edit; its refusal as the answer, else None."""
    try:
        await asyncio.to_thread(change, *args)
    except settings.HoldsSeparator as e:
        return _error(422, str(e))
    except settings.NameTaken as e:
        return _error(status.HTTP_409_CONFLICT, str(e))
    except settings.Unreadable as e:
        return _unreadable(e)
    except ValueError as e:
        return _error(422, str(e))
    return None


def _unreadable(e: settings.Unreadable) -> JSONResponse:
    # The file's name only: the message itself names the server's path.
    return _error(status.HTTP_409_CONFLICT, UNREADABLE.format(file=e.filename))


def _answer(model, status_code: int = status.HTTP_200_OK) -> JSONResponse:
    return JSONResponse(jsonable_encoder(model), status_code=status_code)


def _error(status_code: int, detail: str) -> JSONResponse:
    # Returned, not raised: NiceGUI turns a raised 404 into its HTML page.
    return JSONResponse({"detail": detail}, status_code=status_code)
