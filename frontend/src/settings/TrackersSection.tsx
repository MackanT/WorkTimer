/**
 * Settings › Trackers (spec next-ui-build-5 D12, ticket 07; the mockup), three
 * cards below the title and description SettingsPage.tsx shows:
 *
 * - **Tracker connections:** the user's trackers as Manage trackers lists
 *   them (TrackersList.tsx's TrackerRows: one component in both places), in
 *   the card instead of a drawer. A row opens its tracker drawer and "Add
 *   tracker" an empty one, in the shell's FormHost through a FormOpener,
 *   opened from no other form: no back arrow, and closing it, saved or not,
 *   returns to the section. A saved tracker shows in the list (the form loads
 *   the trackers again).
 * - **Sync:** GET /api/tracker/sync (D7). Ready, the last sync and the last
 *   full sync, in the user's zone ("Today, 15:40", "Monday 21 December,
 *   09:12"), with Sync now and Full sync; "Connecting to your trackers…"
 *   while they connect; "Could not connect to your trackers. Check their
 *   tokens under Settings › Trackers." with Try again when their last start
 *   did not connect (`not_connected`, spec next-ui-build-7 D17's Q31); and
 *   "No customer uses a tracker yet." without one; both buttons disabled
 *   then, and while a sync runs, whoever started it.
 *   The one started here (POST /api/tracker/sync, which answers at once)
 *   reads "Syncing…" or "Syncing everything…" until a status says nothing
 *   runs, and its outcome is then a notification, an error one when it did
 *   not finish: the `last_result` with the id the start's answer gave it
 *   (`result_id`; ticket 17: two results can end in the same second, so
 *   their times cannot tell them apart). None, or another id (the server
 *   restarted, or a later sync's), ends it quietly. A refusal's message (409:
 *   one runs already, or the trackers still connect) is one too. The server
 *   counts a sync as running from its start on, so only a status it gave
 *   before the start says nothing runs: the status fetches in flight are
 *   cancelled when the start is sent and again when its answer comes, so
 *   none of those lands after it and ends the sync early (ticket 18; rather
 *   than waiting for a status with its result's id, which a restarted
 *   server, counting from 1 again, might never give). The status
 *   is asked for every 2 s while a sync runs, while the trackers connect,
 *   and while they could not (once the server's pause after that start is
 *   over the next ask connects them again), so the card moves on by itself;
 *   it is asked for again when a tracker is saved or deleted, which restarts
 *   the connection.
 *   Try again (spec next-ui-build-7 D17's Q35, ticket 32) is POST
 *   /api/tracker/connect: the server ends its pause after the start that
 *   did not connect and starts the trackers again at once, so a fixed token
 *   or network need not wait for the pause to end. Its answer, the status
 *   (then "Connecting to your trackers…"), is the card's from then on, the
 *   status fetches in flight cancelled as for a sync started; the polls then
 *   bring the times, or the message again. A failure is a notification, and
 *   the status is asked for again.
 * - **Work item settings:** they move here with the Board; until then "Open
 *   the old Settings" loads NiceGUI's Settings on its Trackers tab.
 */
