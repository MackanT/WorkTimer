/**
 * The add form: a new work item on a customer's own tracker (spec
 * next-ui-build-8 D11, tickets 11 and 12; decision 57's Q1, Q4–Q8; the
 * mockup, Main.dc.html 266–345, 585–650 and 790–840). The shell's FormHost
 * opens it: `{kind: "addWorkItem"}`, with any of a customer, its tracker
 * project, a type and a parent preset, from wherever an item is added (D12:
 * the Board's toolbar, a card's ＋ and ⋮ menu, the Hierarchy's "Add under
 * #<id>" and "＋ Task").
 *
 * - **The drawer:** the update drawer's (FormDrawer, 640 px, full screen on a
 *   phone, the fields in one column there, none wider than its column: a
 *   select's long option, a parent's title, is cut off). Its header: "NEW
 *   WORK ITEM · <TYPE>" with the customer's badge in its colour ("<customer>
 *   · <project>" for a customer with several projects), and the title typed,
 *   else "New <type>".
 * - **The choices:** GET /api/work-items/new (D7). Without a customer it
 *   answers the customers the form offers (every enabled customer whose own
 *   tracker is connected, with items cached or not); with one it answers
 *   that customer's choices for a tracker project and a type, asked for anew
 *   whenever the customer, the project or the type changes (the earlier
 *   ones shown meanwhile, Add waiting). Each opening asks anew. Customer
 *   starts on the preset one, else empty and required ("Pick a customer");
 *   a customer whose choices can't be had says why (the API's 409: "Not
 *   connected to <tracker>"), and Add waits. While the trackers connect
 *   (the customers' answer says `connecting`, a customer's is the 409
 *   "Connecting to <tracker>…") the form says so and asks again every 2 s
 *   (Form defaults' CONNECTING_POLL_MS, spec D21 Q24): once they are
 *   connected it shows the customers and the choices without being
 *   reopened, and asks no more.
 * - **The fields:** Customer; Tracker project (only for a customer with
 *   several: the preset one, else the main one); Work item type (root →
 *   leaf; the preset one, else the project's preferred one, and a type kept
 *   across customers where the new one has it); Title (required, 255 at
 *   most); Parent (for a type that takes one: "No parent" and the project's
 *   items on a higher level, the preset one chosen where it is one); Assigned
 *   To (the customer's assignees, or any name typed; empty is Unassigned,
 *   preset with the customer's default assignee: "Your default assignee for
 *   <customer>."); State (the type's states; "Status" where the status is
 *   the board column, `status_is_column`: Jira and the Demo Helpdesk, as the
 *   update drawer names it); Priority (1 Critical … 4 Low, 2 at first);
 *   Initial board column (where the type has board columns of its own:
 *   Azure's, not on the task level; "Not set" at first); Source (Teams,
 *   Email, Call, In person, Other, or any typed) and Contact person (the
 *   customer's contacts, or any typed) on the working level only.
 * - **Tags:** the user's tags (Settings › Tags) as chips, each with its icon
 *   (shell/tagIcons.ts) in its colour, pressed or not (aria-pressed); a
 *   click counts as a change. Sent as a list, in the tags' order (Azure gets
 *   "A; B", Jira its labels). None shown while the user has none.
 * - **"Create a git branch too"** (a tracker with branches whose project has
 *   a repository: the choices' `repository`, Azure's first one): ticked, it
 *   shows Branch name and Base branch, "Made in <repo>, the project's first
 *   repository, once the item exists.". Branch name starts as the tracker's
 *   branch template for the type (the form defaults), else
 *   `{{type}}/{{id}}-{{title}}`, with the type and the title filled in as
 *   base.py's suggest_branch_name fills them (its port here) and `{{id}}`
 *   left for the tracker's new id ("{{id}} becomes the new item's id."); it
 *   follows the title and the type until typed into, and an emptied one
 *   sends that name again. Base branch offers the repository's branches, the
 *   default first and chosen, and goes back to the default when other
 *   choices' repository lacks the one chosen. Both go with the create, which
 *   makes the branch once the item exists and links it.
 * - **The form defaults** (Settings › Work items, D2), for the customer's
 *   tracker and the type, apply whenever the customer or the type changes,
 *   as NiceGUI's `_apply_tracker_defaults`: state, priority, board column
 *   (none where the type has no columns), source and contact person; the
 *   default assignee follows the customer. A state or board column the new
 *   type lacks goes back to its first state and to "Not set"; a parent the
 *   new choices lack, to none.
 * - **The description** (DescriptionField.tsx, ticket 10) starts as the
 *   type's level's template, `{{today}}` the user's date, and follows it
 *   until typed into (or emptied): another type gets its own template. The
 *   template's `{{source}}` and `{{contact}}` / `{{contact_person}}` lines
 *   follow those fields, typed into or not (workItemTemplate.ts, a port of
 *   NiceGUI's sync_template_text; for a template without them, its old
 *   **Source:** / **Contact:** lines). Insert image and a pasted image
 *   upload at once to a tracker that takes them, staged for a tracker that
 *   keeps them on an existing item only (Jira: placed after the create);
 *   "Pick a customer first" before a customer is chosen; no Insert image
 *   for a tracker without attachments. Add waits while an image uploads.
 * - **Add** is enabled once a customer, a type and a title are given (and
 *   their choices are in). It POSTs /api/work-items with what the form
 *   shows: no description, state, board column, parent or assignee as null
 *   (the API refuses ""). While it runs the drawer can't be closed. Done, the
 *   drawer closes, "Added #<id>: <title>" shows, then "Branch <name> made
 *   in <repo>" where the answer names a branch made (`branch`: the name as
 *   the tracker made it, the new id filled in, and its repository; also one
 *   made but not linked, whose warning follows), and a warning for each step
 *   that failed once the item existed ("#<id> was created, but its board
 *   column could not be set: …"); the Board and the Hierarchy load again when
 *   the sync the add started ends (the sync status is asked for at once: it
 *   says running, and the Board's sync check, useSyncStatus, reloads them
 *   once it no longer does). A refusal (409, the tracker's words) or a bad
 *   value (422) keeps the drawer open with the message.
 * - **Unsaved changes** (anything changed in the form): Esc, a click beside
 *   it and ✕ don't close it, but ask, as FormDrawer asks for every form; so
 *   does Cancel: "Discard unsaved changes?" ("The new work item hasn’t been
 *   added yet.", Keep editing / Discard).
 */
