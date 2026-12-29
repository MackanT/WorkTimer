/**
 * A work item's update drawer (spec next-ui-build-7 D13, ticket 17; decision
 * 56's Q16, Q13, Q9, Q7 c; the mockup, Main.dc.html 266–345 and 397–405). The
 * Board opens it from a card's title, a child, a Done-popup row and a tree
 * row, through the shell's FormHost: `{kind: "workItem", customerId, id}`.
 *
 * - **The drawer:** a FormDrawer 640 px wide, full screen on a phone. Its
 *   header has the priority dot (named "Priority: High"; none without a
 *   priority), "#<id> · <type>", the customer's badge in its colour (its
 *   board's label, from GET /api/board's tabs: "Demo Webshop · Webshop"), the
 *   title, and "Open in Azure DevOps / Jira / Demo" ("Open in its tracker"
 *   when the customer has none any more): a link to GET …/open, which answers
 *   303 to the item's page, in a new tab, so no popup is blocked.
 * - **Loading:** GET /api/work-items/{customer_id}/{item_id} (boardKeys'
 *   workItemKey), skeleton rows meanwhile. Each opening loads it anew (a
 *   cached detail is stale: the form waits for this opening's), and nothing
 *   but a refusal (the footer, below) reloads it while the drawer is open, so
 *   the values edited stay what was loaded. A failure says "Could not load
 *   the work item" and why, with Close.
 * - **The fields**, from the detail: Azure's State, Board column (with "In
 *   the Done half of <column>. It stays there unless you change the column."
 *   when it sits there), Assigned To and Priority; Jira's (and the Demo's
 *   Helpdesk) Status, the status being its column; the task level's State.
 *   The field set follows the detail: board columns offered make it Azure's,
 *   and without them a Jira item, or one whose state is its column, has a
 *   Status; an Azure item, or one without a column, is on the task level.
 *   Assigned To lists Unassigned, then the options (the template's own
 *   "unassigned" left out: Unassigned is the one way to clear it), the
 *   current one chosen. Priority is 1 Critical … 4 Low.
 * - **Description:** a tablist named "Description", Write (a plain text box)
 *   and Preview (shell/Markdown.tsx, as Help draws its docs, raw HTML left
 *   out; loaded when first shown, so react-markdown stays out of the pages
 *   that never preview). It may be empty: "No description." then.
 * - **Comments** (WorkItemComments.tsx, ticket 18): under the description,
 *   their thread asked for when the drawer opens, and "Add a comment…" with
 *   Send, posted at once, apart from Update.
 * - **The footer:** "Update sends only: <fields>." (in the order above) while
 *   something changed, else "Comment not sent yet" while a comment is typed
 *   (ticket 26; D17's Q34), else "No changes yet."; Cancel and Update, Update
 *   disabled while no field changed, a comment typed or not. Update PATCHes
 *   only those keys, "" for Unassigned or an emptied description. Then the
 *   item's detail is the answer's, the board loads again (invalidateBoard),
 *   and a notification names what was saved ("#103 updated: Priority", by the
 *   form's labels) or shows the tracker's warning in orange (Jira's refused
 *   transition after its fields saved). The drawer then closes, unless a
 *   comment is typed (not empty after trimming) when the answer comes: then
 *   it stays open with the comment in its box, the fields show the saved
 *   values with none counted as changed, the comment box has the focus, and
 *   "Comment not sent yet" shows under it until the comment is sent or
 *   emptied (D17's Q33). Update never sends a comment, and never loses one. A
 *   refusal (409) or a bad value (422) keeps the drawer open with the message.
 *   A refusal may come after the fields saved ("Saved Priority, but #107 was
 *   not moved to Active: …", ticket 30), so it also loads the item's detail
 *   (workItemKey) and the board (invalidateBoard) again, Update disabled
 *   until the detail is back: the fields that saved then match it and no
 *   longer count as changed, the refused one still does ("Update sends only:
 *   Board column."), and the next Update sends only that. A refusal that
 *   saved nothing loads the same detail, which changes nothing; a detail that
 *   cannot be loaded then leaves the form as it was.
 * - **Unsaved changes:** Esc, a click beside it and ✕ ask "Discard unsaved
 *   changes?" ("Your changes to this work item aren’t saved.", Keep editing /
 *   Discard), as FormDrawer asks for every form, and so does Cancel here. A
 *   comment typed but not sent counts as one, also after Update has kept it.
 * - **Not connected** (the detail's `connected` false: the values are the
 *   last sync's): the fields are read-only under "Not connected to <tracker>:
 *   you can read this item, but saving and comments are refused until it
 *   connects.", the footer says "Saving waits until <tracker> connects.", and
 *   Update is hidden; the comment box and Send are disabled. A tracker that
 *   is connected but could not be read gives the cached values too, with its
 *   message above them; those can be saved.
 */