import {
  Button,
  makeStyles,
  mergeClasses,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { api, ApiError, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { isSignedOut, SignedOutError } from "../api/session";
import { FormOpener, type OpenForm } from "../forms/FormHost";
import { ADD_TRACKER, TrackerRows } from "../forms/TrackersList";
import { Icon } from "../shell/icons";
import { notify } from "../shell/notify";
import { todayIn } from "../time/clock";

type SyncResult = components["schemas"]["SyncResult"];

export const CONNECTIONS_TITLE = "Tracker connections";
export const CONNECTIONS_NOTE = "The same list and drawer as Manage trackers on a customer's form.";

export const SYNC_TITLE = "Sync";
export const SYNC_INTRO =
  "Sync now gets the latest changes from your trackers. " +
  "Full sync fetches every work item again, and takes longer.";
export const LAST_SYNC = "Last sync";
export const LAST_FULL_SYNC = "Last full sync";
/** A sync of that kind has not ended since the trackers connected. */
export const NONE_SINCE = "None since your trackers connected";
export const SYNC_NOW = "Sync now";
export const FULL_SYNC = "Full sync";
export const SYNCING = "Syncing…";
export const SYNCING_ALL = "Syncing everything…";
export const CONNECTING = "Connecting to your trackers…";
export const COULD_NOT_CONNECT =
  "Could not connect to your trackers. Check their tokens under Settings › Trackers.";
export const TRY_AGAIN = "Try again";
export const NO_TRACKER_CUSTOMERS = "No customer uses a tracker yet.";

export const WORK_ITEMS_TITLE = "Work item settings";
export const WORK_ITEMS_TEXT =
  "Form defaults, description templates, contacts, assignees and tags move here " +
  "with the Board. Until then they're in the old Settings.";
/** NiceGUI's Settings, on its Trackers tab (src/pages/settings.py's `tab`). */
export const OLD_TRACKER_SETTINGS = "/settings?tab=devops";
export const OPEN_OLD_SETTINGS = "Open the old Settings";

/** How often the sync status is asked for while a sync runs, the trackers connect or could not. */
export const SYNC_POLL_MS = 2000;

/**
 * The sync status's query. Under "trackers": a tracker saved or deleted loads
 * ["trackers"] again and every query below it (TrackerForm), so this one too,
 * as the write restarts the user's tracker connection.
 */
const SYNC_KEY = ["trackers", "sync"] as const;

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/**
 * When a sync ended, from the API's ISO time in the user's zone: "Today,
 * 15:40" on their today (YYYY-MM-DD, "" while not known), else "Monday 21
 * December, 09:12", with the year when it is not today's year.
 */
function syncText(iso: string, today: string): string {
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  if (!parts) return iso;
  const [, year, month, day, hour, minute] = parts;
  const time = `${hour}:${minute}`;
  if (today === `${year}-${month}-${day}`) return `Today, ${time}`;
  const weekday = WEEKDAYS[new Date(Date.UTC(+year, +month - 1, +day)).getUTCDay()];
  const yearText = today.startsWith(`${year}-`) ? "" : ` ${year}`;
  return `${weekday} ${Number(day)} ${MONTHS[+month - 1]}${yearText}, ${time}`;
}

const useStyles = makeStyles({
  card: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalM,
    minWidth: 0,
    padding: "16px 18px",
    backgroundColor: tokens.colorNeutralBackground1,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
  },
  head: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "8px 12px",
  },
  heading: {
    margin: 0,
    fontSize: tokens.fontSizeBase400,
    lineHeight: tokens.lineHeightBase400,
    fontWeight: tokens.fontWeightSemibold,
  },
  headHeading: { flexGrow: 1 },
  intro: { margin: 0, color: tokens.colorNeutralForeground3 },
  text: { margin: 0, color: tokens.colorNeutralForeground2 },
  note: {
    margin: 0,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
  },
  times: {
    display: "grid",
    gridTemplateColumns: "max-content minmax(0, 1fr)",
    gap: "4px 16px",
    margin: 0,
  },
  term: { color: tokens.colorNeutralForeground3 },
  value: { margin: 0, minWidth: 0 },
  spinner: { justifyContent: "flex-start" },
  buttons: {
    display: "flex",
    flexWrap: "wrap",
    gap: "8px",
  },
  link: { alignSelf: "flex-start" },
});

export function TrackersSection() {
  return (
    <FormOpener>
      {(openForm) => (
        <>
          <Connections openForm={openForm} />
          <Sync />
          <WorkItems />
        </>
      )}
    </FormOpener>
  );
}

/** The tracker list, each row opening its tracker drawer; Add tracker an empty one. */
function Connections({ openForm }: { openForm: OpenForm }) {
  const styles = useStyles();
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className={styles.card}>
      <div className={styles.head}>
        <h3 id={headingId} className={mergeClasses(styles.heading, styles.headHeading)}>
          {CONNECTIONS_TITLE}
        </h3>
        <Button appearance="outline" onClick={() => openForm({ kind: "tracker" })}>
          {ADD_TRACKER}
        </Button>
      </div>
      <TrackerRows onOpen={(tracker) => openForm({ kind: "tracker", tracker })} />
      <p className={styles.note}>{CONNECTIONS_NOTE}</p>
    </section>
  );
}

/** A Sync now or Full sync started here, until a status says nothing runs. */
interface Started {
  full: boolean;
  /** The id its result gets, from the start's answer: its own `last_result` has it. */
  resultId: number;
}

/** How the one started here ended: its result, or none when the server no longer has it. */
interface Finished {
  result: SyncResult | null;
}