import {
  Button,
  Checkbox,
  Combobox,
  createFocusOutlineStyle,
  Field,
  Input,
  makeStyles,
  mergeClasses,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  Option,
  Select,
  Skeleton,
  SkeletonItem,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, ApiError, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { isSignedOut, SignedOutError } from "../api/session";
import { SYNC_STATUS_KEY } from "../board/boardKeys";
import { PRIORITIES } from "../board/labels";
import { CONNECTING_POLL_MS } from "../settings/FormDefaultsCard";
import { Icon } from "../shell/icons";
import { usePhoneLayout } from "../shell/nav";
import { notify } from "../shell/notify";
import { tagIcon } from "../shell/tagIcons";
import { slate } from "../theme";
import { DescriptionField, type ImageTarget } from "./DescriptionField";
import {
  DISCARD,
  FormDrawer,
  KEEP_EDITING,
  type Confirmation,
  type DiscardWords,
} from "./FormDrawer";
import { fillTemplate, syncTemplateField, type TemplateField } from "./workItemTemplate";

type NewWorkItemChoices = components["schemas"]["NewWorkItemChoices"];
type NewWorkItemCustomer = components["schemas"]["NewWorkItemCustomer"];
type NewWorkItemTag = components["schemas"]["NewWorkItemTag"];
type GitRepository = components["schemas"]["GitRepository"];
type AddWorkItem = components["schemas"]["AddWorkItem"];
type WorkItemAdded = components["schemas"]["WorkItemAdded"];

export const NEW_WORK_ITEM = "New work item";
export const DISCARD_UNSAVED = "Discard unsaved changes?";
export const DISCARD_UNSAVED_TEXT = "The new work item hasn’t been added yet.";
export const CUSTOMER_PLACEHOLDER = "Pick a customer";
export const TITLE_PLACEHOLDER = "What needs doing";
export const NO_PARENT = "No parent";
export const UNASSIGNED = "Unassigned";
export const NO_COLUMN = "Not set";
export const LOADING_TEXT = "Loading the add form";
export const LOADING_CHOICES = "Loading the choices…";
export const LOAD_ERROR = "Could not load the add form";
export const CONNECTING = "Connecting to your trackers…";
export const NOT_CONNECTED = "Could not connect to your trackers.";
export const NO_CUSTOMERS = "No customer has a connected tracker.";
export const ADD = "Add";
export const TAGS = "Tags";
export const CREATE_BRANCH = "Create a git branch too";
export const BRANCH_NAME = "Branch name";
export const BASE_BRANCH = "Base branch";
export const BRANCH_ID_HINT = "{{id}} becomes the new item's id.";

/** Branch name's template where the form defaults give none: base.py's own shape. */
const BRANCH_TEMPLATE = "{{type}}/{{id}}-{{title}}";

/** What Branch name keeps for the tracker to fill in: the new item's id. */
const ID_PLACEHOLDER = "{{id}}";

/** The longest title an add takes (models.MAX_TITLE_CHARS). */
const MAX_TITLE_CHARS = 255;
/** The longest assignee, source or contact (models.MAX_FIELD_CHARS). */
const MAX_FIELD_CHARS = 255;

/** Source's choices, any other typed (config_ui.yml's add form). */
const SOURCES: readonly string[] = ["Teams", "Email", "Call", "In person", "Other"];

/** Priority before a default sets it (config_ui.yml's add form: 2, High). */
const START_PRIORITY = "2";

/** What closing with changes asks, in the footer. */
const DISCARD_WORDS: DiscardWords = { title: DISCARD_UNSAVED, text: DISCARD_UNSAVED_TEXT };

/** GET /api/work-items/new's answers: the customers, and a customer's choices under it. */
const NEW_KEY = ["work-item-new"] as const;

/** What an opening shows is asked for anew, and kept only while it is open. */
const ONCE = { gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;

/** The start of the 409 a customer's choices get while the trackers connect. */
const CONNECTING_TO = "Connecting to ";

/** Whether a customer's choices were refused because the trackers are still connecting. */
function refusedWhileConnecting(error: unknown): boolean {
  return (
    error instanceof ApiError && error.status === 409 && error.message.startsWith(CONNECTING_TO)
  );
}

/** A choices query's `refetchInterval`: every 2 s while the trackers connect, else none. */
function whileConnecting(connecting: boolean): number | false {
  return connecting && !isSignedOut() ? CONNECTING_POLL_MS : false;
}

function defaultAssigneeText(customer: string): string {
  return `Your default assignee for ${customer}.`;
}

function addedText(added: WorkItemAdded): string {
  return added.id === null ? `Added: ${added.title}` : `Added #${added.id}: ${added.title}`;
}

/** A step that failed once the item existed ("its board column could not be set: …"). */
function warningText(added: WorkItemAdded, warning: string): string {
  return `${added.id === null ? "It" : `#${added.id}`} was created, but ${warning}`;
}

function madeInText(repository: string): string {
  return `Made in ${repository}, the project's first repository, once the item exists.`;
}

function branchMadeText(name: string, repository: string): string {
  return `Branch ${name} made in ${repository}`;
}

/** Letters NFKD can't split into a plain letter and its accent (base.py's _PLAIN_LETTERS). */
const PLAIN_LETTERS: Readonly<Record<string, string>> = {
  ø: "o",
  æ: "ae",
  ß: "ss",
  đ: "d",
  ł: "l",
};

/** Lower case with the accents dropped (base.py's _plain): å ä ö → a a o, é → e. */
function plain(text: string): string {
  return text
    .toLowerCase()
    .replace(/[øæßđł]/g, (letter) => PLAIN_LETTERS[letter])
    .normalize("NFKD")
    .replace(/\p{Mn}/gu, "");
}

/**
 * The branch name `template` gives an item of `type` titled `title` with the
 * id `id`, as base.py's suggest_branch_name makes it: {{type}} the type's
 * last word ("User Story" → story), {{id}} the id, {{title}} the title as a
 * slug of at most 40; dashes run together made one, dashes, slashes and
 * spaces at the ends dropped; nothing left, <type>/<id>-<slug>.
 */
function fillBranchName(template: string, type: string, id: string, title: string): string {
  const words = plain(type).trim().split(/\s+/).filter(Boolean);
  const typePart = (words.at(-1) ?? "").replace(/[^a-z0-9]+/g, "") || "item";
  const slug = plain(title)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  const filled = template
    .trim()
    .replace(/\{\{\s*type\s*\}\}/g, typePart)
    .replace(/\{\{\s*id\s*\}\}/g, id)
    .replace(/\{\{\s*title\s*\}\}/g, slug)
    .replace(/-{2,}/g, "-")
    .replace(/^[-/ ]+|[-/ ]+$/g, "");
  if (filled !== "") return filled;
  return slug ? `${typePart}/${id}-${slug}` : `${typePart}/${id}`;
}

/** Where "Create a git branch too" makes the branch: none without branches or a repository. */
function repositoryOf(choices: NewWorkItemChoices): GitRepository | null {
  return choices.capabilities.branches ? choices.repository : null;
}

/** Branch name until it is typed into: the template with the type and the title filled in. */
function suggestedBranch(choices: NewWorkItemChoices, type: string, title: string): string {
  const template = choices.defaults.branch_template ?? BRANCH_TEMPLATE;
  return fillBranchName(template, type, ID_PLACEHOLDER, title.trim());
}

/** The tag's colour as stored (#rrggbb), else the plain one. */
function tagColour(tag: NewWorkItemTag): string {
  return /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(tag.color) ? tag.color : slate[400];
}

/** Where the new item goes, as the footer says it. */
function whereText(choices: NewWorkItemChoices): string {
  const project = choices.project ? `, project ${choices.project}` : "";
  return `Added to ${choices.tracker ?? "its tracker"}${project}.`;
}

/** Why no customer can be chosen: the trackers' state, or none connected. */
function noticeOf(state: string, customers: number): string | null {
  if (state === "connecting") return CONNECTING;
  if (state === "not_connected") return NOT_CONNECTED;
  return customers === 0 ? NO_CUSTOMERS : null;
}

/** The form's values as its fields hold them: "" for none. */
interface Values {
  title: string;
  parent: number | null;
  assignee: string;
  state: string;
  priority: string;
  column: string;
  source: string;
  contact: string;
  description: string;
  /** The tags pressed, by name. */
  tags: string[];
  /** "Create a git branch too" ticked. */
  branch: boolean;
  /** Branch name as typed; null while it follows the suggested one. */
  branchName: string | null;
  /** Base branch: one of the repository's branches. */
  branchSource: string;
}

function startValues(parent: number | undefined): Values {
  return {
    title: "",
    parent: parent ?? null,
    assignee: "",
    state: "",
    priority: START_PRIORITY,
    column: "",
    source: "",
    contact: "",
    description: "",
    tags: [],
    branch: false,
    branchName: null,
    branchSource: "",
  };
}

/**
 * The customer, tracker project and type asked for: null for none chosen yet,
 * the customer's main project and the project's preferred type.
 */
interface Place {
  customerId: number | null;
  project: string | null;
  type: string | null;
}

/** The choices the values follow: their customer, project and type. */
interface Applied {
  customerId: number;
  project: string | null;
  type: string;
}

function appliedOf(choices: NewWorkItemChoices): Applied {
  return { customerId: choices.customer_id, project: choices.project, type: choices.type };
}

function isApplied(applied: Applied | null, choices: NewWorkItemChoices): boolean {
  return (
    applied !== null &&
    applied.customerId === choices.customer_id &&
    applied.project === choices.project &&
    applied.type === choices.type
  );
}

/** What the template's placeholders fill from. */
function templateValues(values: Values) {
  return { source: values.source, contact_person: values.contact };
}

/**
 * `values` following new choices, `applied` being the ones they followed: a
 * state, column or parent the choices lack dropped, and a base branch their
 * repository lacks back to its default; the default assignee when the
 * customer changed; the form defaults, and the description template while
 * it is not typed into (`edited`), when the customer or the type changed.
 */
function applyChoices(
  values: Values,
  choices: NewWorkItemChoices,
  applied: Applied | null,
  edited: boolean,
): Values {
  const customerChanged = applied?.customerId !== choices.customer_id;
  const typeChanged = customerChanged || applied?.type !== choices.type;
  const defaults = choices.defaults;
  const next: Values = { ...values };
  if (customerChanged) next.assignee = choices.default_assignee ?? "";
  if (!choices.states.includes(next.state)) next.state = choices.states[0] ?? "";
  if (!choices.columns.includes(next.column)) next.column = "";
  const parents = choices.takes_parent ? choices.parents : [];
  if (!parents.some((parent) => parent.id === next.parent)) next.parent = null;
  const repository = repositoryOf(choices);
  if (repository !== null && !repository.branches.includes(next.branchSource)) {
    next.branchSource = repository.default_branch || (repository.branches[0] ?? "");
  }
  if (!typeChanged) return next;

  next.state = defaults.state ?? next.state;
  if (defaults.priority !== null) next.priority = String(defaults.priority);
  next.column = defaults.column ?? next.column;
  next.source = defaults.source ?? next.source;
  next.contact = defaults.contact_person ?? next.contact;
  if (!edited || values.description.trim() === "") {
    next.description = fillTemplate(choices.template, templateValues(next), choices.today);
    return next;
  }
  // Typed into: kept, its placeholder lines following the defaults.
  for (const [field, changed] of [
    ["source", next.source !== values.source],
    ["contact_person", next.contact !== values.contact],
  ] as const) {
    if (!changed) continue;
    next.description = syncTemplateField(
      next.description,
      choices.template,
      field,
      templateValues(next),
      choices.today,
    );
  }
  return next;
}

/** Branch name as it goes with the create: as typed, else (empty too) the suggested one. */
function branchNameOf(choices: NewWorkItemChoices, values: Values): string {
  const typed = values.branchName?.trim() ?? "";
  return typed !== "" ? typed : suggestedBranch(choices, choices.type, values.title);
}

/**
 * The POST's body: what the form shows, null for none (the API refuses "");
 * the tags pressed in their order, and the branch's name and base only when
 * one is asked for.
 */
function bodyOf(customerId: number, choices: NewWorkItemChoices, values: Values): AddWorkItem {
  const orNull = (text: string) => (text.trim() === "" ? null : text);
  const branch = repositoryOf(choices) !== null && values.branch;
  return {
    customer_id: customerId,
    project: choices.project,
    type: choices.type,
    title: values.title.trim(),
    description: orNull(values.description),
    state: orNull(values.state),
    priority: Number(values.priority),
    assignee: orNull(values.assignee.trim()),
    parent: choices.takes_parent ? values.parent : null,
    column: choices.columns.length > 0 ? orNull(values.column) : null,
    tags: choices.tags.map((tag) => tag.name).filter((name) => values.tags.includes(name)),
    branch,
    ...(branch && {
      branch_name: branchNameOf(choices, values),
      branch_source: orNull(values.branchSource),
    }),
  };
}

const useStyles = makeStyles({
  // The header's line: "NEW WORK ITEM · USER STORY" and the customer's badge.
  eyebrow: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    width: "100%",
    minWidth: 0,
  },
  eyebrowText: {
    flexShrink: 0,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    fontWeight: tokens.fontWeightSemibold,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    color: slate[400],
  },
  spacer: { flexGrow: 1 },
  badge: {
    display: "inline-flex",
    alignItems: "center",
    gap: "6px",
    minWidth: 0,
    maxWidth: "60%",
    height: "24px",
    boxSizing: "border-box",
    padding: "0 10px",
    borderRadius: "12px",
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    whiteSpace: "nowrap",
  },
  badgeText: { overflow: "hidden", textOverflow: "ellipsis" },
  dot: {
    flexShrink: 0,
    width: "8px",
    height: "8px",
    borderRadius: "50%",
  },
  skeleton: {
    display: "flex",
    flexDirection: "column",
    gap: "12px",
  },
  skeletonField: { height: "32px" },
  skeletonText: { height: "200px" },
  fields: {
    display: "grid",
    gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
    gap: "12px",
    // Each field no wider than its column: a select is as wide as its longest
    // option (a parent's title), which took it past a phone's screen.
    "& > *": { minWidth: 0 },
  },
  fieldsPhone: { gridTemplateColumns: "minmax(0, 1fr)" },
  // A select in its field, no wider than it (its longest option cut off).
  select: { minWidth: 0 },
  // Title and Parent take the whole row.
  wide: { gridColumn: "1 / -1" },
  loading: { gridColumn: "1 / -1", justifySelf: "start" },
  // Tags: "Tags" over the chips, which wrap.
  group: {
    display: "flex",
    flexDirection: "column",
    gap: "6px",
  },
  groupLabel: { fontWeight: tokens.fontWeightSemibold },
  chips: {
    display: "flex",
    flexWrap: "wrap",
    gap: "6px",
  },
  chip: {
    display: "inline-flex",
    alignItems: "center",
    gap: "6px",
    height: "28px",
    boxSizing: "border-box",
    padding: "0 10px",
    border: `${tokens.strokeWidthThin} solid ${slate[600]}`,
    borderRadius: "14px",
    backgroundColor: "transparent",
    color: slate[300],
    fontFamily: "inherit",
    fontSize: "13px",
    whiteSpace: "nowrap",
    cursor: "pointer",
    ":hover": {
      backgroundColor: tokens.colorSubtleBackgroundHover,
      color: tokens.colorNeutralForeground1,
    },
    ":disabled": {
      color: tokens.colorNeutralForegroundDisabled,
      cursor: "not-allowed",
      ":hover": { backgroundColor: "transparent", color: tokens.colorNeutralForegroundDisabled },
    },
    ...createFocusOutlineStyle(),
  },
  // Pressed: its colour round it, on a lighter ground (the mockup's).
  chipPressed: {
    backgroundColor: "rgba(148, 163, 184, 0.18)",
    color: tokens.colorNeutralForeground1,
    fontWeight: tokens.fontWeightSemibold,
    ":hover": { backgroundColor: "rgba(148, 163, 184, 0.26)" },
  },
  chipIcon: { display: "inline-flex", flexShrink: 0 },
  // "Create a git branch too": its box, the two fields under the tick.
  branchBox: {
    display: "flex",
    flexDirection: "column",
    gap: "10px",
    padding: "12px",
    border: `${tokens.strokeWidthThin} solid ${slate[700]}`,
    borderRadius: tokens.borderRadiusMedium,
  },
  // Its box in line with the fields under it (Fluent's indicator sits 8 px in).
  branchTickRoot: { alignSelf: "flex-start", marginLeft: "-8px" },
  branchTick: { fontWeight: tokens.fontWeightSemibold },
  branchNote: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: slate[400],
  },
  where: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "160px",
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: slate[400],
  },
});