import {
  Button,
  createFocusOutlineStyle,
  Field,
  makeStyles,
  mergeClasses,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  Select,
  Skeleton,
  SkeletonItem,
  Spinner,
  Textarea,
  tokens,
} from "@fluentui/react-components";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useId, useRef, useState, type KeyboardEvent } from "react";
import { api, ApiError, buildUrl, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { invalidateBoard, workItemKey } from "../board/boardKeys";
import { PRIORITIES, TRACKER_NAMES } from "../board/labels";
import type { WorkItemRef } from "../board/types";
import { useBoardTabs, type BoardTab } from "../board/useBoard";
import { Icon } from "../shell/icons";
import { usePhoneLayout } from "../shell/nav";
import { notify } from "../shell/notify";
import { slate } from "../theme";
import {
  DISCARD,
  FormDrawer,
  KEEP_EDITING,
  type Confirmation,
  type DiscardWords,
} from "./FormDrawer";
import { WorkItemComments } from "./WorkItemComments";

type WorkItemDetail = components["schemas"]["WorkItemDetail"];
type UpdateWorkItem = components["schemas"]["UpdateWorkItem"];
type WorkItemUpdated = components["schemas"]["WorkItemUpdated"];
type TrackerKind = NonNullable<WorkItemDetail["kind"]>;

/** What an update can send: the fields, in the order the footer names them. */
type UpdateKey = WorkItemUpdated["sent"][number];

export const LOADING_TEXT = "Loading the work item";
export const LOAD_ERROR = "Could not load the work item";
export const DISCARD_UNSAVED = "Discard unsaved changes?";
export const DISCARD_UNSAVED_TEXT = "Your changes to this work item aren’t saved.";
export const UNASSIGNED = "Unassigned";
export const DESCRIPTION = "Description";
export const DESCRIPTION_PLACEHOLDER = "Markdown: ## for a heading, - for a list, **bold**";
export const NO_DESCRIPTION = "No description.";
export const NO_CHANGES = "No changes yet.";
/** The footer while no field changed and a comment is typed; after Update, the box's note. */
export const COMMENT_NOT_SENT = "Comment not sent yet";

/** What closing with changes asks (the mockup's discard dialog), in the footer. */
const DISCARD_WORDS: DiscardWords = { title: DISCARD_UNSAVED, text: DISCARD_UNSAVED_TEXT };

/** The template's default assignee for customers the contacts list doesn't name. */
const TEMPLATE_UNASSIGNED = "unassigned";

/** GET …/open answers 303 to the item's page in its tracker. */
const OPEN_ROUTE = "/api/work-items/{customer_id}/{item_id}/open";

/** A refusal: the tracker's, or no connection (some fields may have saved before it). */
const REFUSED = 409;

/** The description's ground (the mockup's), a step below the drawer's slate-900. */
const PREVIEW_GROUND = "#0b1222";

/** The drawer's title is an h2 (Fluent's DrawerHeaderTitle): the preview's # is an h3. */
const TITLE_HEADING_LEVEL = 2;

function doneHalfText(column: string): string {
  return `In the Done half of ${column}. It stays there unless you change the column.`;
}

function notConnectedText(tracker: string): string {
  return `Not connected to ${tracker}: you can read this item, but saving and comments are refused until it connects.`;
}

function sendsText(labels: readonly string[]): string {
  return `Update sends only: ${labels.join(", ")}.`;
}

function waitsText(tracker: string): string {
  return `Saving waits until ${tracker} connects.`;
}

/** What the footer says: why saving waits, what Update sends, a comment not sent, or nothing. */
function footerText(
  connected: boolean,
  tracker: string,
  labels: readonly string[],
  typed: boolean,
): string {
  if (!connected) return waitsText(tracker);
  if (labels.length > 0) return sendsText(labels);
  return typed ? COMMENT_NOT_SENT : NO_CHANGES;
}

/** "Open in Azure DevOps" (Jira, Demo); "Open in its tracker" when the customer has none. */
function openInText(kind: TrackerKind | null): string {
  return `Open in ${kind === null ? "its tracker" : TRACKER_NAMES[kind]}`;
}

/** The fields shown: Azure's (with the board column), Jira's (its status), or the task level's. */
type FieldSet = "board" | "status" | "task";

/** Which fields the detail has (see the header). */
function fieldSetOf(detail: WorkItemDetail): FieldSet {
  if (detail.column_options.length > 0) return "board";
  if (detail.kind === "jira") return "status";
  if (detail.kind === "devops" || detail.column === null) return "task";
  return "status"; // its state is its column: the Demo's Helpdesk
}

/** The fields of a set, in the footer's order. */
function keysOf(fieldSet: FieldSet): readonly UpdateKey[] {
  return fieldSet === "board"
    ? ["state", "column", "assignee", "priority", "description"]
    : ["state", "assignee", "priority", "description"];
}

/** How the form names a field. */
function labelOf(key: UpdateKey, fieldSet: FieldSet): string {
  switch (key) {
    case "state":
      return fieldSet === "status" ? "Status" : "State";
    case "column":
      return "Board column";
    case "assignee":
      return "Assigned To";
    case "priority":
      return "Priority";
    case "description":
      return DESCRIPTION;
  }
}

/** The form's values, as its fields hold them: "" for Unassigned, no priority or no column. */
type Values = Record<UpdateKey, string>;

function valuesOf(detail: WorkItemDetail): Values {
  return {
    state: detail.state,
    column: detail.column ?? "",
    assignee: detail.assignee ?? "",
    priority: detail.priority === null ? "" : String(detail.priority),
    description: detail.description,
  };
}

/** The PATCH body: only `changed`, an empty assignee or description sent as "" (a clear). */
function bodyOf(changed: readonly UpdateKey[], values: Values): UpdateWorkItem {
  const body: UpdateWorkItem = {};
  for (const key of changed) {
    if (key === "priority") body.priority = Number(values.priority);
    else body[key] = values[key];
  }
  return body;
}

/** Each text once, in order. */
function unique(texts: readonly string[]): string[] {
  return [...new Set(texts)];
}

/** Assigned To's people: the options and the current one, the template's "unassigned" left out. */
function assigneesOf(detail: WorkItemDetail): string[] {
  const listed = [...detail.assignee_options, detail.assignee ?? ""];
  return unique(listed.filter((name) => name !== "" && name.toLowerCase() !== TEMPLATE_UNASSIGNED));
}

/** The customer's tab for the item: its project's, else the customer's first. */
function tabOf(
  tabs: readonly BoardTab[] | undefined,
  detail: WorkItemDetail,
): BoardTab | undefined {
  const own = tabs?.filter((tab) => tab.customer_id === detail.customer_id) ?? [];
  return own.find((tab) => tab.project === detail.project) ?? own[0];
}

/** The Markdown renderer, loaded with the first Preview (the build's `markdown` chunk). */
const Markdown = lazy(() => import("../shell/Markdown").then((m) => ({ default: m.Markdown })));

const useStyles = makeStyles({
  // The header's line: the priority dot, "#103 · USER STORY" and the customer's badge.
  eyebrow: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    width: "100%",
    minWidth: 0,
  },
  priority: {
    flexShrink: 0,
    width: "10px",
    height: "10px",
    borderRadius: "50%",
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
  },
  fieldsPhone: { gridTemplateColumns: "minmax(0, 1fr)" },
  description: {
    display: "flex",
    flexDirection: "column",
    gap: "6px",
  },
  descriptionHead: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: "8px",
  },
  label: { fontWeight: tokens.fontWeightSemibold },
  // Write / Preview: two tabs in one outlined box, the one shown light on dark
  // text (the mockup's, as the Board's view toggle).
  tabs: {
    display: "flex",
    border: `${tokens.strokeWidthThin} solid ${slate[600]}`,
    borderRadius: tokens.borderRadiusMedium,
    overflow: "hidden",
  },
  tab: {
    height: "28px",
    padding: "0 12px",
    border: "none",
    backgroundColor: "transparent",
    color: slate[300],
    fontFamily: "inherit",
    fontSize: "13px",
    fontWeight: tokens.fontWeightSemibold,
    cursor: "pointer",
    ":hover": {
      backgroundColor: tokens.colorSubtleBackgroundHover,
      color: tokens.colorNeutralForeground1,
    },
    ...createFocusOutlineStyle(),
  },
  tabShown: {
    backgroundColor: slate[100],
    color: slate[900],
    cursor: "default",
    ":hover": { backgroundColor: slate[100], color: slate[900] },
  },
  // The Write box spans the panel, as Preview does: Fluent's Textarea is
  // inline at its default width unless stretched, and no Field stretches this one.
  textareaRoot: { width: "100%" },
  textarea: {
    height: "200px",
    lineHeight: "20px",
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: "13px",
  },
  textareaPhone: { height: "180px" },
  preview: {
    minHeight: "120px",
    padding: "10px 12px",
    border: `${tokens.strokeWidthThin} solid ${slate[700]}`,
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: PREVIEW_GROUND,
  },
  none: { margin: 0, color: slate[400] },
  sends: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "160px",
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: slate[400],
  },
});

