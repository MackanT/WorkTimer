/**
 * The entry form (spec next-ui-build-2, ticket 06; decisions 30 and 34; the
 * mockup's Drawer mode): Add time entry, from a project row's ⋮ menu. Its
 * title over "<project> – <customer>" with the customer's dot; Start and End,
 * each a date and a time on the user's clock (C4), at first an hour ago and
 * now there, from their zone (/api/me), never the browser's; a line with the
 * duration, or "The end is before the start." in red with Add disabled; the
 * comment. Then, when the customer has a connected tracker, the stop dialog's
 * tracker section (TrackerSection: tracker project, Tracker-ID, Store to
 * tracker, which posts the comment), else a "Work item" number field, the
 * project's default work item at first, as the NiceGUI dialog's Git ID.
 *
 * Start and end are compared, and the duration counted, as instants in the
 * user's zone, as the server does: the hour a clock change skips or repeats
 * reads as it reads there.
 *
 * Add (POST /api/entries) sends both times as the user's clock reads them,
 * with a request id (C2): a retry after a network error sends the lost
 * request's. It waits for the user's zone and for what the tracker offers
 * (answered at once: it never waits for a connection). It notifies "Entry
 * added" and what the tracker answered, a success or an error that never
 * undoes the entry, and the cards load again; a refusal keeps the form open
 * with its message.
 *
 * Edit (ticket 08, Manage entries' row): the same form filled in with the
 * entry's start, end and comment, titled "Edit entry", with a back arrow to
 * the list; its project and work item stay as they are, so it has no tracker
 * section or work item. Save (PUT /api/entries/{id}, with a request id) sends
 * a time left as it was with its seconds, so a comment-only edit re-prices
 * nothing; it notifies "Entry saved: 1.50 h". The footer's Delete asks there
 * ("Delete this entry?") and deletes it (POST /api/entries/{id}/delete).
 *
 * Opened from the list (a back arrow), Cancel and saving go back to it, also
 * for Add time entry; else they close the drawer. Every change loads the
 * cards and the list again.
 */
import {
  Button,
  Field,
  Input,
  makeStyles,
  MessageBar,
  MessageBarBody,
  mergeClasses,
  Spinner,
  Textarea,
  tokens,
} from "@fluentui/react-components";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { Icon } from "../shell/icons";
import { notify } from "../shell/notify";
import { HOUR_MS, instantOf, wallClockAt } from "../time/clock";
import { formatHours } from "../time/format";
import { COMMENT_PLACEHOLDER } from "../timers/StopDialog";
import { TrackerSection } from "../timers/TrackerSection";
import { useRequestId } from "../timers/useTimers";
import { useTracker } from "../timers/useTracker";
import { DELETE_QUESTION, DELETED_TEXT, EntryWhen } from "./EntriesList";
import { FormDrawer, type Confirmation } from "./FormDrawer";
import { NOT_A_NUMBER } from "./ProjectForm";

type TimeCustomer = components["schemas"]["TimeCustomer"];
type TimeProject = components["schemas"]["TimeProject"];
type TimeEntry = components["schemas"]["TimeEntry"];

export const ADD_TITLE = "Add time entry";
export const EDIT_TITLE = "Edit entry";
export const ADDED_TEXT = "Entry added";
export const SAVED_TEXT = "Entry saved";
export const END_BEFORE_START_TEXT = "The end is before the start.";
export const PICK_TIMES_TEXT = "Pick a start and an end.";
export const LATER_DAY_TEXT = "ends the next day or later";
export const WORK_ITEM_LABEL = "Work item";
export const WORK_ITEM_PLACEHOLDER = "Optional, e.g. 4812";

