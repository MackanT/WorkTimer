/**
 * The running timers and starting one (spec next-ui-build-1, ticket 06).
 *
 * `useRunningTimers()` is GET /api/timers, shared by the rail's list and the
 * project rows: every minute while signed in (the server decides which timers
 * are past the user's limit and which warnings are due), when the window gets
 * focus, and after a start; `fetchRunningTimers()` loads it again at once.
 * `useStartTimer()` starts a project's timer with a request id (spec B6), kept
 * by `useRequestId()`: a retry of the same request after one that got no
 * answer sends the same id, so it counts once, and any other request gets a
 * new one; then the timers and the Time Tracker load again.
 *
 * A timer ticks from its start, an instant (epoch seconds), on this device's
 * clock: `useNow()`, one clock for the page, and `formatElapsed()`.
 */
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useState, useSyncExternalStore } from "react";
import { api, ApiError, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { pollWhileSignedIn, SignedOutError } from "../api/session";
import { notify } from "../shell/notify";

export type RunningTimer = components["schemas"]["RunningTimer"];
export type TimerWarning = components["schemas"]["TimerWarning"];

export const TIMERS_KEY = ["timers"] as const;

/** The running timers load again this often (as NiceGUI's minute check). */
export const TIMERS_REFRESH_MS = 60_000;

const timersQuery = {
  queryKey: TIMERS_KEY,
  queryFn: ({ signal }: { signal: AbortSignal }) => api.get("/api/timers", { signal }),
};

/** The user's running timers (GET /api/timers): undefined until loaded, and after a failure. */
export function useRunningTimers() {
  return useQuery({
    ...timersQuery,
    select: (data) => data.timers,
    refetchInterval: pollWhileSignedIn(TIMERS_REFRESH_MS),
  });
}

/**
 * The running timers loaded again now, for every view of them; rejects at
 * once, without the queries' retries, when the request fails.
 */
export async function fetchRunningTimers(queryClient: QueryClient): Promise<RunningTimer[]> {
  const data = await queryClient.fetchQuery({ ...timersQuery, retry: false, staleTime: 0 });
  return data.timers;
}

/** The running timer of a project, if one runs. */
export function useProjectTimer(projectId: number): RunningTimer | undefined {
  const { data } = useRunningTimers();
  return data?.find((timer) => timer.project_id === projectId);
}

// ── Request ids ─────────────────────────────────────────────────────────────

/** A new request id (spec B6). */
export function newRequestId(): string {
  return crypto.randomUUID();
}

/**
 * Whether a request that ended with `error` got an answer: a success (no
 * error), or any HTTP status. Not a network error (status 0): that request
 * may or may not have reached the server.
 */
export function wasAnswered(error: unknown): boolean {
  return !(error instanceof ApiError && error.status === 0);
}

/**
 * One action's request id: the same for each try of the same request until
 * one gets an answer, a new one for any other request.
 *
 * A request is its kind, the method and the path with the item's id in it
 * ("POST /api/customers/3/enable"), and its JSON body without the id. The
 * server keeps an id's first answer whatever is sent with it again (spec B6):
 * another request with a lost one's id would get that answer and change
 * nothing.
 */
export interface RequestId {
  /**
   * `body` with the id to send it with: the last try's when that got no
   * answer and was this same request (`kind` and `body`), else a new one.
   */
  stamp: <B extends object>(kind: string, body: B) => B & { request_id: string };
  /** The try ended, with its error or none: an answer makes the next try's id new. */
  settle: (error: unknown) => void;
}

/**
 * One text for a request: its kind and its body, each object's keys sorted,
 * so two bodies with the same values read the same.
 */
function requestKey(kind: string, body: object): string {
  return JSON.stringify([kind, body], (_, value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : value,
  );
}

/** A request id kept across the tries of one action (spec B6), outside React. */
export function requestIdKeeper(): RequestId {
  // The last try's request and id, while it has no answer.
  let pending: { key: string; id: string } | null = null;
  return {
    stamp: (kind, body) => {
      const key = requestKey(kind, body);
      if (pending?.key !== key) pending = { key, id: newRequestId() };
      return { ...body, request_id: pending.id };
    },
    settle: (error) => {
      if (wasAnswered(error)) pending = null;
    },
  };
}

/**
 * The request id of one of a component's actions (a start, the dialog's Save,
 * its Delete): a retry of the same request after a network error sends the id
 * the lost request had, so the server counts the two once; another request,
 * or any try after an answer, gets a new id.
 */
export function useRequestId(): RequestId {
  const [keeper] = useState(requestIdKeeper);
  return keeper;
}

/**
 * Starts a project's timer, `mutate(projectId)`, with the row's request id.
 * Afterwards, also after a refusal (a timer another tab started), the timers
 * and the Time Tracker load again; a refusal shows its reason.
 */
export function useStartTimer() {
  const queryClient = useQueryClient();
  const requestId = useRequestId();
  return useMutation({
    mutationFn: (projectId: number) =>
      api.post("/api/timers/start", {
        body: requestId.stamp("POST /api/timers/start", { project_id: projectId }),
      }),
    onError: (error) => {
      if (!(error instanceof SignedOutError)) notify(errorMessage(error), "error");
    },
    onSettled: (_, error) => {
      requestId.settle(error);
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: TIMERS_KEY }),
        queryClient.invalidateQueries({ queryKey: ["time"] }),
      ]);
    },
  });
}

// ── Ticking ─────────────────────────────────────────────────────────────────

// One clock for every ticking time on the page, so the same timer shows the
// same second in its row and in the rail. It runs while anything shows a time.
const TICK_MS = 1000;
let nowSeconds = Date.now() / 1000;
let ticker: ReturnType<typeof setInterval> | undefined;
const tickListeners = new Set<() => void>();

function subscribeTicks(listener: () => void): () => void {
  tickListeners.add(listener);
  if (ticker === undefined) {
    nowSeconds = Date.now() / 1000;
    ticker = setInterval(() => {
      nowSeconds = Date.now() / 1000;
      for (const tick of tickListeners) tick();
    }, TICK_MS);
  }
  return () => {
    tickListeners.delete(listener);
    if (tickListeners.size === 0 && ticker !== undefined) {
      clearInterval(ticker);
      ticker = undefined;
    }
  };
}

function currentSeconds(): number {
  return nowSeconds;
}

/** The time now in epoch seconds, from the page's one clock, ticking every second. */
export function useNow(): number {
  return useSyncExternalStore(subscribeTicks, currentSeconds, currentSeconds);
}

/**
 * A running time as "h:mm:ss": "0:04:09", "12:00:00", "27:03:05" (the hours
 * go on past a day). A start a little ahead of this device's clock reads 0:00:00.
 */
export function formatElapsed(seconds: number): string {
  const whole = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = whole % 60;
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}

/** How long a timer started at `startEpoch` has run at `now` (both epoch seconds), as h:mm:ss. */
export function elapsedSince(startEpoch: number, now: number): string {
  return formatElapsed(now - startEpoch);
}
