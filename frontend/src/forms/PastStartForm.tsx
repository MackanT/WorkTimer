/**
 * Start from past time (spec next-ui-build-2, ticket 07; decisions 30 and 34;
 * the mockup's Drawer mode, 440 px), from a project row's ⋮ menu: its title
 * over "<project> – <customer>" with the customer's dot; a Date and a Time on
 * the user's clock (C4), at first now there, from their zone (/api/me), never
 * the browser's. Start begins the project's timer then, as if the project had
 * been ticked at that time.
 *
 * Start stays disabled until the user's zone is known, while the project's
 * timer already runs ("A timer already runs on <project>. Stop it first.",
 * from the running timers the rail shows), while the date or the time is not
 * complete, and while the time is more than 2 minutes ahead of now (the
 * server's check, made here before sending; the time is read as the server
 * reads it, an hour a clock change skips or repeats included: in the hour the
 * autumn change repeats, the later of its two times up to 2 minutes ahead of
 * now, decision 47).
 *
 * Start (POST /api/timers/start's start_time) sends the time as the user's
 * clock reads it, with a request id (C2): a retry after a network error sends
 * the lost request's. Then the running timers and the cards load again, so
 * the row is ticked and the timer ticks in the rail from its real start; it
 * notifies "Timer started on <project> from <time>" (with the day when it is
 * not today) and closes. A refusal keeps the form open with its message.
 */
import {
  Button,
  Field,
  Input,
  makeStyles,
  MessageBar,
  MessageBarBody,
  tokens,
} from "@fluentui/react-components";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { notify } from "../shell/notify";
import {
  isTooFarAhead,
  startInstantOf,
  todayIn,
  wallClockAt,
  type WallClock,
} from "../time/clock";
import { rangeLabel } from "../time/format";
import { TIMERS_KEY, useNow, useProjectTimer, useRequestId } from "../timers/useTimers";
import { FormDrawer } from "./FormDrawer";

type TimeCustomer = components["schemas"]["TimeCustomer"];
type TimeProject = components["schemas"]["TimeProject"];

export const PAST_START_TITLE = "Start from past time";
export const PAST_START_INTRO = "The timer runs as if you had ticked the project then.";
export const PICK_TIME_TEXT = "Pick a date and a time.";
export const IN_THE_FUTURE_TEXT = "That is in the future. Pick a time up to now.";

/** Said, with Start disabled, while the project's timer runs. */
function alreadyRunsText(project: string): string {
  return `A timer already runs on ${project}. Stop it first.`;
}

/** The notification: "Timer started on Build from 09:15", with the day when not today. */
function startedText(project: string, start: WallClock, today: string): string {
  const day = start.date === today ? "" : `, ${rangeLabel({ start: start.date, end: start.date })}`;
  return `Timer started on ${project} from ${start.time}${day}`;
}

const NO_TIME: WallClock = { date: "", time: "" };

const useStyles = makeStyles({
  form: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalL,
  },
  intro: { color: tokens.colorNeutralForeground2 },
  fields: {
    display: "flex",
    flexWrap: "wrap",
    gap: "10px 12px",
  },
  date: { width: "156px" },
  time: { width: "120px" },
  problem: {
    marginTop: `calc(-1 * ${tokens.spacingVerticalS})`,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorPaletteRedForeground1,
  },
});

/** What Start sends: the project and the start on the user's clock, YYYY-MM-DDTHH:MM. */
interface PastStart {
  projectId: number;
  startTime: string;
}

/** Start: the timer, with the form's request id; then the timers and the cards load again. */
function useStartFromPast() {
  const queryClient = useQueryClient();
  const requestId = useRequestId();
  return useMutation({
    mutationFn: (values: PastStart) =>
      api.post("/api/timers/start", {
        body: requestId.stamp("POST /api/timers/start", {
          project_id: values.projectId,
          start_time: values.startTime,
        }),
      }),
    onSettled: (_, error) => {
      requestId.settle(error);
      // Also after a refusal: a timer another tab started shows here then.
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: TIMERS_KEY }),
        queryClient.invalidateQueries({ queryKey: ["time"] }),
      ]);
    },
  });
}

