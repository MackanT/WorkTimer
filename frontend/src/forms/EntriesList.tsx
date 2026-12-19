/**
 * Manage entries (spec next-ui-build-2, ticket 08; decisions 30 and 34; the
 * mockup's Drawer mode, 480 px), from a project row's ⋮ menu: the project's
 * finished entries in the toolbar's span (the days the cards show, from GET
 * /api/time), newest first, as GET /api/projects/{id}/entries lists them.
 *
 * Its header says "Entries" over "<project> – <customer> · <the span>" with
 * the customer's dot. Each row has the day, its start → end ("22:30 → Tue
 * 3 Mar 00:45" when it ends on another day), the hours, the comment ("No
 * comment" without one), Edit and Delete. A day in another year than today's
 * on the user's clock shows its year. Delete asks in the row ("Delete this
 * entry? 1.50 h on Mon 2 Mar", Cancel / Delete), so nothing stacks; Delete
 * there deletes it (POST /api/entries/{id}/delete, with a request id: a retry
 * after a network error sends the lost request's) and notifies "Entry
 * deleted". "No finished entries in this range." when there are none. The
 * footer counts them ("3 entries · 4.25 h") beside "Add time entry".
 *
 * Edit and Add time entry open the entry form (EntryForm) through the page's
 * FormHost, with a back arrow to this list, where saving returns. Every
 * change loads the list and the cards behind the drawer again.
 */
import {
  Button,
  makeStyles,
  mergeClasses,
  MessageBar,
  MessageBarBody,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { Icon } from "../shell/icons";
import { notify } from "../shell/notify";
import { todayIn } from "../time/clock";
import { formatHours, rangeLabel, type DayRange } from "../time/format";
import { requestIdKeeper, type RequestId } from "../timers/useTimers";
import { FormDrawer } from "./FormDrawer";

type TimeCustomer = components["schemas"]["TimeCustomer"];
type TimeProject = components["schemas"]["TimeProject"];
type TimeEntry = components["schemas"]["TimeEntry"];
type ProjectEntries = components["schemas"]["ProjectEntries"];
type ViewSpan = components["schemas"]["TimeView"]["span"];

export const ENTRIES_TITLE = "Entries";
export const NO_ENTRIES_TEXT = "No finished entries in this range.";
export const NO_COMMENT_TEXT = "No comment";
export const DELETED_TEXT = "Entry deleted";
export const DELETE_QUESTION = "Delete this entry?";

/** The span in the header: a span's word, or a custom range's dates. */
const SPAN_TEXT: Record<Exclude<ViewSpan, "Custom">, string> = {
  Day: "today",
  Week: "this week",
  Month: "this month",
  Year: "this year",
  "All-Time": "all time",
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const useStyles = makeStyles({
  rows: {
    listStyle: "none",
    display: "flex",
    flexDirection: "column",
    margin: "-8px -10px",
    padding: 0,
  },
  row: {
    padding: "8px 10px",
    borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
  },
  asking: { backgroundColor: "rgba(248, 113, 113, 0.08)" },
  line: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
  },
  what: { flexGrow: 1, minWidth: 0 },
  when: {
    display: "inline-flex",
    flexWrap: "wrap",
    alignItems: "baseline",
    columnGap: "8px",
  },
  day: { fontWeight: tokens.fontWeightSemibold },
  times: {
    color: tokens.colorNeutralForeground2,
    fontVariantNumeric: "tabular-nums",
  },
  comment: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground2,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  noComment: { color: tokens.colorNeutralForeground3 },
  hours: {
    flexShrink: 0,
    paddingRight: "4px",
    fontWeight: tokens.fontWeightSemibold,
    fontVariantNumeric: "tabular-nums",
  },
  deleteIcon: { color: tokens.colorPaletteRedForeground1 },
  question: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "8px",
    minHeight: "40px",
  },
  questionText: {
    flex: "1 1 180px",
    fontWeight: tokens.fontWeightSemibold,
  },
  danger: {
    backgroundColor: tokens.colorPaletteRedBackground3,
    color: tokens.colorNeutralForegroundOnBrand,
    ":hover": {
      backgroundColor: tokens.colorPaletteRedForeground1,
      color: tokens.colorNeutralForegroundOnBrand,
    },
    ":hover:active": {
      backgroundColor: tokens.colorPaletteRedForeground1,
      color: tokens.colorNeutralForegroundOnBrand,
    },
  },
  empty: {
    padding: "24px 10px",
    textAlign: "center",
    color: tokens.colorNeutralForeground3,
  },
  total: {
    flexGrow: 1,
    minWidth: 0,
    fontSize: tokens.fontSizeBase200,
    color: tokens.colorNeutralForeground3,
    fontVariantNumeric: "tabular-nums",
  },
});

// ── Days and times ──────────────────────────────────────────────────────────