const useStyles = makeStyles({
  form: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalL,
  },
  times: {
    display: "grid",
    gridTemplateColumns: "auto minmax(0, 1fr) minmax(0, 1fr)",
    gap: "8px 10px",
    alignItems: "center",
  },
  timeLabel: { fontWeight: tokens.fontWeightSemibold },
  timeInput: { minWidth: 0 },
  duration: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    marginTop: `calc(-1 * ${tokens.spacingVerticalS})`,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground2,
    fontVariantNumeric: "tabular-nums",
  },
  invalid: { color: tokens.colorPaletteRedForeground1 },
  workItemInput: { width: "170px" },
  deleteButton: {
    color: tokens.colorPaletteRedForeground1,
    ":hover": { color: tokens.colorPaletteRedForeground1 },
    ":hover:active": { color: tokens.colorPaletteRedForeground1 },
  },
  spacer: { flexGrow: 1 },
});

// ── The times and the comment ───────────────────────────────────────────────

/** The form's times: a start and an end on the user's clock. */
interface Times {
  startDate: string;
  startTime: string;
  endDate: string;
  endTime: string;
}

const NO_TIMES: Times = { startDate: "", startTime: "", endDate: "", endTime: "" };

/** Add's times: an hour before `now` (ms) and `now`, on the clock of `zone`. */
function defaultTimes(now: number, zone: string): Times | undefined {
  const start = wallClockAt(now - HOUR_MS, zone);
  const end = wallClockAt(now, zone);
  if (!start || !end) return undefined;
  return { startDate: start.date, startTime: start.time, endDate: end.date, endTime: end.time };
}

/** An entry's times, as they read on the user's clock ("YYYY-MM-DD HH:MM:SS"). */
function timesOf(entry: TimeEntry): Times {
  return {
    startDate: entry.start_local.slice(0, 10),
    startTime: entry.start_local.slice(11, 16),
    endDate: entry.end_local.slice(0, 10),
    endTime: entry.end_local.slice(11, 16),
  };
}

/**
 * A time to send, YYYY-MM-DDTHH:MM: the entry's own with its seconds while
 * the field shows it unchanged, so saving re-prices nothing there.
 */
function sendable(date: string, time: string, original?: string): string {
  if (original && original.slice(0, 10) === date && original.slice(11, 16) === time) {
    return original.replace(" ", "T");
  }
  return `${date}T${time}`;
}

/** What the times say: complete or not, the end before the start, the duration's line. */
interface Judged {
  /** Both times are complete and the end is not before the start: they can be saved. */
  valid: boolean;
  beforeStart: boolean;
  text: string;
}

function judge(times: Times, zone: string): Judged {
  const start = instantOf({ date: times.startDate, time: times.startTime }, zone);
  const end = instantOf({ date: times.endDate, time: times.endTime }, zone);
  if (Number.isNaN(start) || Number.isNaN(end)) {
    return { valid: false, beforeStart: false, text: PICK_TIMES_TEXT };
  }
  if (end < start) return { valid: false, beforeStart: true, text: END_BEFORE_START_TEXT };
  const hours = formatHours((end - start) / HOUR_MS);
  const later = times.endDate !== times.startDate ? ` · ${LATER_DAY_TEXT}` : "";
  return { valid: true, beforeStart: false, text: `${hours}${later}` };
}

interface EntryFieldsProps {
  times: Times;
  /** What the times say; undefined while the user's zone is not known (no line). */
  judged: Judged | undefined;
  onTimes: (change: Partial<Times>) => void;
  comment: string;
  onComment: (comment: string) => void;
  disabled: boolean;
}

/** Start and End (a date and a time each), the duration's line and the comment. */
function EntryFields({ times, judged, onTimes, comment, onComment, disabled }: EntryFieldsProps) {
  const styles = useStyles();
  const statusId = useId();
  const bad = judged !== undefined && !judged.valid;
  const endInvalid = judged?.beforeStart
    ? { "aria-invalid": true, "aria-describedby": statusId }
    : {};
  const input = (label: string, type: "date" | "time", key: keyof Times, invalid = {}) => (
    <Input
      type={type}
      aria-label={label}
      className={styles.timeInput}
      value={times[key]}
      disabled={disabled}
      onChange={(_, data) => onTimes({ [key]: data.value })}
      {...invalid}
    />
  );
  return (
    <>
      <div className={styles.times}>
        <span className={styles.timeLabel}>Start</span>
        {input("Start date", "date", "startDate")}
        {input("Start time", "time", "startTime")}
        <span className={styles.timeLabel}>End</span>
        {input("End date", "date", "endDate", endInvalid)}
        {input("End time", "time", "endTime", endInvalid)}
      </div>
      {judged && (
        <div
          id={statusId}
          role="status"
          className={mergeClasses(styles.duration, bad && styles.invalid)}
        >
          <Icon name={bad ? "warn" : "clock"} size={16} />
          {judged.text}
        </div>
      )}
      <Field label="Comment">
        <Textarea
          placeholder={COMMENT_PLACEHOLDER}
          rows={3}
          resize="vertical"
          value={comment}
          disabled={disabled}
          onChange={(_, data) => onComment(data.value)}
        />
      </Field>
    </>
  );
}