function Sync() {
  const styles = useStyles();
  const headingId = useId();
  const queryClient = useQueryClient();
  const me = useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => api.get("/api/me", { signal }),
  });
  const status = useQuery({
    queryKey: SYNC_KEY,
    queryFn: ({ signal }) => api.get("/api/tracker/sync", { signal }),
    refetchInterval: (query) => {
      const data = query.state.data;
      const moving =
        data !== undefined &&
        (data.running || data.state === "connecting" || data.state === "not_connected");
      return moving && !isSignedOut() ? SYNC_POLL_MS : false;
    },
  });
  const [started, setStarted] = useState<Started | null>(null);
  const [finished, setFinished] = useState<Finished | null>(null);
  const start = useMutation({
    mutationFn: ({ full }: { full: boolean }) => api.post("/api/tracker/sync", { body: { full } }),
    // A status asked for before the start must not answer after it.
    onMutate: () => queryClient.cancelQueries({ queryKey: SYNC_KEY }),
    // Nor one asked for while it was on its way (a focus or remount refetch):
    // the server may have answered that before it took the start. Then its
    // answer: from then on the status is the start's or a later one.
    onSuccess: async (answer, { full }) => {
      await queryClient.cancelQueries({ queryKey: SYNC_KEY });
      queryClient.setQueryData(SYNC_KEY, answer);
      setStarted({ full, resultId: answer.result_id });
    },
    onError: (error) => {
      // A signed-out tab says so in its banner.
      if (error instanceof SignedOutError) return;
      const refused = error instanceof ApiError && error.status === 409;
      notify(errorMessage(error), refused ? "warning" : "error");
      void queryClient.invalidateQueries({ queryKey: SYNC_KEY });
    },
  });
  // Try again: the trackers started again at once, its answer the status.
  const connect = useMutation({
    mutationFn: () => api.post("/api/tracker/connect"),
    // A status asked for before it, or while it was on its way, would say
    // not_connected after it.
    onMutate: () => queryClient.cancelQueries({ queryKey: SYNC_KEY }),
    onSuccess: async (answer) => {
      await queryClient.cancelQueries({ queryKey: SYNC_KEY });
      queryClient.setQueryData(SYNC_KEY, answer);
    },
    onError: (error) => {
      if (error instanceof SignedOutError) return;
      notify(errorMessage(error), "error");
      void queryClient.invalidateQueries({ queryKey: SYNC_KEY });
    },
  });

  const data = status.data;
  const result = data?.last_result ?? null;
  // The one started here has ended once a status says nothing runs (its start's
  // answer, or a later one): its outcome is the result with its id.
  if (started && data && !data.running) {
    const own = result !== null && result.id === started.resultId;
    setStarted(null);
    setFinished({ result: own ? result : null });
  }
  useEffect(() => {
    const ended = finished?.result;
    if (ended) notify(ended.message, ended.ok ? "success" : "error");
  }, [finished]);

  const today = todayIn(me.data?.timezone);
  // Which one runs from here: the start asked for, then until it ends.
  const here = start.isPending ? start.variables.full : (started?.full ?? null);
  const ready = data?.state === "ready";
  const disabled = !ready || data.running || here !== null;
  const run = (full: boolean) => start.mutate({ full });
  const failure =
    status.isError && !(status.error instanceof SignedOutError) ? status.error : null;

  return (
    <section aria-labelledby={headingId} className={styles.card}>
      <h3 id={headingId} className={styles.heading}>
        {SYNC_TITLE}
      </h3>
      <p className={styles.intro}>{SYNC_INTRO}</p>
      {status.isPending && <Spinner size="tiny" label="Loading…" className={styles.spinner} />}
      {data?.state === "none" && <p className={styles.text}>{NO_TRACKER_CUSTOMERS}</p>}
      {data?.state === "connecting" && (
        <Spinner size="tiny" label={CONNECTING} className={styles.spinner} />
      )}
      {data?.state === "not_connected" && (
        <MessageBar intent="warning">
          <MessageBarBody>{COULD_NOT_CONNECT}</MessageBarBody>
          <MessageBarActions>
            <Button onClick={() => connect.mutate()}>{TRY_AGAIN}</Button>
          </MessageBarActions>
        </MessageBar>
      )}
      {ready && (
        <dl className={styles.times}>
          <dt className={styles.term}>{LAST_SYNC}</dt>
          <dd className={styles.value}>
            <SyncTime iso={data.last_sync} today={today} />
          </dd>
          <dt className={styles.term}>{LAST_FULL_SYNC}</dt>
          <dd className={styles.value}>
            <SyncTime iso={data.last_full_sync} today={today} />
          </dd>
        </dl>
      )}
      {failure && (
        <MessageBar intent="error">
          <MessageBarBody>{errorMessage(failure)}</MessageBarBody>
        </MessageBar>
      )}
      <div className={styles.buttons}>
        <Button appearance="primary" disabled={disabled} onClick={() => run(false)}>
          {here === false ? SYNCING : SYNC_NOW}
        </Button>
        <Button appearance="outline" disabled={disabled} onClick={() => run(true)}>
          {here === true ? SYNCING_ALL : FULL_SYNC}
        </Button>
      </div>
    </section>
  );
}

/** When a sync ended, or that none has since the trackers connected. */
function SyncTime({ iso, today }: { iso: string | null; today: string }) {
  if (iso === null) return <>{NONE_SINCE}</>;
  return <time dateTime={iso}>{syncText(iso, today)}</time>;
}

/** The work item settings stay in NiceGUI's Settings until the Board moves. */
function WorkItems() {
  const styles = useStyles();
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className={styles.card}>
      <h3 id={headingId} className={styles.heading}>
        {WORK_ITEMS_TITLE}
      </h3>
      <p className={styles.text}>{WORK_ITEMS_TEXT}</p>
      {/* A NiceGUI page: a plain link, so the browser loads it. */}
      <Button
        as="a"
        href={OLD_TRACKER_SETTINGS}
        appearance="outline"
        icon={<Icon name="external" size={16} />}
        iconPosition="after"
        className={styles.link}
      >
        {OPEN_OLD_SETTINGS}
      </Button>
    </section>
  );
}