/**
 * The day of a time on the user's clock ("YYYY-MM-DD HH:MM:SS"): "Mon 2 Mar",
 * with its year ("Mon 2 Mar 2025") when that is not `thisYear`. The weekday is
 * the calendar's, whatever zone this browser is in.
 */
function dayText(local: string, thisYear: string): string {
  const [year, month, day] = local.slice(0, 10).split("-").map(Number);
  const weekday = WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
  const shown = `${weekday} ${day} ${MONTHS[month - 1]}`;
  return thisYear && String(year) !== thisYear ? `${shown} ${year}` : shown;
}

/** HH:MM of a time on the user's clock. */
function clockText(local: string): string {
  return local.slice(11, 16);
}

/** "09:00 → 10:30", or with the end's day when it is another one: "22:30 → Tue 3 Mar 00:45". */
function timesText(entry: TimeEntry, thisYear: string): string {
  const end =
    entry.end_local.slice(0, 10) === entry.start_local.slice(0, 10)
      ? clockText(entry.end_local)
      : `${dayText(entry.end_local, thisYear)} ${clockText(entry.end_local)}`;
  return `${clockText(entry.start_local)} → ${end}`;
}

/** This year on the user's clock (/api/me's zone); "" while it is not known. */
function useThisYear(): string {
  const me = useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => api.get("/api/me", { signal }),
  });
  return todayIn(me.data?.timezone).slice(0, 4);
}

/** An entry's day and its start → end. */
function When({ entry, thisYear }: { entry: TimeEntry; thisYear: string }) {
  const styles = useStyles();
  return (
    <span className={styles.when}>
      <span className={styles.day}>{dayText(entry.start_local, thisYear)}</span>
      <span className={styles.times}>{timesText(entry, thisYear)}</span>
    </span>
  );
}

export interface EntryWhenProps {
  entry: TimeEntry;
}

/** An entry's day and its start → end, as the list's rows show them (the edit form's Delete). */
export function EntryWhen({ entry }: EntryWhenProps) {
  return <When entry={entry} thisYear={useThisYear()} />;
}

// ── Deleting ────────────────────────────────────────────────────────────────

/**
 * Deletes an entry, `mutate(entry)`, each with a request id of its own, kept
 * until a try gets an answer; then the list and the cards load again. The
 * edit form's Delete has its own (EntryForm.tsx), the same request.
 */
function useDeleteEntry() {
  const queryClient = useQueryClient();
  const [requestIds] = useState(() => new Map<number, RequestId>());
  const idFor = (entryId: number) => {
    let keeper = requestIds.get(entryId);
    if (!keeper) requestIds.set(entryId, (keeper = requestIdKeeper()));
    return keeper;
  };
  return useMutation({
    mutationFn: (entry: TimeEntry) =>
      api.post("/api/entries/{entry_id}/delete", {
        path: { entry_id: entry.id },
        body: { request_id: idFor(entry.id).take() },
      }),
    // Off the list at once, before it loads again.
    onSuccess: (_, entry) =>
      queryClient.setQueriesData<ProjectEntries>({ queryKey: ["entries"] }, (old) =>
        old && { entries: old.entries.filter((e) => e.id !== entry.id) },
      ),
    onSettled: (_, error, entry) => {
      idFor(entry.id).settle(error);
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: ["entries"] }),
        queryClient.invalidateQueries({ queryKey: ["time"] }),
      ]);
    },
  });
}

// ── A row ───────────────────────────────────────────────────────────────────

interface EntryRowProps {
  entry: TimeEntry;
  thisYear: string;
  /** Its Delete asked: the row is the question. */
  asking: boolean;
  /** Something is being deleted: the row's buttons wait. */
  busy: boolean;
  onEdit: () => void;
  onAsk: () => void;
  onKeep: () => void;
  onDelete: () => void;
}