export interface AddWorkItemFormProps {
  /** The customer's key preset; none: Customer starts empty and required. */
  customerId?: number;
  /** One of its tracker projects (the tab's); none: its main one. */
  project?: string;
  /** The type preset; none: the project's preferred one. */
  type?: string;
  /** The parent preset (an item of the customer's, on a higher level). */
  parent?: number;
  onClose: () => void;
}

export function AddWorkItemForm({
  customerId,
  project,
  type,
  parent,
  onClose,
}: AddWorkItemFormProps) {
  const styles = useStyles();
  const phone = usePhoneLayout();
  const queryClient = useQueryClient();
  const [place, setPlace] = useState<Place>({
    customerId: customerId ?? null,
    project: project ?? null,
    type: type ?? null,
  });
  const [values, setValues] = useState<Values>(() => startValues(parent));
  const [applied, setApplied] = useState<Applied | null>(null);
  // The description was typed into: another type keeps it.
  const [edited, setEdited] = useState(false);
  // Anything changed in the form: closing asks first.
  const [touched, setTouched] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // An image is on its way into the description: Add waits for it.
  const [uploading, setUploading] = useState(false);

  const offered = useQuery({
    queryKey: NEW_KEY,
    queryFn: ({ signal }) => api.get("/api/work-items/new", { signal }),
    ...ONCE,
    // The customers follow once the trackers are connected.
    refetchInterval: (query) => whileConnecting(query.state.data?.state === "connecting"),
  });
  const asked = useQuery({
    queryKey: [...NEW_KEY, place.customerId, place.project, place.type],
    queryFn: ({ signal }) =>
      api.get("/api/work-items/new", {
        query: { customer_id: place.customerId, project: place.project, type: place.type },
        signal,
      }),
    enabled: place.customerId !== null,
    // Another project's or type's choices: the ones before stay shown meanwhile.
    placeholderData: keepPreviousData,
    ...ONCE,
    // The customer's choices, refused while the trackers connect, follow once they are.
    refetchInterval: (query) => whileConnecting(refusedWhileConnecting(query.state.error)),
  });
  const add = useMutation({
    mutationFn: (body: AddWorkItem) => api.post("/api/work-items", { body }),
  });
  const busy = add.isPending;

  // The customer's choices shown (an earlier project's or type's while the
  // asked ones load), and the ones asked for once they are in.
  const answer = asked.data?.choices ?? null;
  const shown = answer !== null && answer.customer_id === place.customerId ? answer : null;
  const fresh = shown !== null && !asked.isPlaceholderData ? shown : null;
  if (fresh !== null && !isApplied(applied, fresh)) {
    setValues(applyChoices(values, fresh, applied, edited));
    setApplied(appliedOf(fresh));
  }

  const customers = offered.data?.customers ?? [];
  const customer = customers.find((one) => one.customer_id === place.customerId);
  const typeShown = fresh?.type ?? place.type ?? shown?.type ?? null;
  const projectShown = fresh?.project ?? place.project ?? shown?.project ?? null;
  const choicesError = place.customerId !== null && asked.isError ? asked.error : null;
  const loadingChoices = place.customerId !== null && shown === null && choicesError === null;
  const canAdd =
    fresh !== null &&
    place.customerId !== null &&
    fresh.type !== "" &&
    values.title.trim() !== "" &&
    !busy &&
    !uploading;

  const touch = () => setTouched(true);
  const edit = <K extends keyof Values>(key: K, value: Values[K]) => {
    touch();
    setValues((before) => ({ ...before, [key]: value }));
  };
  const chooseCustomer = (id: number) => {
    if (id === place.customerId) return;
    touch();
    setError(null);
    // The type stays where the new customer has it; the parent was the other's.
    setPlace({ customerId: id, project: null, type: typeShown });
    setValues((before) => ({ ...before, parent: null }));
  };
  const chooseProject = (next: string) => {
    touch();
    setError(null);
    setPlace((before) => ({ ...before, project: next, type: typeShown }));
    setValues((before) => ({ ...before, parent: null }));
  };
  const chooseType = (next: string) => {
    touch();
    setError(null);
    setPlace((before) => ({ ...before, project: projectShown, type: next }));
  };
  /** Source or Contact person: the template's lines follow. */
  const chooseTemplateField = (field: TemplateField, value: string) => {
    touch();
    setValues((before) => {
      const next =
        field === "source" ? { ...before, source: value } : { ...before, contact: value };
      if (shown === null) return next;
      const description = syncTemplateField(
        next.description,
        shown.template,
        field,
        templateValues(next),
        shown.today,
      );
      return { ...next, description };
    });
  };
  const changeDescription = (value: string) => {
    touch();
    setEdited(true);
    setValues((before) => ({ ...before, description: value }));
  };
  /** A tag's chip clicked: pressed or not. */
  const toggleTag = (name: string) => {
    touch();
    setValues((before) => ({
      ...before,
      tags: before.tags.includes(name)
        ? before.tags.filter((tag) => tag !== name)
        : [...before.tags, name],
    }));
  };
  const leave = () => (touched ? setAsking(true) : onClose());

  const submit = () => {
    if (!canAdd || fresh === null || place.customerId === null) return;
    setError(null);
    const body = bodyOf(place.customerId, fresh, values);
    add.mutate(body, {
      onSuccess: (added) => {
        notify(addedText(added), "success");
        // The branch the tracker made, as the answer names it.
        if (added.branch !== null) {
          notify(branchMadeText(added.branch.name, added.branch.repository), "success");
        }
        for (const warning of added.warnings) notify(warningText(added, warning), "warning");
        // The add started a sync: the status says so, and the Board's check
        // loads the board and the tree again once it has ended.
        void queryClient.invalidateQueries({ queryKey: SYNC_STATUS_KEY });
        onClose();
      },
      onError: (failure) => {
        // A signed-out tab says so in its banner.
        setError(failure instanceof SignedOutError ? null : errorMessage(failure));
      },
    });
  };

  const confirmation: Confirmation | null = asking
    ? {
        title: DISCARD_UNSAVED,
        children: DISCARD_UNSAVED_TEXT,
        cancelLabel: KEEP_EDITING,
        confirmLabel: DISCARD,
        danger: true,
        onCancel: () => setAsking(false),
        onConfirm: onClose,
      }
    : null;

  // Where images go: the customer's tracker, staged for one that keeps them on an item only.
  let images: ImageTarget | null = null;
  if (place.customerId === null) images = { customerId: null };
  else if (shown?.capabilities.attachments) {
    images = {
      customerId: place.customerId,
      project: projectShown,
      stage: shown.capabilities.staging,
    };
  }

  const severalProjects = (shown?.projects.length ?? 0) > 1;
  const notice = offered.data ? noticeOf(offered.data.state, customers.length) : null;
  const locked = busy;
  // "Create a git branch too": where the branch goes, and the name it starts as.
  const repository = shown ? repositoryOf(shown) : null;
  const suggested = shown ? suggestedBranch(shown, typeShown ?? shown.type, values.title) : "";

  const footer = (
    <>
      <span className={styles.where}>{fresh ? whereText(fresh) : ""}</span>
      <Button disabled={busy} onClick={leave}>
        Cancel
      </Button>
      <Button appearance="primary" disabled={!canAdd} onClick={submit}>
        {ADD}
      </Button>
    </>
  );

  let body;
  if (offered.isPending) {
    body = (
      <Skeleton aria-label={LOADING_TEXT} className={styles.skeleton}>
        <SkeletonItem className={styles.skeletonField} />
        <SkeletonItem className={styles.skeletonField} />
        <SkeletonItem className={styles.skeletonText} />
      </Skeleton>
    );
  } else if (offered.isError) {
    body = (
      <MessageBar intent="error">
        <MessageBarBody>
          <MessageBarTitle>{LOAD_ERROR}</MessageBarTitle>
          {errorMessage(offered.error)}
        </MessageBarBody>
      </MessageBar>
    );
  } else {
    const labelOfState = shown?.status_is_column ? "Status" : "State";
    body = (
      <>
        {notice && (
          <MessageBar intent="warning">
            <MessageBarBody>{notice}</MessageBarBody>
          </MessageBar>
        )}
        {choicesError && !(choicesError instanceof SignedOutError) && (
          <MessageBar intent="warning">
            <MessageBarBody>{errorMessage(choicesError)}</MessageBarBody>
          </MessageBar>
        )}
        <div className={mergeClasses(styles.fields, phone && styles.fieldsPhone)}>
          <CustomerField
            customers={customers}
            chosen={place.customerId}
            chosenName={customer?.customer ?? shown?.customer ?? null}
            disabled={locked}
            onChange={chooseCustomer}
          />
          {shown && severalProjects && (
            <Choice
              label="Tracker project"
              value={projectShown ?? ""}
              options={shown.projects.map((name) => [name, name])}
              disabled={locked}
              onChange={chooseProject}
            />
          )}
          {shown && (
            <Choice
              label="Work item type"
              value={typeShown ?? ""}
              options={shown.types.map(({ name }) => [name, name])}
              disabled={locked}
              onChange={chooseType}
            />
          )}
          {loadingChoices && (
            <Spinner size="tiny" label={LOADING_CHOICES} className={styles.loading} />
          )}
          <Field label="Title" required className={styles.wide}>
            <Input
              value={values.title}
              placeholder={TITLE_PLACEHOLDER}
              maxLength={MAX_TITLE_CHARS}
              disabled={locked}
              onChange={(_, data) => edit("title", data.value)}
            />
          </Field>
          {shown?.takes_parent && (
            <Choice
              label="Parent"
              className={styles.wide}
              value={values.parent === null ? "" : String(values.parent)}
              options={[
                ["", NO_PARENT],
                ...shown.parents.map(
                  (one) => [String(one.id), `${one.type} #${one.id}: ${one.title}`] as const,
                ),
              ]}
              disabled={locked}
              onChange={(value) => edit("parent", value === "" ? null : Number(value))}
            />
          )}
          {shown && (
            <>
              <FreeChoice
                label="Assigned To"
                value={values.assignee}
                options={shown.assignees}
                empty={UNASSIGNED}
                hint={
                  shown.default_assignee !== null && values.assignee === shown.default_assignee
                    ? defaultAssigneeText(shown.customer)
                    : undefined
                }
                disabled={locked}
                onChange={(value) => edit("assignee", value)}
              />
              {shown.states.length > 0 && (
                <Choice
                  label={labelOfState}
                  value={values.state}
                  options={shown.states.map((state) => [state, state])}
                  disabled={locked}
                  onChange={(value) => edit("state", value)}
                />
              )}
              <Choice
                label="Priority"
                value={values.priority}
                options={Object.entries(PRIORITIES).map(([n, { name }]) => [n, `${n} · ${name}`])}
                disabled={locked}
                onChange={(value) => edit("priority", value)}
              />
              {shown.columns.length > 0 && (
                <Choice
                  label="Initial board column"
                  value={values.column}
                  options={[
                    ["", NO_COLUMN],
                    ...shown.columns.map((column) => [column, column] as const),
                  ]}
                  disabled={locked}
                  onChange={(value) => edit("column", value)}
                />
              )}
              {shown.shows_source && (
                <>
                  <FreeChoice
                    label="Source"
                    value={values.source}
                    options={SOURCES}
                    disabled={locked}
                    onChange={(value) => chooseTemplateField("source", value)}
                  />
                  <FreeChoice
                    label="Contact person"
                    value={values.contact}
                    options={shown.contacts}
                    disabled={locked}
                    onChange={(value) => chooseTemplateField("contact_person", value)}
                  />
                </>
              )}
            </>
          )}
        </div>
        {shown && shown.tags.length > 0 && (
          <TagChips
            tags={shown.tags}
            pressed={values.tags}
            disabled={locked}
            onToggle={toggleTag}
          />
        )}
        {repository && (
          <div className={styles.branchBox}>
            <Checkbox
              className={styles.branchTickRoot}
              label={{ children: CREATE_BRANCH, className: styles.branchTick }}
              checked={values.branch}
              disabled={locked}
              onChange={(_, data) => edit("branch", data.checked === true)}
            />
            {values.branch && (
              <>
                <div className={mergeClasses(styles.fields, phone && styles.fieldsPhone)}>
                  <Field
                    label={BRANCH_NAME}
                    hint={
                      /\{\{\s*id\s*\}\}/.test(values.branchName ?? suggested)
                        ? BRANCH_ID_HINT
                        : undefined
                    }
                  >
                    <Input
                      value={values.branchName ?? suggested}
                      placeholder={suggested}
                      maxLength={MAX_FIELD_CHARS}
                      disabled={locked}
                      onChange={(_, data) => edit("branchName", data.value)}
                    />
                  </Field>
                  <Choice
                    label={BASE_BRANCH}
                    value={values.branchSource}
                    options={repository.branches.map((name) => [name, name])}
                    disabled={locked}
                    onChange={(value) => edit("branchSource", value)}
                  />
                </div>
                <span className={styles.branchNote}>{madeInText(repository.name)}</span>
              </>
            )}
          </div>
        )}
        <DescriptionField
          value={values.description}
          disabled={locked}
          onChange={changeDescription}
          images={images}
          onUploadingChange={setUploading}
        />
        {error && (
          <MessageBar intent="error">
            <MessageBarBody>{error}</MessageBarBody>
          </MessageBar>
        )}
      </>
    );
  }

  return (
    <FormDrawer
      title={values.title.trim() || (typeShown ? `New ${typeShown}` : NEW_WORK_ITEM)}
      eyebrow={
        <Eyebrow
          type={typeShown}
          customer={customer}
          project={severalProjects ? projectShown : null}
        />
      }
      width={640}
      dirty={touched}
      discard={DISCARD_WORDS}
      busy={busy}
      onClose={onClose}
      footer={footer}
      confirmation={confirmation}
    >
      {body}
    </FormDrawer>
  );
}

