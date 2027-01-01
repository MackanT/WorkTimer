/**
 * Settings › Tags (spec next-ui-build-8 D16, D2, D10; decision 57's Q1, Q15,
 * Q18; ticket 19; the mockup's "Build 8" Tags section, Settings.dc.html
 * 170–200 and 413–445): the tags a new work item offers (an Azure DevOps tag,
 * a Jira label), as NiceGUI keeps them on its Settings' Tags tab, under the
 * title "Tags" and the description "Tags offered on a new work item"
 * SettingsPage.tsx shows. Both apps save through src/work_item_settings.py,
 * one tag at a time, read fresh, so each shows what the other saved.
 *
 * One card, "Your tags", a region its h3 title names from the first render
 * on, while GET /api/settings/tags loads and when it cannot be had:
 *
 * - **Add tag** opens the tag drawer (TagDrawer.tsx) for a new one.
 * - **The tags by name** (case aside): each with its name, its icon with the
 *   icon's name (the set's label, "Clipboard" for assignment; a name outside
 *   the set as stored, drawn as the plain tag), its colour (a chip in it,
 *   named by its swatch, else its code) and Edit / Delete, named after the
 *   tag. A table on a desktop; at a phone's width a list, one tag a row,
 *   that fits the screen. Without one: "No tags yet. Use Add tag above.".
 * - **Edit** opens the drawer on that tag; **Delete** asks first ("Delete
 *   <name>?", Cancel / Delete) and then drops it (DELETE
 *   /api/settings/tags?name=): "Deleted <name>".
 * - **Reset to the shipped tags** asks first, naming the template's five
 *   (config/devops_tags.yml.template: Bug, Feature, Estimate, Change Request
 *   and New), then puts them back in place of the user's (POST
 *   /api/settings/tags/reset): "Tags reset".
 *
 * Every change answers the tags as they are after it, which the card shows.
 * Before it is sent, a read of the tags on its way (a refetch on focus) is
 * cancelled, so its answer can never put back the tags from before the
 * change. A question shows in a small alert dialog (Escape is Cancel, a
 * click beside it nothing); while its change runs both buttons wait, and a
 * refusal stays in it with the server's message.
 */
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  makeStyles,
  mergeClasses,
  MessageBar,
  MessageBarBody,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api, errorMessage } from "../api/client";
import { SignedOutError } from "../api/session";
import { Icon } from "../shell/icons";
import { usePhoneLayout } from "../shell/nav";
import { notify } from "../shell/notify";
import { TagColourChip, TagDrawer, TagIconName, type Tag } from "./TagDrawer";

/** GET /api/settings/tags's query. */
const TAGS_KEY = ["settings", "tags"] as const;

export const TITLE = "Your tags";
export const INTRO = "Offered on a new work item: Azure DevOps tags, Jira labels.";
export const ADD_TAG = "Add tag";
export const NO_TAGS = "No tags yet. Use Add tag above.";
export const RESET = "Reset to the shipped tags";
export const RESET_TITLE = "Reset to the shipped tags?";
export const RESET_CONFIRM = "Reset tags";
export const RESET_DONE = "Tags reset";
export const DELETE_TEXT =
  "Work items that have it keep it in their tracker. New work items no longer offer it.";

/** The question before a reset names the tags of config/devops_tags.yml.template. */
export const RESET_TEXT =
  "Your tags are replaced by the five WorkTimer ships with: Bug, Feature, Estimate, " +
  "Change Request and New.";

function deleteTitle(name: string): string {
  return `Delete ${name}?`;
}

function deletedText(name: string): string {
  return `Deleted ${name}`;
}

