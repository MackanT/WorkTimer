/**
 * The stop dialog (spec next-ui-build-1, ticket 07; the mockup's variant B),
 * opened by unticking a running project's box or by Stop in the running
 * timers. Its title is "Project – Customer", under it when the timer started
 * and how long it has run. The move button shows the project select (the
 * customer's projects, GET /api/timers/projects): the entry is logged under
 * the one chosen. The clock button shows the stop time, a date and a time on
 * the user's clock (spec B16), starting at now there; it waits for their zone
 * (/api/me), and the browser's own zone is never used. The stop may not be
 * before the timer's start, judged as moments as the server judges it (in
 * the hour the autumn change repeats, the second pass when the first is
 * before the start: build 3's decision 45), and may be later than now (B17).
 * Without it the timer stops when Save is pressed. Then the comment ("What
 * work was done?"), and Delete (red, on the left), Cancel and Save.
 *
 * Save stops the timer (POST /api/timers/stop) and Delete discards it (POST
 * /api/timers/discard), each with its request id (spec B6): a retry of the
 * same request after a network error sends the lost request's id, so the
 * server counts both once; a changed request or any answer makes the next one
 * new. Success closes the dialog and notifies
 * "Entry saved" / "Entry deleted"; a refusal keeps it open with its message.
 * Cancel, Escape and the close button leave the timer running.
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
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { Icon } from "../shell/icons";
import { notify } from "../shell/notify";
import { endInstantOf, wallClockAt, type WallClock } from "../time/clock";
import { TrackerSection } from "./TrackerSection";
import { elapsedSince, TIMERS_KEY, useNow, useRequestId, type RunningTimer } from "./useTimers";
import { useTracker } from "./useTracker";

type RunningTimers = components["schemas"]["RunningTimers"];
type TimeView = components["schemas"]["TimeView"];

export const SAVED_TEXT = "Entry saved";
export const DELETED_TEXT = "Entry deleted";
export const COMMENT_PLACEHOLDER = "What work was done?";

/** Said under a custom stop time before the timer's start, with the start. */
export const BEFORE_START_TEXT = "The stop can't be before the timer's start";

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
    color: tokens.colorBrandForeground1,
    ":hover": { color: tokens.colorBrandForeground1 },
    ":hover:active": { color: tokens.colorBrandForeground1 },
  },
  stopLine: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    fontVariantNumeric: "tabular-nums",
  },
  stopFields: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalXS,
  },
  stopRow: {
    display: "flex",
    flexWrap: "wrap",
    gap: tokens.spacingHorizontalM,
  },
  date: { width: "160px" },
  time: { width: "120px" },
  invalid: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorPaletteRedForeground1,
  },
  actions: { width: "100%" },
  delete: {
    marginRight: "auto",
    color: tokens.colorPaletteRedForeground1,
    ":hover": { color: tokens.colorPaletteRedForeground1 },
    ":hover:active": { color: tokens.colorPaletteRedForeground1 },
  },
});

// ── Time on the user's clock ────────────────────────────────────────────────

/**
 * "Started 11:27", or with its day when that is not today (or today is not
 * known yet): "Started 2026-02-28 23:45".
 */
