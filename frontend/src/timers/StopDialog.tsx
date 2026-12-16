/**
 * The stop dialog (spec next-ui-build-1, ticket 07; the mockup's variant B),
 * opened by unticking a running project's box or by Stop in the running
 * timers. Its title is "Project – Customer", under it when the timer started
 * and how long it has run. The move button shows the project select (the
 * customer's projects, GET /api/timers/projects): the entry is logged under
 * the one chosen. The clock button shows the stop time, a time today on the
 * user's clock (their zone from /api/me); without it the timer stops when
 * Save is pressed. Then the comment ("What work was done?"), and Delete (red,
 * on the left), Cancel and Save.
 *
 * Save stops the timer (POST /api/timers/stop) and Delete discards it (POST
 * /api/timers/discard), each with a request id made for that click (spec
 * B6). Success closes the dialog and notifies "Entry saved" / "Entry
 * deleted"; a refusal keeps it open with its message. Cancel, Escape and the
 * close button leave the timer running.
 *
 * Under the comment, the tracker section (TrackerSection.tsx, ticket 08) when
 * the customer has a connected tracker: Save logs the entry for the
 * Tracker-ID chosen and, with "Store to tracker", posts the comment to it; what
 * the tracker answered is a second notification, a success or an error, and
 * never undoes the entry.
 */
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  Input,
  makeStyles,
  MessageBar,
  MessageBarBody,
  mergeClasses,
  Select,
  Textarea,
  tokens,
} from "@fluentui/react-components";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { isSignedOut, SignedOutError } from "../api/session";
import { Icon } from "../shell/icons";
import { notify } from "../shell/notify";
import { AMBER } from "../theme";
import { TrackerSection, type Tracker } from "./TrackerSection";
import { elapsedSince, newRequestId, TIMERS_KEY, useNow, type RunningTimer } from "./useTimers";

type RunningTimers = components["schemas"]["RunningTimers"];
type TimeView = components["schemas"]["TimeView"];

export const SAVED_TEXT = "Entry saved";
export const DELETED_TEXT = "Entry deleted";
export const COMMENT_PLACEHOLDER = "What work was done?";

const useStyles = makeStyles({
  surface: { maxWidth: "min(480px, calc(100vw - 32px))" },
  content: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalL,
  },
  sub: {
    marginTop: `calc(-1 * ${tokens.spacingVerticalM})`,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
    fontVariantNumeric: "tabular-nums",
  },
  headerButtons: { display: "flex", gap: "2px" },
  toggle: { color: tokens.colorNeutralForeground2 },
  toggleOn: {
    color: AMBER,
    ":hover": { color: AMBER },
    ":hover:active": { color: AMBER },
  },
  stopLine: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    fontVariantNumeric: "tabular-nums",
  },
  time: { width: "140px" },
  actions: { width: "100%" },
  delete: {
    marginRight: "auto",
    color: tokens.colorPaletteRedForeground1,
    ":hover": { color: tokens.colorPaletteRedForeground1 },
    ":hover:active": { color: tokens.colorPaletteRedForeground1 },
  },
});

// ── Time on the user's clock ────────────────────────────────────────────────

const clocks = new Map<string, Intl.DateTimeFormat>();

function clockOf(zone: string | undefined): Intl.DateTimeFormat {
  const key = zone ?? "";
  let format = clocks.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    clocks.set(key, format);
  }
  return format;
}

/** A moment on a clock: its day (YYYY-MM-DD) and its time (HH:MM). */
interface WallClock {
  date: string;
  time: string;
}

/**
 * The day and time at `instant` (ms) on the clock of `zone` (an IANA name);
 * this browser's own clock without one, and for one it does not know.
 */
function wallClockAt(instant: number, zone?: string): WallClock {
  let format: Intl.DateTimeFormat;
  try {
    format = clockOf(zone);
  } catch {
    format = clockOf(undefined);
  }
  const parts: Record<string, string> = {};
  for (const part of format.formatToParts(new Date(instant))) parts[part.type] = part.value;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
  };
}

/** "Started 11:27", or with its day when that is not today: "Started 2026-02-28 23:45". */
function startedText(startLocal: string, today: string): string {
  const day = startLocal.slice(0, 10);
  const time = startLocal.slice(11, 16);
  return day === today ? `Started ${time}` : `Started ${day} ${time}`;
}

// ── Stopping and discarding ─────────────────────────────────────────────────