export interface WorkItemFormProps {
  /** The item: its customer and its id there. */
  item: WorkItemRef;
  onClose: () => void;
}

export function WorkItemForm({ item, onClose }: WorkItemFormProps) {
  const styles = useStyles();
  const phone = usePhoneLayout();
  const queryClient = useQueryClient();
  const detail = useQuery({
    queryKey: workItemKey(item),
    queryFn: ({ signal }) =>
      api.get("/api/work-items/{customer_id}/{item_id}", {
        path: { customer_id: item.customerId, item_id: item.id },
        signal,
      }),
    // What the drawer edits stays what it loaded on opening, until a refusal asks again.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  // A refusal asked for the detail again: should that fail, the form keeps the one it shows.
  const [reloaded, setReloaded] = useState(false);
  // This opening's answer: a detail cached from an earlier opening is stale.
  const loaded =
    detail.isFetchedAfterMount && (!detail.isError || reloaded) ? detail.data : undefined;
  const failed = detail.isError && !(detail.error instanceof SignedOutError);
  // The detail a refusal asked for is on its way: Update waits for it.
  const reloading = loaded !== undefined && detail.isFetching;
  const tabs = useBoardTabs().data?.tabs;

  const [edits, setEdits] = useState<Partial<Values>>({});
  // The comment being typed: its own, posted with Send, never with Update.
  const [comment, setComment] = useState("");
  // The comment as it is now, for an Update's answer: typing goes on while it saves.
  const commentNow = useRef("");
  const commentBox = useRef<HTMLTextAreaElement>(null);
  // Update kept the drawer open for the comment typed: its note shows until it is sent or emptied.
  const [kept, setKept] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (body: UpdateWorkItem) =>
      api.patch("/api/work-items/{customer_id}/{item_id}", {
        path: { customer_id: item.customerId, item_id: item.id },
        body,
      }),
  });
  const busy = save.isPending;

  const fieldSet = loaded ? fieldSetOf(loaded) : "task";
  const initial = loaded ? valuesOf(loaded) : null;
  const values: Values | null = initial && { ...initial, ...edits };
  const changed =
    initial && values ? keysOf(fieldSet).filter((key) => values[key] !== initial[key]) : [];
  const dirty = changed.length > 0;
  const typed = comment.trim() !== "";
  // What leaving would lose: the fields changed, or a comment typed but not sent.
  const unsaved = dirty || typed;
  const connected = loaded?.connected ?? false;
  const tracker = loaded?.tracker ?? "its tracker";
  const locked = !connected || busy;

  const edit = (key: UpdateKey, value: string) =>
    setEdits((before) => ({ ...before, [key]: value }));
  const changeComment = (value: string) => {
    commentNow.current = value;
    setComment(value);
    if (value.trim() === "") setKept(false);
  };
  const leave = () => (unsaved ? setAsking(true) : onClose());

  const submit = () => {
    if (!loaded || !values || !dirty || !connected || busy || reloading) return;
    setError(null);
    save.mutate(bodyOf(changed, values), {
      onSuccess: (answer) => {
        queryClient.setQueryData(workItemKey(item), answer.item);
        void invalidateBoard(queryClient);
        if (answer.warning) notify(answer.warning, "warning");
        else if (answer.sent.length === 0) notify(answer.message, "success");
        else {
          const labels = answer.sent.map((key) => labelOf(key, fieldSet));
          notify(`#${loaded.id} updated: ${labels.join(", ")}`, "success");
        }
        // A comment typed is never lost: the drawer stays open with it, the fields as saved.
        if (commentNow.current.trim() === "") onClose();
        else {
          // Its box is where it is sent or emptied; Update is about to be disabled.
          commentBox.current?.focus();
          setEdits({});
          setKept(true);
        }
      },
      onError: (failure) => {
        // A signed-out tab says so in its banner.
        setError(failure instanceof SignedOutError ? null : errorMessage(failure));
        // The fields may have saved before the column was refused ("Saved Priority, but #107
        // was not moved to …"): the item and the board load again, so what saved no longer
        // counts as changed and the cards show it. The edits stay: the refused one still differs.
        if (failure instanceof ApiError && failure.status === REFUSED) {
          setReloaded(true);
          void queryClient.invalidateQueries({ queryKey: workItemKey(item), exact: true });
          void invalidateBoard(queryClient);
        }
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

  let footer;
  if (loaded) {
    const labels = changed.map((key) => labelOf(key, fieldSet));
    footer = (
      <>
        <span className={styles.sends}>{footerText(connected, tracker, labels, typed)}</span>
        <Button disabled={busy} onClick={leave}>
          Cancel
        </Button>
        {connected && (
          <Button appearance="primary" disabled={!dirty || busy || reloading} onClick={submit}>
            Update
          </Button>
        )}
      </>
    );
  } else {
    footer = <Button onClick={onClose}>{failed ? "Close" : "Cancel"}</Button>;
  }

  return (
    <FormDrawer
      title={loaded ? loaded.title : `Work item #${item.id}`}
      eyebrow={loaded && <Eyebrow detail={loaded} tab={tabOf(tabs, loaded)} />}
      actions={
        loaded && (
          <Button
            as="a"
            href={buildUrl(OPEN_ROUTE, { customer_id: loaded.customer_id, item_id: loaded.id })}
            target="_blank"
            rel="noopener noreferrer"
            icon={<Icon name="external" size={16} />}
          >
            {openInText(loaded.kind)}
          </Button>
        )
      }
      width={640}
      dirty={unsaved}
      discard={DISCARD_WORDS}
      busy={busy}
      onClose={onClose}
      footer={footer}
      confirmation={confirmation}
    >
      {loaded && values ? (
        <>
          {!loaded.connected && (
            <MessageBar intent="warning">
              <MessageBarBody>{notConnectedText(tracker)}</MessageBarBody>
            </MessageBar>
          )}
          {loaded.connected && loaded.message && (
            <MessageBar intent="warning">
              <MessageBarBody>{loaded.message}</MessageBarBody>
            </MessageBar>
          )}
          <div className={mergeClasses(styles.fields, phone && styles.fieldsPhone)}>
            <Choice
              label={labelOf("state", fieldSet)}
              value={values.state}
              options={unique([...loaded.state_options, loaded.state]).map((state) => [
                state,
                state,
              ])}
              disabled={locked}
              onChange={(value) => edit("state", value)}
            />
            {fieldSet === "board" && (
              <Choice
                label={labelOf("column", fieldSet)}
                value={values.column}
                options={loaded.column_options.map((column) => [column, column])}
                hint={loaded.done_half && loaded.column ? doneHalfText(loaded.column) : undefined}
                disabled={locked}
                onChange={(value) => edit("column", value)}
              />
            )}
            <Choice
              label={labelOf("assignee", fieldSet)}
              value={values.assignee}
              options={[
                ["", UNASSIGNED],
                ...assigneesOf(loaded).map((name) => [name, name] as const),
              ]}
              disabled={locked}
              onChange={(value) => edit("assignee", value)}
            />
            <Choice
              label={labelOf("priority", fieldSet)}
              value={values.priority}
              options={Object.entries(PRIORITIES).map(([n, { name }]) => [n, `${n} · ${name}`])}
              disabled={locked}
              onChange={(value) => edit("priority", value)}
            />
          </div>
          <Description
            value={values.description}
            disabled={locked}
            onChange={(value) => edit("description", value)}
          />
          {error && (
            <MessageBar intent="error">
              <MessageBarBody>{error}</MessageBarBody>
            </MessageBar>
          )}
        </>
      ) : failed ? (
        <MessageBar intent="error">
          <MessageBarBody>
            <MessageBarTitle>{LOAD_ERROR}</MessageBarTitle>
            {errorMessage(detail.error)}
          </MessageBarBody>
        </MessageBar>
      ) : (
        <Skeleton aria-label={LOADING_TEXT} className={styles.skeleton}>
          <SkeletonItem className={styles.skeletonField} />
          <SkeletonItem className={styles.skeletonField} />
          <SkeletonItem className={styles.skeletonText} />
        </Skeleton>
      )}
      {/* There from the opening, so its thread loads beside the item; shown once the item has. */}
      <WorkItemComments
        item={item}
        shown={loaded !== undefined}
        connected={connected}
        draft={comment}
        onDraftChange={changeComment}
        note={kept ? COMMENT_NOT_SENT : null}
        boxRef={commentBox}
      />
    </FormDrawer>
  );
}

/** The header's line: the priority dot, "#<id> · <type>" and the customer's badge. */
function Eyebrow({ detail, tab }: { detail: WorkItemDetail; tab: BoardTab | undefined }) {
  const styles = useStyles();
  const priority = detail.priority === null ? null : PRIORITIES[detail.priority];
  const name = `Priority: ${priority?.name ?? detail.priority}`;
  const color = tab?.color ?? null;
  return (
    <div className={styles.eyebrow}>
      {detail.priority !== null && (
        <span
          role="img"
          aria-label={name}
          title={name}
          className={styles.priority}
          style={{ backgroundColor: priority?.color ?? slate[500] }}
        />
      )}
      <span className={styles.eyebrowText}>
        #{detail.id} · {detail.type}
      </span>
      <span className={styles.spacer} />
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
        <span className={styles.badgeText} title={tab?.label ?? detail.customer}>
          {tab?.label ?? detail.customer}
        </span>
      </span>
    </div>
  );
}

interface ChoiceProps {
  label: string;
  value: string;
  /** [value, text], in order. */
  options: readonly (readonly [string, string])[];
  /** A line under it (the Done half's). */
  hint?: string;
  disabled: boolean;
  onChange: (value: string) => void;
}

/** One of the fields: a select, its value among its options ("None" while it has none). */
function Choice({ label, value, options, hint, disabled, onChange }: ChoiceProps) {
  const offered = options.some(([option]) => option === value);
  return (
    <Field label={label} hint={hint}>
      <Select value={value} disabled={disabled} onChange={(_, data) => onChange(data.value)}>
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

type DescriptionTab = "write" | "preview";

const DESCRIPTION_TABS: readonly { tab: DescriptionTab; label: string }[] = [
  { tab: "write", label: "Write" },
  { tab: "preview", label: "Preview" },
];

interface DescriptionProps {
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}

/** The description: Write (a text box) and Preview (as Help draws its docs). */
function Description({ value, disabled, onChange }: DescriptionProps) {
  const styles = useStyles();
  const phone = usePhoneLayout();
  const id = useId();
  const [shown, setShown] = useState<DescriptionTab>("write");
  const tabRefs = useRef<Partial<Record<DescriptionTab, HTMLButtonElement | null>>>({});
  const tabId = (tab: DescriptionTab) => `${id}-${tab}`;
  const panelId = `${id}-panel`;

  // The arrows move between the two tabs, as a tablist's do.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const next: DescriptionTab = shown === "write" ? "preview" : "write";
    setShown(next);
    tabRefs.current[next]?.focus();
  };

  return (
    <div className={styles.description}>
      <div className={styles.descriptionHead}>
        <span className={styles.label}>{DESCRIPTION}</span>
        <span className={styles.spacer} />
        <div role="tablist" aria-label={DESCRIPTION} className={styles.tabs} onKeyDown={onKeyDown}>
          {DESCRIPTION_TABS.map(({ tab, label }) => {
            const selected = tab === shown;
            return (
              <button
                key={tab}
                ref={(button) => {
                  tabRefs.current[tab] = button;
                }}
                type="button"
                role="tab"
                id={tabId(tab)}
                aria-selected={selected}
                aria-controls={panelId}
                tabIndex={selected ? 0 : -1}
                className={mergeClasses(styles.tab, selected && styles.tabShown)}
                onClick={() => setShown(tab)}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>
      <div role="tabpanel" id={panelId} aria-labelledby={tabId(shown)}>
        {shown === "write" ? (
          <Textarea
            aria-label={DESCRIPTION}
            value={value}
            placeholder={DESCRIPTION_PLACEHOLDER}
            resize="vertical"
            disabled={disabled}
            className={styles.textareaRoot}
            textarea={{ className: mergeClasses(styles.textarea, phone && styles.textareaPhone) }}
            onChange={(_, data) => onChange(data.value)}
          />
        ) : (
          <div className={styles.preview} data-preview="">
            {value.trim() === "" ? (
              <p className={styles.none}>{NO_DESCRIPTION}</p>
            ) : (
              <Suspense fallback={<Spinner size="tiny" label="Loading the preview…" />}>
                <Markdown under={TITLE_HEADING_LEVEL}>{value}</Markdown>
              </Suspense>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