function startedText(startLocal: string, today: string | undefined): string {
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

/** Save: the stop, with the dialog's request id for it. */
function useStopTimer() {
  const queryClient = useQueryClient();
  const requestId = useRequestId();
  return useMutation({
    mutationFn: (values: StopValues) =>
      api.post("/api/timers/stop", {
        body: requestId.stamp("POST /api/timers/stop", {
          project_id: values.projectId,
          comment: values.comment.trim() ? values.comment : null,
          new_project_id: values.newProjectId ?? null,
          end_time: values.endTime ?? null,
          work_item_id: values.workItemId,
          store_to_tracker: values.storeToTracker,
        }),
      }),
    onSuccess: (_, values) => forgetTimer(queryClient, values.projectId),
    onSettled: (_, error) => {
      requestId.settle(error);
      return reload(queryClient);
    },
  });
}

/** Delete: the discard, with the dialog's request id for it. */
function useDiscardTimer() {
  const queryClient = useQueryClient();
  const requestId = useRequestId();
  return useMutation({
    mutationFn: (projectId: number) =>
      api.post("/api/timers/discard", {
        body: requestId.stamp("POST /api/timers/discard", { project_id: projectId }),
      }),
    onSuccess: (_, projectId) => forgetTimer(queryClient, projectId),
    onSettled: (_, error) => {
      requestId.settle(error);
      return reload(queryClient);
    },
  });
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
  const messageId = useId();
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

  const { tracker } = useTracker(timer.project_id);
  const stop = useStopTimer();
  const discard = useDiscardTimer();
  const busy = stop.isPending || discard.isPending;

  const failed = (failure: unknown) => {
    // A signed-out tab says so in its banner.
    setError(failure instanceof SignedOutError ? null : errorMessage(failure));
  };

  // The custom stop time counts once both its parts are set; else the timer stops now.
  const customEnd = custom && end.date && end.time ? end : undefined;
  // As moments, the stop read after the start as the server reads it (decision 45).
  const startMs = timer.start_epoch * 1000;
  const beforeStart =
    customEnd !== undefined &&
    zone !== undefined &&
    endInstantOf(customEnd, zone, startMs) < startMs;

  const save = () => {
    if (beforeStart) return;
    setError(null);
    const values: StopValues = {
      projectId: timer.project_id,
      comment,
      workItemId: tracker.workItemId,
      storeToTracker: tracker.store,
    };
    if (projectId !== timer.project_id) values.newProjectId = projectId;
    if (customEnd) values.endTime = `${customEnd.date}T${customEnd.time}`;
    stop.mutate(values, {
      onSuccess: (entry) => {
        notify(SAVED_TEXT, "success");
        if (entry.tracker) {
          notify(entry.tracker.message, entry.tracker.stored ? "success" : "error");
        }
        onClose();
      },
      onError: failed,
    });
  };

  const remove = () => {
    setError(null);
    discard.mutate(timer.project_id, {
      onSuccess: () => {
        notify(DELETED_TEXT, "warning");
        onClose();
      },
      onError: failed,
    });
  };

  const toggleMoving = () => {
    if (moving) setProjectId(timer.project_id); // hidden, the select moves nothing
    setMoving(!moving);
  };

  // The stop time is on the user's clock: nothing to show until their zone is known.
  const zoneKnown = wallClockAt(0, zone) !== undefined;
  const toggleCustom = () => {
    if (!custom) {
      const nowThere = wallClockAt(Date.now(), zone);
      if (!nowThere) return;
      setEnd(nowThere); // now, on the user's clock
    }
    setCustom(!custom);
  };

  const today = wallClockAt(now * 1000, zone)?.date;
  const title = `${projectName} – ${timer.customer_name}`;
  const stopText = !customEnd
    ? "Stop: now"
    : customEnd.date === today
      ? `Stop: ${customEnd.time}`
      : `Stop: ${customEnd.date} ${customEnd.time}`;
  const invalid = beforeStart ? { "aria-invalid": true, "aria-describedby": messageId } : {};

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
              <span>{stopText}</span>
              <Button
                appearance="subtle"
                size="small"
                className={mergeClasses(styles.toggle, custom && styles.toggleOn)}
                icon={<Icon name="clock" size={18} />}
                aria-label="Set a custom stop time"
                title="Set a custom stop time (defaults to when you save)"
                aria-pressed={custom}
                disabled={!zoneKnown}
                onClick={toggleCustom}
              />
            </div>
            {custom && (
              <div className={styles.stopFields}>
                <div className={styles.stopRow}>
                  <Field label="Stop date">
                    <Input
                      type="date"
                      className={styles.date}
                      value={end.date}
                      min={timer.start_local.slice(0, 10)}
                      onChange={(_, data) => setEnd({ ...end, date: data.value })}
                      {...invalid}
                    />
                  </Field>
                  <Field label="Stop time">
                    <Input
                      type="time"
                      className={styles.time}
                      value={end.time}
                      onChange={(_, data) => setEnd({ ...end, time: data.value })}
                      {...invalid}
                    />
                  </Field>
                </div>
                {beforeStart && (
                  <div id={messageId} role="alert" className={styles.invalid}>
                    {BEFORE_START_TEXT} ({timer.start_local.slice(0, 16)})
                  </div>
                )}
              </div>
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
            <Button appearance="primary" disabled={busy || beforeStart} onClick={save}>
              Save
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