function EntryRow({
  entry,
  thisYear,
  asking,
  busy,
  onEdit,
  onAsk,
  onKeep,
  onDelete,
}: EntryRowProps) {
  const styles = useStyles();
  const cancel = useRef<HTMLButtonElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  const day = dayText(entry.start_local, thisYear);
  const hours = formatHours(entry.hours);
  const named = `${day}, ${clockText(entry.start_local)}`;
  const question = `${DELETE_QUESTION} ${hours} on ${day}`;

  // Asking: Cancel has the focus; after Cancel, the row's Delete has it again.
  useEffect(() => {
    if (asking) cancel.current?.focus();
    else if (asked.current) deleteButton.current?.focus();
    asked.current = asking;
  }, [asking]);

  return (
    <li className={mergeClasses(styles.row, asking && styles.asking)}>
      {asking ? (
        <div role="alertdialog" aria-label={question} className={styles.question}>
          <span className={styles.questionText}>{question}</span>
          <Button ref={cancel} disabled={busy} onClick={onKeep}>
            Cancel
          </Button>
          <Button appearance="primary" className={styles.danger} disabled={busy} onClick={onDelete}>
            Delete
          </Button>
        </div>
      ) : (
        <div className={styles.line}>
          <div className={styles.what}>
            <When entry={entry} thisYear={thisYear} />
            <div className={mergeClasses(styles.comment, !entry.comment && styles.noComment)}>
              {entry.comment || NO_COMMENT_TEXT}
            </div>
          </div>
          <span className={styles.hours}>{hours}</span>
          <Button
            appearance="subtle"
            icon={<Icon name="edit" size={18} />}
            aria-label={`Edit the entry of ${named}`}
            title="Edit"
            disabled={busy}
            onClick={onEdit}
          />
          <Button
            ref={deleteButton}
            appearance="subtle"
            icon={<TrashIcon className={styles.deleteIcon} />}
            aria-label={`Delete the entry of ${named}`}
            title="Delete"
            disabled={busy}
            onClick={onAsk}
          />
        </div>
      )}
    </li>
  );
}

/** The mockup's bin, drawn as the app's line icons are (shell/icons.tsx). */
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
    >
      <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6" />
    </svg>
  );
}

// ── The list ────────────────────────────────────────────────────────────────

export interface EntriesListProps {
  /** The customer of the project. */
  customer: TimeCustomer;
  /** The project whose entries it lists. */
  project: TimeProject;
  /** The toolbar's span, and its days: the cards' range. */
  span: ViewSpan;
  range: DayRange;
  onClose: () => void;
  /** Edit: the entry form filled in, with a back arrow to the list. */
  onEdit: (entry: TimeEntry) => void;
  /** Add time entry: the entry form, with a back arrow to the list. */
  onAdd: () => void;
}

export function EntriesList({
  customer,
  project,
  span,
  range,
  onClose,
  onEdit,
  onAdd,
}: EntriesListProps) {
  const styles = useStyles();
  const thisYear = useThisYear();
  const entries = useQuery({
    queryKey: ["entries", project.id, range.start, range.end],
    queryFn: ({ signal }) =>
      api.get("/api/projects/{project_id}/entries", {
        path: { project_id: project.id },
        query: { start: range.start, end: range.end },
        signal,
      }),
  });
  const remove = useDeleteEntry();
  const [asking, setAsking] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = remove.isPending;

  const deleteEntry = (entry: TimeEntry) => {
    setError(null);
    remove.mutate(entry, {
      onSuccess: () => {
        notify(DELETED_TEXT, "success");
        setAsking(null);
      },
      // The row keeps asking, so Delete tries again; a signed-out tab says so in its banner.
      onError: (failure) =>
        setError(failure instanceof SignedOutError ? null : errorMessage(failure)),
    });
  };

  const rows = entries.data?.entries;
  const hours = rows?.reduce((sum, entry) => sum + entry.hours, 0) ?? 0;
  const total = rows?.length
    ? `${rows.length} ${rows.length === 1 ? "entry" : "entries"} · ${formatHours(hours)}`
    : "";
  const spanText = span === "Custom" ? rangeLabel(range) : SPAN_TEXT[span];

  let body;
  if (entries.isPending) {
    body = <Spinner label="Loading…" />;
  } else if (entries.isError) {
    body =
      entries.error instanceof SignedOutError ? null : (
        <MessageBar intent="error">
          <MessageBarBody>{errorMessage(entries.error)}</MessageBarBody>
        </MessageBar>
      );
  } else if (!rows?.length) {
    body = <div className={styles.empty}>{NO_ENTRIES_TEXT}</div>;
  } else {
    body = (
      <ul className={styles.rows}>
        {rows.map((entry) => (
          <EntryRow
            key={entry.id}
            entry={entry}
            thisYear={thisYear}
            asking={asking === entry.id}
            busy={busy}
            onEdit={() => onEdit(entry)}
            onAsk={() => {
              setError(null);
              setAsking(entry.id);
            }}
            onKeep={() => setAsking(null)}
            onDelete={() => deleteEntry(entry)}
          />
        ))}
      </ul>
    );
  }

  return (
    <FormDrawer
      title={ENTRIES_TITLE}
      sub={`${project.name} – ${customer.name} · ${spanText}`}
      dot={customer.color}
      width={480}
      dirty={false}
      busy={busy}
      onClose={onClose}
      footer={
        <>
          <span className={styles.total}>{total}</span>
          <Button disabled={busy} onClick={onAdd}>
            Add time entry
          </Button>
        </>
      }
    >
      {error && (
        <MessageBar intent="error">
          <MessageBarBody>{error}</MessageBarBody>
        </MessageBar>
      )}
      {body}
    </FormDrawer>
  );
}