/** The header's line: "NEW WORK ITEM · <TYPE>" and the customer's badge. */
function Eyebrow({
  type,
  customer,
  project,
}: {
  type: string | null;
  customer: NewWorkItemCustomer | undefined;
  /** Its project, for a customer with several. */
  project: string | null;
}) {
  const styles = useStyles();
  const color = customer?.color ?? null;
  const label = customer && (project ? `${customer.customer} · ${project}` : customer.customer);
  return (
    <div className={styles.eyebrow}>
      <span className={styles.eyebrowText}>
        {type ? `${NEW_WORK_ITEM} · ${type}` : NEW_WORK_ITEM}
      </span>
      <span className={styles.spacer} />
      {label && (
        <span
          className={styles.badge}
          style={{ border: `${tokens.strokeWidthThin} solid ${color ?? slate[500]}` }}
          data-badge=""
        >
          {color && (
            <span
              className={styles.dot}
              style={{ backgroundColor: color }}
              aria-hidden="true"
              data-dot=""
            />
          )}
          <span className={styles.badgeText} title={label}>
            {label}
          </span>
        </span>
      )}
    </div>
  );
}

interface TagChipsProps {
  /** The user's tags, in their order. */
  tags: readonly NewWorkItemTag[];
  /** The ones pressed, by name. */
  pressed: readonly string[];
  disabled: boolean;
  onToggle: (name: string) => void;
}