/** The tags by name, case aside (then as written, so the order never wavers). */
function byName(tags: readonly Tag[]): Tag[] {
  return [...tags].sort(
    (a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
}

/** A question the card asks before a change. */
type Asking = { kind: "delete"; tag: Tag } | { kind: "reset" };

/** The drawer open: on a tag (an edit), or on none (Add tag). */
type Drawer = { tag?: Tag };

const useStyles = makeStyles({
  card: {
    display: "flex",
    flexDirection: "column",
    gap: "14px",
    minWidth: 0,
    padding: "16px 18px",
    backgroundColor: tokens.colorNeutralBackground1,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
  },
  // The title and its text, Add tag beside them (under them once they need the room).
  top: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "flex-start",
    gap: "10px",
  },
  head: {
    flex: "1 1 260px",
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
    gap: "2px",
  },
  heading: {
    margin: 0,
    fontSize: tokens.fontSizeBase400,
    lineHeight: "24px",
    fontWeight: tokens.fontWeightSemibold,
  },
  text: { margin: 0, color: tokens.colorNeutralForeground3 },
  spinner: { justifyContent: "flex-start" },
  frame: {
    position: "relative",
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusMedium,
  },
  table: {
    width: "100%",
    borderCollapse: "separate",
    borderSpacing: 0,
  },
  cell: {
    boxSizing: "border-box",
    height: "44px",
    padding: "4px 12px",
    borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    textAlign: "left",
  },
  lastRow: { borderBottomStyle: "none" },
  columnHead: {
    color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    whiteSpace: "nowrap",
  },
  actionsCol: { width: "88px" },
  hidden: {
    position: "absolute",
    width: "1px",
    height: "1px",
    margin: 0,
    overflow: "hidden",
    clip: "rect(0 0 0 0)",
    whiteSpace: "nowrap",
  },
  name: {
    fontWeight: tokens.fontWeightSemibold,
    overflowWrap: "anywhere",
  },
  actions: {
    display: "flex",
    justifyContent: "flex-end",
    gap: "2px",
    whiteSpace: "nowrap",
  },
  none: {
    margin: 0,
    padding: "20px",
    textAlign: "center",
    color: tokens.colorNeutralForeground3,
  },
  // A phone's list: one tag a row, its name over its icon and colour, the buttons at its end.
  list: {
    display: "flex",
    flexDirection: "column",
    margin: 0,
    padding: 0,
    listStyleType: "none",
  },
  item: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    minHeight: "56px",
    padding: "6px 6px 6px 12px",
    borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
  },
  lastItem: { borderBottomStyle: "none" },
  itemText: {
    flexGrow: 1,
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
    gap: "4px",
  },
  itemMeta: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "4px 12px",
    fontSize: tokens.fontSizeBase200,
  },
  deleteIcon: { color: tokens.colorPaletteRedForeground1 },
  reset: { alignSelf: "flex-start" },
  // The question: small and centred, inside the screen on a phone.
  surface: { maxWidth: "min(440px, calc(100vw - 24px))" },
  content: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalM,
  },
  dialogText: { margin: 0, color: tokens.colorNeutralForeground2 },
  danger: {
    backgroundColor: tokens.colorStatusDangerBackground3,
    color: tokens.colorNeutralForegroundStaticInverted,
    border: `${tokens.strokeWidthThin} solid transparent`,
    ":hover": {
      backgroundColor: tokens.colorStatusDangerBackground3Hover,
      color: tokens.colorNeutralForegroundStaticInverted,
    },
    ":hover:active": {
      backgroundColor: tokens.colorStatusDangerBackground3Pressed,
      color: tokens.colorNeutralForegroundStaticInverted,
    },
    ":disabled": {
      backgroundColor: tokens.colorNeutralBackgroundDisabled,
      color: tokens.colorNeutralForegroundDisabled,
    },
    ":disabled:hover": {
      backgroundColor: tokens.colorNeutralBackgroundDisabled,
      color: tokens.colorNeutralForegroundDisabled,
    },
  },
});