// ── The tracker ─────────────────────────────────────────────────────────────

/** A work item field's value: none (empty), its id, or not a whole number above 0. */
function parseWorkItem(text: string): number | null | "bad" {
  const value = text.trim();
  if (value === "") return null;
  if (!/^\d+$/.test(value)) return "bad";
  const id = Number(value);
  return id >= 1 && Number.isSafeInteger(id) ? id : "bad";
}

// ── Saving ──────────────────────────────────────────────────────────────────

/** What Add sends: the form's values. */
interface EntryValues {
  projectId: number;
  /** On the user's clock, YYYY-MM-DDTHH:MM. */
  start: string;
  end: string;
  comment: string;
  workItemId: number | null;
  storeToTracker: boolean;
}

/** Add: the entry, with the form's request id for it; then the cards load again. */
function useAddEntry() {
  const queryClient = useQueryClient();
  const requestId = useRequestId();
  return useMutation({
    mutationFn: (values: EntryValues) =>
      api.post("/api/entries", {
        body: {
          project_id: values.projectId,
          start: values.start,
          end: values.end,
          comment: values.comment.trim() ? values.comment : null,
          work_item_id: values.workItemId,
          store_to_tracker: values.storeToTracker,
          request_id: requestId.take(),
        },
      }),
    onSettled: (_, error) => {
      requestId.settle(error);
      return invalidateEntries(queryClient);
    },
  });
}

/** The cards and Manage entries' lists load again. */
function invalidateEntries(queryClient: QueryClient) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: ["time"] }),
    queryClient.invalidateQueries({ queryKey: ["entries"] }),
  ]);
}

/** What Save sends: the entry's new times and comment. */
interface EditValues {
  id: number;
  start: string;
  end: string;
  comment: string;
}

/** Edit's Save, with the form's request id for it; then the cards and the list load again. */
function useEditEntry() {
  const queryClient = useQueryClient();
  const requestId = useRequestId();
  return useMutation({
    mutationFn: (values: EditValues) =>
      api.put("/api/entries/{entry_id}", {
        path: { entry_id: values.id },
        body: {
          start: values.start,
          end: values.end,
          comment: values.comment.trim() ? values.comment : null,
          request_id: requestId.take(),
        },
      }),
    onSettled: (_, error) => {
      requestId.settle(error);
      return invalidateEntries(queryClient);
    },
  });
}

/**
 * Edit's Delete, with the form's request id for it; then the cards and the
 * list load again. The list's rows delete as EntriesList.tsx's does.
 */
function useDeleteEntry() {
  const queryClient = useQueryClient();
  const requestId = useRequestId();
  return useMutation({
    mutationFn: (entryId: number) =>
      api.post("/api/entries/{entry_id}/delete", {
        path: { entry_id: entryId },
        body: { request_id: requestId.take() },
      }),
    onSettled: (_, error) => {
      requestId.settle(error);
      return invalidateEntries(queryClient);
    },
  });
}

// ── The form ────────────────────────────────────────────────────────────────

export interface EntryFormProps {
  /** The customer of the project. */
  customer: TimeCustomer;
  /** The project the entry is for. */
  project: TimeProject;
  /** Edit this finished entry of the project's; Add a new one without. */
  entry?: TimeEntry;
  onClose: () => void;
  /** Opened from another form (Manage entries): its back arrow, Cancel and saving return there. */
  onBack?: () => void;
  /** The back arrow's name, "Back" unless said. */
  backLabel?: string;
}