/** What Save sends: the dialog's values. */
interface StopValues {
  projectId: number;
  comment: string;
  /** Log the entry under this project (the move select), when it is another. */
  newProjectId?: number;
  /** The custom stop time on the user's clock, YYYY-MM-DDTHH:MM. */
  endTime?: string;
  /** The Tracker-ID chosen. */
  workItemId: number | null;
  /** "Store to tracker": post the comment to the work item. */
  storeToTracker: boolean;
}

/**
 * After a stop or a discard the project's timer is gone at once from the
 * running timers and the Time Tracker's views, so its box unticks; then both
 * load again for the entry's hours.
 */
function forgetTimer(queryClient: QueryClient, projectId: number) {
  queryClient.setQueryData<RunningTimers>(TIMERS_KEY, (old) =>
    old && { timers: old.timers.filter((timer) => timer.project_id !== projectId) },
  );
  queryClient.setQueriesData<TimeView>({ queryKey: ["time"] }, (view) =>
    view && {
      ...view,
      customers: view.customers.map((customer) => ({
        ...customer,
        projects: customer.projects.map((project) =>
          project.id === projectId ? { ...project, running: false } : project,
        ),
      })),
    },
  );
}

function reload(queryClient: QueryClient) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: TIMERS_KEY }),
    queryClient.invalidateQueries({ queryKey: ["time"] }),
  ]);
}

function useStopTimer() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (values: StopValues & { requestId: string }) =>
      api.post("/api/timers/stop", {
        body: {
          project_id: values.projectId,
          comment: values.comment.trim() ? values.comment : null,
          new_project_id: values.newProjectId ?? null,
          end_time: values.endTime ?? null,
          work_item_id: values.workItemId,
          store_to_tracker: values.storeToTracker,
          request_id: values.requestId,
        },
      }),
    onSuccess: (_, values) => forgetTimer(queryClient, values.projectId),
    onSettled: () => reload(queryClient),
  });
}

function useDiscardTimer() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ projectId, requestId }: { projectId: number; requestId: string }) =>
      api.post("/api/timers/discard", { body: { project_id: projectId, request_id: requestId } }),
    onSuccess: (_, values) => forgetTimer(queryClient, values.projectId),
    onSettled: () => reload(queryClient),
  });
}

// ── The tracker section's choice ────────────────────────────────────────────

/** While the user's first sync with the tracker runs, its options load again this often. */
const TRACKER_SYNC_POLL_MS = 5_000;

/**
 * The tracker section's options for a timer on the project (GET
 * /api/tracker/options), and the choice made: the work item chosen, or else
 * the default one the server preselects, and "Store to tracker", on when the
 * project has a default item until switched. Another tracker project lists its
 * own items; the item chosen stays when it is one of them.
 */
function useTracker(projectId: number): Tracker {
  const [project, setProject] = useState<string | null>(null);
  // undefined: not changed in the dialog, the server's choice holds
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
  return {
    options,
    project: project ?? options?.project ?? null,
    workItemId,
    store: store ?? (options ? options.default_id !== null : false),
    setProject,
    pick: setPicked,
    setStore,
  };
}

// ── The dialog ──────────────────────────────────────────────────────────────

export interface StopDialogProps {
  /** The running timer to stop, as it was when the dialog opened. */
  timer: RunningTimer;
  /** The dialog closes: after Save or Delete, or on Cancel (the timer runs on). */
  onClose: () => void;
}