export interface PastStartFormProps {
  /** The customer of the project. */
  customer: TimeCustomer;
  /** The project whose timer starts. */
  project: TimeProject;
  onClose: () => void;
  /** Opened from another form: its back arrow returns there. */
  onBack?: () => void;
}

export function PastStartForm({ customer, project, onClose, onBack }: PastStartFormProps) {
  const styles = useStyles();
  const formId = useId();
  const problemId = useId();
  const me = useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => api.get("/api/me", { signal }),
  });
  const zone = me.data?.timezone;
  // Ticks every second, so a time a little ahead becomes one to start from.
  const now = useNow() * 1000;

  // Now when the form opened, on the user's clock once their zone is known.
  const [opened] = useState(() => Date.now());
  const defaults = wallClockAt(opened, zone);
  const [edited, setEdited] = useState<Partial<WallClock>>({});
  const start: WallClock = { ...NO_TIME, ...defaults, ...edited };
  const [error, setError] = useState<string | null>(null);

  const running = useProjectTimer(project.id) !== undefined;
  const startTimer = useStartFromPast();
  const busy = startTimer.isPending;

  // As the server reads it at now: in the autumn's repeated hour, the later pass up to now.
  const instant = zone === undefined ? NaN : startInstantOf(start, zone, now);
  // Nothing to say of the time until the user's zone is known: Start waits for it.
  const timeProblem =
    zone === undefined
      ? null
      : Number.isNaN(instant)
        ? PICK_TIME_TEXT
        : isTooFarAhead(instant, now)
          ? IN_THE_FUTURE_TEXT
          : null;
  const problem = running ? alreadyRunsText(project.name) : timeProblem;
  const canStart = zone !== undefined && problem === null && !busy;
  const dirty = (Object.keys(edited) as (keyof WallClock)[]).some(
    (key) => edited[key] !== (defaults ?? NO_TIME)[key],
  );

  const submit = () => {
    // The 2-minute check once more at this moment, before sending: the time
    // read then. The wall time is what is sent: the server reads it the same way.
    const at = Date.now();
    if (!canStart || zone === undefined || isTooFarAhead(startInstantOf(start, zone, at), at)) {
      return;
    }
    setError(null);
    startTimer.mutate(
      { projectId: project.id, startTime: `${start.date}T${start.time}` },
      {
        onSuccess: () => {
          notify(startedText(project.name, start, todayIn(zone)), "success");
          onClose();
        },
        // A signed-out tab says so in its banner.
        onError: (failure) =>
          setError(failure instanceof SignedOutError ? null : errorMessage(failure)),
      },
    );
  };

  const loadError =
    me.isError && !(me.error instanceof SignedOutError) ? errorMessage(me.error) : null;
  const invalid =
    !running && timeProblem ? { "aria-invalid": true, "aria-describedby": problemId } : {};
  const input = (label: string, type: "date" | "time", key: keyof WallClock, className: string) => (
    <Field label={label}>
      <Input
        type={type}
        className={className}
        value={start[key]}
        disabled={busy}
        onChange={(_, data) => setEdited((old) => ({ ...old, [key]: data.value }))}
        {...invalid}
      />
    </Field>
  );

  return (
    <FormDrawer
      title={PAST_START_TITLE}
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
          <Button appearance="primary" type="submit" form={formId} disabled={!canStart}>
            Start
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
        <div className={styles.intro}>{PAST_START_INTRO}</div>
        <div className={styles.fields}>
          {input("Date", "date", "date", styles.date)}
          {input("Time", "time", "time", styles.time)}
        </div>
        {problem && (
          <div id={problemId} role="alert" className={styles.problem}>
            {problem}
          </div>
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