export function TagsSection() {
  const styles = useStyles();
  const headingId = useId();
  const phone = usePhoneLayout();
  const queryClient = useQueryClient();
  const tags = useQuery({
    queryKey: TAGS_KEY,
    queryFn: ({ signal }) => api.get("/api/settings/tags", { signal }),
  });
  const [drawer, setDrawer] = useState<Drawer | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const show = (answer: Tag[]) => queryClient.setQueryData<Tag[]>(TAGS_KEY, answer);
  // A read on its way from before a change must not show the tags from before it.
  const settle = () => queryClient.cancelQueries({ queryKey: TAGS_KEY });

  const failure = tags.isError && !(tags.error instanceof SignedOutError) ? tags.error : null;
  const list = tags.data;
  const sorted = list ? byName(list) : [];

  return (
    <section aria-labelledby={headingId} className={styles.card}>
      <div className={styles.top}>
        <div className={styles.head}>
          <h3 id={headingId} className={styles.heading}>
            {TITLE}
          </h3>
          <p className={styles.text}>{INTRO}</p>
        </div>
        <Button
          appearance="primary"
          icon={<Icon name="plus" size={16} strokeWidth={2} />}
          disabled={!list}
          onClick={() => setDrawer({})}
        >
          {ADD_TAG}
        </Button>
      </div>
      {tags.isPending && <Spinner size="small" label="Loading…" className={styles.spinner} />}
      {failure && (
        <MessageBar intent="error">
          <MessageBarBody>{errorMessage(failure)}</MessageBarBody>
        </MessageBar>
      )}
      {list && (
        <div className={styles.frame}>
          {sorted.length === 0 ? (
            <p className={styles.none}>{NO_TAGS}</p>
          ) : phone ? (
            <TagList
              tags={sorted}
              onEdit={(tag) => setDrawer({ tag })}
              onDelete={(tag) => setAsking({ kind: "delete", tag })}
            />
          ) : (
            <TagTable
              tags={sorted}
              onEdit={(tag) => setDrawer({ tag })}
              onDelete={(tag) => setAsking({ kind: "delete", tag })}
            />
          )}
        </div>
      )}
      <Button
        className={styles.reset}
        disabled={!list}
        onClick={() => setAsking({ kind: "reset" })}
      >
        {RESET}
      </Button>
      {drawer && list && (
        <TagDrawer
          tag={drawer.tag}
          tags={list}
          beforeSave={settle}
          onSaved={show}
          onClose={() => setDrawer(null)}
        />
      )}
      {asking && (
        <Question
          asking={asking}
          beforeChange={settle}
          onDone={show}
          onClose={() => setAsking(null)}
        />
      )}
    </section>
  );
}

interface RowsProps {
  /** By name. */
  tags: readonly Tag[];
  onEdit: (tag: Tag) => void;
  onDelete: (tag: Tag) => void;
}