export function StopDialog({ timer, onClose }: StopDialogProps) {
  const styles = useStyles();
  const now = useNow();
  const me = useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => api.get("/api/me", { signal }),
  });
  const zone = me.data?.timezone;

  const [moving, setMoving] = useState(false);
  const [projectId, setProjectId] = useState(timer.project_id);
  const [custom, setCustom] = useState(false);
  const [end, setEnd] = useState<WallClock>({ date: "", time: "" });
  const [comment, setComment] = useState("");
  const [error, setError] = useState<string | null>(null);

  const projects = useQuery({
    queryKey: ["stop-projects", timer.project_id],
    queryFn: ({ signal }) =>
      api.get("/api/timers/projects", { query: { project_id: timer.project_id }, signal }),
    enabled: moving,
  });
  const options = projects.data?.projects ?? [{ id: timer.project_id, name: timer.project_name }];
  const projectName = options.find((p) => p.id === projectId)?.name ?? timer.project_name;

  const tracker = useTracker(timer.project_id);
  const stop = useStopTimer();
  const discard = useDiscardTimer();
  const busy = stop.isPending || discard.isPending;

  const failed = (failure: unknown) => {
    // A signed-out tab says so in its banner.
    setError(failure instanceof SignedOutError ? null : errorMessage(failure));
  };

  const save = () => {
    setError(null);
    const values: StopValues = {
      projectId: timer.project_id,
      comment,
      workItemId: tracker.workItemId,
      storeToTracker: tracker.store,
    };
    if (projectId !== timer.project_id) values.newProjectId = projectId;
    if (custom && end.time) values.endTime = `${end.date}T${end.time}`;
    stop.mutate(
      { ...values, requestId: newRequestId() },
      {
        onSuccess: (entry) => {
          notify(SAVED_TEXT, "success");
          if (entry.tracker) {
            notify(entry.tracker.message, entry.tracker.stored ? "success" : "error");
          }
          onClose();
        },
        onError: failed,
      },
    );
  };

  const remove = () => {
    setError(null);
    discard.mutate(
      { projectId: timer.project_id, requestId: newRequestId() },
      {
        onSuccess: () => {
          notify(DELETED_TEXT, "warning");
          onClose();
        },
        onError: failed,
      },
    );
  };

  const toggleMoving = () => {
    if (moving) setProjectId(timer.project_id); // hidden, the select moves nothing
    setMoving(!moving);
  };

  const toggleCustom = () => {
    if (!custom) setEnd(wallClockAt(Date.now(), zone)); // today, on the user's clock
    setCustom(!custom);
  };

  const today = wallClockAt(now * 1000, zone).date;
  const title = `${projectName} – ${timer.customer_name}`;

  return (
    <Dialog
      open
      onOpenChange={(_, data) => {
        if (!data.open && !busy) onClose();
      }}
    >
      <DialogSurface className={styles.surface}>
        <DialogBody>
          <DialogTitle
            action={
              <span className={styles.headerButtons}>
                <Button
                  appearance="subtle"
                  className={mergeClasses(styles.toggle, moving && styles.toggleOn)}
                  icon={<Icon name="move" />}
                  aria-label="Log under a different project"
                  title="Log under a different project"
                  aria-pressed={moving}
                  onClick={toggleMoving}
                />
                <Button
                  appearance="subtle"
                  className={styles.toggle}
                  icon={<Icon name="close" />}
                  aria-label="Close"
                  title="Close"
                  disabled={busy}
                  onClick={onClose}
                />
              </span>
            }
          >
            {title}
          </DialogTitle>
          <DialogContent className={styles.content}>
            <div className={styles.sub}>
              {startedText(timer.start_local, today)} · running{" "}
              {elapsedSince(timer.start_epoch, now)}
            </div>
            {moving && (
              <Field label="Project">
                <Select
                  value={String(projectId)}
                  onChange={(_, data) => setProjectId(Number(data.value))}
                >
                  {options.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
                </Select>
              </Field>
            )}

            <div className={styles.stopLine}>
              <span>{custom && end.time ? `Stop: ${end.time}` : "Stop: now"}</span>
              <Button
                appearance="subtle"
                size="small"
                className={mergeClasses(styles.toggle, custom && styles.toggleOn)}
                icon={<Icon name="clock" size={18} />}
                aria-label="Set a custom stop time"
                title="Set a custom stop time (defaults to when you save)"
                aria-pressed={custom}
                onClick={toggleCustom}
              />
            </div>
            {custom && (
              <Field label="Stop time">
                <Input
                  type="time"
                  className={styles.time}
                  value={end.time}
                  onChange={(_, data) => setEnd({ ...end, time: data.value })}
                />
              </Field>
            )}

            <Field label="Comment">
              <Textarea
                placeholder={COMMENT_PLACEHOLDER}
                rows={3}
                resize="vertical"
                value={comment}
                onChange={(_, data) => setComment(data.value)}
              />
            </Field>

            <TrackerSection tracker={tracker} disabled={busy} />

            {error && (
              <MessageBar intent="error">
                <MessageBarBody>{error}</MessageBarBody>
              </MessageBar>
            )}
          </DialogContent>
          <DialogActions fluid className={styles.actions}>
            <Button appearance="subtle" className={styles.delete} disabled={busy} onClick={remove}>
              Delete
            </Button>
            <Button disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button appearance="primary" disabled={busy} onClick={save}>
              Save
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
