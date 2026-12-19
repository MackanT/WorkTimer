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
 * The times and the comment are a part of their own (EntryFields), ready for
 * ticket 08's Edit, which opens this form filled in with a back arrow.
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
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { isSignedOut, SignedOutError } from "../api/session";
import { Icon } from "../shell/icons";
import { notify } from "../shell/notify";
import { formatHours } from "../time/format";
import { COMMENT_PLACEHOLDER } from "../timers/StopDialog";
import { TrackerSection, type Tracker } from "../timers/TrackerSection";
import { useRequestId } from "../timers/useTimers";
import { FormDrawer } from "./FormDrawer";
import { NOT_A_NUMBER } from "./ProjectForm";

type TimeCustomer = components["schemas"]["TimeCustomer"];
type TimeProject = components["schemas"]["TimeProject"];

export const ADD_TITLE = "Add time entry";
export const ADDED_TEXT = "Entry added";
export const END_BEFORE_START_TEXT = "The end is before the start.";
export const PICK_TIMES_TEXT = "Pick a start and an end.";
export const LATER_DAY_TEXT = "ends the next day or later";
export const WORK_ITEM_LABEL = "Work item";
export const WORK_ITEM_PLACEHOLDER = "Optional, e.g. 4812";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** While the user's first sync with the tracker runs, its options load again this often. */
const TRACKER_SYNC_POLL_MS = 5_000;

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
});

// ── Time on the user's clock ────────────────────────────────────────────────

/** A moment on the user's clock: its day (YYYY-MM-DD) and its time (HH:MM). */
interface WallClock {
  date: string;
  time: string;
}

const clocks = new Map<string, Intl.DateTimeFormat | null>();

/** The clock of `zone` (an IANA name); null for a zone this browser does not know. */
function clockOf(zone: string): Intl.DateTimeFormat | null {
  let format = clocks.get(zone);
  if (format === undefined) {
    try {
      format = new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      format = null;
    }
    clocks.set(zone, format);
  }
  return format;
}

/** The day and time at `instant` (ms) on the clock of `zone`; undefined for a zone not known. */
function wallClockAt(instant: number, zone: string): WallClock | undefined {
  const format = clockOf(zone);
  if (!format) return undefined;
  const parts: Record<string, string> = {};
  for (const part of format.formatToParts(new Date(instant))) parts[part.type] = part.value;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
  };
}

/** A day and a time read as if on UTC's clock (ms); NaN for one not complete. */
function asUtc({ date, time }: WallClock): number {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const clock = /^(\d{2}):(\d{2})/.exec(time);
  if (!day || !clock) return NaN;
  return Date.UTC(+day[1], +day[2] - 1, +day[3], +clock[1], +clock[2]);
}

/** How far the clock of `zone` is ahead of UTC at `instant`, in ms (0 for a zone not known). */
function offsetAt(instant: number, zone: string): number {
  const wall = wallClockAt(instant, zone);
  const minute = Math.floor(instant / MINUTE_MS) * MINUTE_MS;
  return wall ? asUtc(wall) - minute : 0;
}

/**
 * The instant (ms) a day and a time on the clock of `zone` stand for, as the
 * server reads them (Python's zoneinfo, fold 0): in the hour a clock change
 * repeats, its first time; in the hour one skips, with the offset before the
 * change. NaN for a day or time not complete.
 */
function instantOf(wall: WallClock, zone: string): number {
  const utc = asUtc(wall);
  if (Number.isNaN(utc)) return NaN;
  const before = utc - offsetAt(utc - DAY_MS, zone);
  const after = utc - offsetAt(utc + DAY_MS, zone);
  const real = [before, after].filter((instant) => instant + offsetAt(instant, zone) === utc);
  return real.length ? Math.min(...real) : before;
}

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

interface EntryTracker {
  /** The tracker section's choice; its options are undefined without a connected tracker. */
  tracker: Tracker;
  /** What the tracker offers is known (or could not be asked): Add may go. */
  known: boolean;
  /** The project's default work item: the Work item field's at first. */
  defaultId: number | null;
  /** Something in the section was changed. */
  changed: boolean;
}

/**
 * The tracker section's options for an entry on the project (GET
 * /api/tracker/options), and the choice made, as the stop dialog keeps it:
 * the work item chosen, or else the default one the server preselects;
 * "Store to tracker" never on without a work item, else on at first only when
 * the server preselected one.
 */
function useEntryTracker(projectId: number): EntryTracker {
  const [project, setProject] = useState<string | null>(null);
  // undefined: not changed in the form, the server's choice holds
  const [picked, setPicked] = useState<number | null | undefined>(undefined);
  const [store, setStore] = useState<boolean | undefined>(undefined);
  const query = useQuery({
    queryKey: ["tracker-options", projectId, project],
    queryFn: ({ signal }) =>
      api.get("/api/tracker/options", {
        query: { project_id: projectId, tracker_project: project },
        signal,
      }),
    placeholderData: keepPreviousData,
    refetchInterval: (q) =>
      q.state.data?.syncing && !isSignedOut() ? TRACKER_SYNC_POLL_MS : false,
  });
  const options = query.data?.available ? query.data : undefined;
  const listed = (id: number | null) =>
    id !== null && (options?.items ?? []).some((item) => item.id === id);
  const workItemId =
    picked === undefined ? (options?.selected_id ?? null) : listed(picked) ? picked : null;
  const preselected = options !== undefined && options.selected_id !== null;
  return {
    tracker: {
      options,
      project: project ?? options?.project ?? null,
      workItemId,
      store: workItemId !== null && (store ?? preselected),
      setProject,
      pick: setPicked,
      setStore,
    },
    known: query.data !== undefined || query.isError,
    defaultId: query.data?.default_id ?? null,
    changed: project !== null || picked !== undefined || store !== undefined,
  };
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
      return queryClient.invalidateQueries({ queryKey: ["time"] });
    },
  });
}

// ── The form ────────────────────────────────────────────────────────────────

export interface EntryFormProps {
  /** The customer of the project. */
  customer: TimeCustomer;
  /** The project the entry is for. */
  project: TimeProject;
  onClose: () => void;
  /** Opened from another form: its back arrow returns there. */
  onBack?: () => void;
}

export function EntryForm({ customer, project, onClose, onBack }: EntryFormProps) {
  const styles = useStyles();
  const formId = useId();
  const me = useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => api.get("/api/me", { signal }),
  });
  const zone = me.data?.timezone;

  // An hour before the form opened and then, on the user's clock once their zone is known.
  const [opened] = useState(() => Date.now());
  const defaults = zone === undefined ? undefined : defaultTimes(opened, zone);
  const [edited, setEdited] = useState<Partial<Times>>({});
  const times: Times = { ...NO_TIMES, ...defaults, ...edited };
  const [comment, setComment] = useState("");
  const [workItemEdited, setWorkItem] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);

  const entryTracker = useEntryTracker(project.id);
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
        onClose();
      },
      // A signed-out tab says so in its banner.
      onError: (failure) =>
        setError(failure instanceof SignedOutError ? null : errorMessage(failure)),
    });
  };

  const loadError =
    me.isError && !(me.error instanceof SignedOutError) ? errorMessage(me.error) : null;

  return (
    <FormDrawer
      title={ADD_TITLE}
      sub={`${project.name} – ${customer.name}`}
      dot={customer.color}
      dirty={dirty}
      busy={busy}
      onClose={onClose}
      onBack={onBack}
      footer={
        <>
          <Button disabled={busy} onClick={onClose}>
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