/** Tags: a chip per tag, its icon in its colour, pressed or not. */
function TagChips({ tags, pressed, disabled, onToggle }: TagChipsProps) {
  const styles = useStyles();
  return (
    <div role="group" aria-label={TAGS} className={styles.group}>
      <span className={styles.groupLabel} aria-hidden="true">
        {TAGS}
      </span>
      <div className={styles.chips}>
        {tags.map((tag) => {
          const on = pressed.includes(tag.name);
          const colour = tagColour(tag);
          return (
            <button
              key={tag.name}
              type="button"
              aria-pressed={on}
              disabled={disabled}
              className={mergeClasses(styles.chip, on && styles.chipPressed)}
              style={on ? { borderColor: colour } : undefined}
              onClick={() => onToggle(tag.name)}
            >
              <span className={styles.chipIcon} style={{ color: colour }} data-tag-colour="">
                <Icon name={tagIcon(tag.icon)} size={16} />
              </span>
              {tag.name}
            </button>
          );
        })}
      </div>
    </div>
  );
}

interface CustomerFieldProps {
  customers: readonly NewWorkItemCustomer[];
  chosen: number | null;
  /** The chosen one's name, when it is not among those offered. */
  chosenName: string | null;
  disabled: boolean;
  onChange: (customerId: number) => void;
}