export function EntryForm({ entry, ...props }: EntryFormProps) {
  return entry ? <EditEntryForm {...props} entry={entry} /> : <AddEntryForm {...props} />;
}

/** The user's zone (/api/me), for the times; undefined until it is known. */
function useZone() {
  const me = useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => api.get("/api/me", { signal }),
  });
  const loadError =
    me.isError && !(me.error instanceof SignedOutError) ? errorMessage(me.error) : null;
  return { zone: me.data?.timezone, loadError };
}

function AddEntryForm({
  customer,
  project,
  onClose,
  onBack,
  backLabel,
}: Omit<EntryFormProps, "entry">) {
  const styles = useStyles();
  const formId = useId();
  const { zone, loadError } = useZone();
  const leave = onBack ?? onClose;

  // An hour before the form opened and then, on the user's clock once their zone is known.
  const [opened] = useState(() => Date.now());
  const defaults = zone === undefined ? undefined : defaultTimes(opened, zone);
  const [edited, setEdited] = useState<Partial<Times>>({});
  const times: Times = { ...NO_TIMES, ...defaults, ...edited };
  const [comment, setComment] = useState("");
  const [workItemEdited, setWorkItem] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);

  const entryTracker = useTracker(project.id);
  const { tracker } = entryTracker;
  const add = useAddEntry();
  const busy = add.isPending;

  const judged = zone === undefined ? undefined : judge(times, zone);
  const connected = tracker.options !== undefined;
  const defaultWorkItem =
    entryTracker.defaultId === null ? "" : String(entryTracker.defaultId);
  const workItemShown = workItemEdited ?? defaultWorkItem;
  const workItem = parseWorkItem(workItemShown);
  const badWorkItem = !connected && workItem === "bad";

  const timesChanged = (Object.keys(edited) as (keyof Times)[]).some(
    (key) => edited[key] !== (defaults ?? NO_TIMES)[key],
  );
  const dirty =
    timesChanged ||
    comment !== "" ||
    (workItemEdited !== undefined && workItemEdited !== defaultWorkItem) ||
    entryTracker.changed;
  const canSave = judged?.valid === true && entryTracker.known && !badWorkItem && !busy;

  const submit = () => {
    if (!canSave) return;
    setError(null);
    const values: EntryValues = {
      projectId: project.id,
      start: `${times.startDate}T${times.startTime}`,
      end: `${times.endDate}T${times.endTime}`,
      comment,
      workItemId: connected ? tracker.workItemId : (workItem as number | null),
      storeToTracker: connected && tracker.store,
    };
    add.mutate(values, {
      onSuccess: (entry) => {
        notify(ADDED_TEXT, "success");
        if (entry.tracker) {
          notify(entry.tracker.message, entry.tracker.stored ? "success" : "error");
        }
        leave();
      },
      // A signed-out tab says so in its banner.
      onError: (failure) =>
        setError(failure instanceof SignedOutError ? null : errorMessage(failure)),
    });
  };

  return (
    <FormDrawer
      title={ADD_TITLE}
      sub={`${project.name} – ${customer.name}`}
      dot={customer.color}
      dirty={dirty}
      busy={busy}
      onClose={onClose}
      onBack={onBack}
      backLabel={backLabel}
      footer={
        <>
          <Button disabled={busy} onClick={leave}>
            Cancel
          </Button>
          <Button appearance="primary" type="submit" form={formId} disabled={!canSave}>
            Add
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className={styles.form}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <EntryFields
          times={times}
          judged={judged}
          onTimes={(change) => setEdited((old) => ({ ...old, ...change }))}
          comment={comment}
          onComment={setComment}
          disabled={busy}
        />

        {connected ? (
          <TrackerSection tracker={tracker} disabled={busy} />
        ) : entryTracker.known ? (
          <Field
            label={WORK_ITEM_LABEL}
            validationState={badWorkItem ? "error" : "none"}
            validationMessage={badWorkItem ? NOT_A_NUMBER : undefined}
          >
            <Input
              className={styles.workItemInput}
              inputMode="numeric"
              placeholder={WORK_ITEM_PLACEHOLDER}
              value={workItemShown}
              disabled={busy}
              onChange={(_, data) => setWorkItem(data.value)}
            />
          </Field>
        ) : (
          <Spinner size="tiny" label="Loading the tracker…" />
        )}

        {loadError && (
          <MessageBar intent="error">
            <MessageBarBody>{loadError}</MessageBarBody>
          </MessageBar>
        )}
        {error && (
          <MessageBar intent="error">
            <MessageBarBody>{error}</MessageBarBody>
          </MessageBar>
        )}
      </form>
    </FormDrawer>
  );
}