/** A desktop's table: Name, Icon, Colour, and Edit / Delete. */
function TagTable({ tags, onEdit, onDelete }: RowsProps) {
  const styles = useStyles();
  const head = (...classes: (string | false)[]) =>
    mergeClasses(styles.cell, styles.columnHead, ...classes);
  return (
    <table aria-label="Your tags, by name" className={styles.table}>
      <thead>
        <tr>
          <th scope="col" className={head()}>
            Name
          </th>
          <th scope="col" className={head()}>
            Icon
          </th>
          <th scope="col" className={head()}>
            Colour
          </th>
          <th scope="col" className={head(styles.actionsCol)}>
            <span className={styles.hidden}>Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {tags.map((tag, index) => {
          const cell = mergeClasses(styles.cell, index === tags.length - 1 && styles.lastRow);
          return (
            <tr key={tag.name}>
              <td className={mergeClasses(cell, styles.name)}>{tag.name}</td>
              <td className={cell}>
                <TagIconName icon={tag.icon} />
              </td>
              <td className={cell}>
                <TagColourChip color={tag.color} />
              </td>
              <td className={cell}>
                <RowActions tag={tag} onEdit={onEdit} onDelete={onDelete} />
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** A phone's list: each tag's name over its icon and colour, Edit / Delete at its end. */
function TagList({ tags, onEdit, onDelete }: RowsProps) {
  const styles = useStyles();
  return (
    <ul aria-label="Your tags, by name" className={styles.list}>
      {tags.map((tag, index) => (
        <li
          key={tag.name}
          className={mergeClasses(styles.item, index === tags.length - 1 && styles.lastItem)}
        >
          <div className={styles.itemText}>
            <span className={styles.name}>{tag.name}</span>
            <div className={styles.itemMeta}>
              <TagIconName icon={tag.icon} />
              <TagColourChip color={tag.color} />
            </div>
          </div>
          <RowActions tag={tag} onEdit={onEdit} onDelete={onDelete} />
        </li>
      ))}
    </ul>
  );
}

function RowActions({
  tag,
  onEdit,
  onDelete,
}: {
  tag: Tag;
  onEdit: (tag: Tag) => void;
  onDelete: (tag: Tag) => void;
}) {
  const styles = useStyles();
  return (
    <div className={styles.actions}>
      <Button
        appearance="subtle"
        icon={<Icon name="edit" size={18} />}
        aria-label={`Edit ${tag.name}`}
        title="Edit"
        onClick={() => onEdit(tag)}
      />
      <Button
        appearance="subtle"
        icon={<TrashIcon className={styles.deleteIcon} />}
        aria-label={`Delete ${tag.name}`}
        title="Delete"
        onClick={() => onDelete(tag)}
      />
    </div>
  );
}

/** The mockup's bin (icons.tsx has none; EntriesList.tsx draws the same, copied). */
function TrashIcon({ className }: { className: string }) {
  return (
    <svg
      width={18}
      height={18}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={className}
      data-icon="trash"
    >
      <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6" />
    </svg>
  );
}

interface QuestionProps {
  asking: Asking;
  /** The change starts: a read of the tags on its way is stopped; the change is sent after. */
  beforeChange: () => Promise<unknown>;
  /** Done: the tags as the server answers them after it. */
  onDone: (tags: Tag[]) => void;
  onClose: () => void;
}

/** Delete's and Reset's question, Cancel and the change; a refusal stays in it. */
function Question({ asking, beforeChange, onDone, onClose }: QuestionProps) {
  const styles = useStyles();
  const textId = useId();
  const [error, setError] = useState<string | null>(null);
  const change = useMutation({
    mutationFn: () =>
      asking.kind === "delete"
        ? api.delete("/api/settings/tags", { query: { name: asking.tag.name } })
        : api.post("/api/settings/tags/reset"),
    onMutate: () => beforeChange(),
    onSuccess: (answer) => {
      notify(asking.kind === "delete" ? deletedText(asking.tag.name) : RESET_DONE, "success");
      onDone(answer);
      onClose();
    },
    // A signed-out tab says so in its banner.
    onError: (failure) =>
      setError(failure instanceof SignedOutError ? null : errorMessage(failure)),
  });
  const busy = change.isPending;
  const words =
    asking.kind === "delete"
      ? { title: deleteTitle(asking.tag.name), text: DELETE_TEXT, confirm: "Delete" }
      : { title: RESET_TITLE, text: RESET_TEXT, confirm: RESET_CONFIRM };

  return (
    // Escape is Cancel (not while the change runs); a click beside it does nothing.
    <Dialog
      modalType="alert"
      open
      onOpenChange={(_, data) => {
        if (!data.open && !busy) onClose();
      }}
    >
      <DialogSurface className={styles.surface} aria-describedby={textId}>
        <DialogBody>
          <DialogTitle>{words.title}</DialogTitle>
          <DialogContent className={styles.content}>
            <p id={textId} className={styles.dialogText}>
              {words.text}
            </p>
            {error && (
              <MessageBar intent="error">
                <MessageBarBody>{error}</MessageBarBody>
              </MessageBar>
            )}
          </DialogContent>
          <DialogActions>
            <Button disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button
              className={styles.danger}
              disabled={busy}
              onClick={() => {
                setError(null);
                change.mutate();
              }}
            >
              {words.confirm}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