/** Customer: required, "Pick a customer" until one is chosen. */
function CustomerField({ customers, chosen, chosenName, disabled, onChange }: CustomerFieldProps) {
  const styles = useStyles();
  const offered = customers.some((one) => one.customer_id === chosen);
  return (
    <Field label="Customer" required>
      <Select
        className={styles.select}
        value={chosen === null ? "" : String(chosen)}
        disabled={disabled}
        onChange={(_, data) => onChange(Number(data.value))}
      >
        {chosen === null && (
          <option value="" disabled>
            {CUSTOMER_PLACEHOLDER}
          </option>
        )}
        {chosen !== null && !offered && (
          <option value={String(chosen)} disabled>
            {chosenName ?? CUSTOMER_PLACEHOLDER}
          </option>
        )}
        {customers.map((one) => (
          <option key={one.customer_id} value={String(one.customer_id)}>
            {one.customer}
          </option>
        ))}
      </Select>
    </Field>
  );
}

interface ChoiceProps {
  label: string;
  value: string;
  /** [value, text], in order. */
  options: readonly (readonly [string, string])[];
  className?: string;
  disabled: boolean;
  onChange: (value: string) => void;
}

/** A select, its value among its options ("None" while it has none). */
function Choice({ label, value, options, className, disabled, onChange }: ChoiceProps) {
  const styles = useStyles();
  const offered = options.some(([option]) => option === value);
  return (
    <Field label={label} className={className}>
      <Select
        className={styles.select}
        value={value}
        disabled={disabled}
        onChange={(_, data) => onChange(data.value)}
      >
        {!offered && (
          <option value={value} disabled>
            {value === "" ? "None" : value}
          </option>
        )}
        {options.map(([option, text]) => (
          <option key={option} value={option}>
            {text}
          </option>
        ))}
      </Select>
    </Field>
  );
}