function EditEntryForm({
  customer,
  project,
  entry,
  onClose,
  onBack,
  backLabel,
}: EntryFormProps & { entry: TimeEntry }) {
  const styles = useStyles();
  const formId = useId();
  const { zone, loadError } = useZone();
  const leave = onBack ?? onClose;

  const [original] = useState(() => timesOf(entry));
  const [times, setTimes] = useState<Times>(original);
  const [comment, setComment] = useState(entry.comment ?? "");
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const edit = useEditEntry();
  const remove = useDeleteEntry();
  const busy = edit.isPending || remove.isPending;

  const judged = zone === undefined ? undefined : judge(times, zone);
  const dirty =
    (Object.keys(original) as (keyof Times)[]).some((key) => times[key] !== original[key]) ||
    comment !== (entry.comment ?? "");
  const canSave = judged?.valid === true && !busy;

  // A signed-out tab says so in its banner.
  const failed = (failure: unknown) =>
    setError(failure instanceof SignedOutError ? null : errorMessage(failure));

  const submit = () => {
    if (!canSave) return;
    setError(null);
    const values: EditValues = {
      id: entry.id,
      start: sendable(times.startDate, times.startTime, entry.start_local),
      end: sendable(times.endDate, times.endTime, entry.end_local),
      comment,
    };
    edit.mutate(values, {
      onSuccess: (saved) => {
        notify(`${SAVED_TEXT}: ${formatHours(saved.hours)}`, "success");
        leave();
      },
      onError: failed,
    });
  };

  const confirmation: Confirmation | null = asking
    ? {
        title: DELETE_QUESTION,
        children: (
          <>
            <EntryWhen entry={entry} /> · {formatHours(entry.hours)}
          </>
        ),
        confirmLabel: "Delete",
        danger: true,
        busy: remove.isPending,
        onCancel: () => setAsking(false),
        onConfirm: () => {
          setError(null);
          remove.mutate(entry.id, {
            onSuccess: () => {
              notify(DELETED_TEXT, "success");
              leave();
            },
            onError: (failure) => {
              setAsking(false);
              failed(failure);
            },
          });
        },
      }
    : null;

  return (
    <FormDrawer
      title={EDIT_TITLE}
      sub={`${project.name} – ${customer.name}`}
      dot={customer.color}
      dirty={dirty}
      busy={busy}
      onClose={onClose}
      onBack={onBack}
      backLabel={backLabel}
      confirmation={confirmation}
      footer={
        <>
          <Button
            appearance="subtle"
            className={styles.deleteButton}
            disabled={busy}
            onClick={() => {
              setError(null);
              setAsking(true);
            }}
          >
            Delete
          </Button>
          <span className={styles.spacer} />
          <Button disabled={busy} onClick={leave}>
            Cancel
          </Button>
          <Button appearance="primary" type="submit" form={formId} disabled={!canSave}>
            Save
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className={styles.form}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <EntryFields
          times={times}
          judged={judged}
          onTimes={(change) => setTimes((old) => ({ ...old, ...change }))}
          comment={comment}
          onComment={setComment}
          disabled={busy}
        />

        {loadError && (
          <MessageBar intent="error">
            <MessageBarBody>{loadError}</MessageBarBody>
          </MessageBar>
        )}
        {error && (
          <MessageBar intent="error">
            <MessageBarBody>{error}</MessageBarBody>
          </MessageBar>
        )}
      </form>
    </FormDrawer>
  );
}