interface FreeChoiceProps {
  label: string;
  value: string;
  /** What it offers; anything else can be typed. */
  options: readonly string[];
  /** The first option's text, for no value (Unassigned); none: no such option. */
  empty?: string;
  /** A line under it. */
  hint?: string;
  disabled: boolean;
  onChange: (value: string) => void;
}

/** A text with choices to pick from, or anything typed (Assigned To, Source, Contact person). */
function FreeChoice({ label, value, options, empty, hint, disabled, onChange }: FreeChoiceProps) {
  const listed = [...new Set(options.filter((option) => option !== ""))];
  // Unassigned for no value, else the option typed or picked.
  const chosen =
    value === "" ? (empty === undefined ? [] : [""]) : listed.filter((one) => one === value);
  return (
    <Field label={label} hint={hint}>
      <Combobox
        freeform
        value={value}
        selectedOptions={chosen}
        placeholder={empty}
        maxLength={MAX_FIELD_CHARS}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        // Typing past an option picked clears Fluent's selection (no value): the text typed holds.
        onOptionSelect={(_, data) => {
          if (data.optionValue !== undefined) onChange(data.optionValue);
        }}
      >
        {empty !== undefined && (
          <Option value="" text={empty}>
            {empty}
          </Option>
        )}
        {listed.map((option) => (
          <Option key={option} value={option}>
            {option}
          </Option>
        ))}
      </Combobox>
    </Field>
  );
}
