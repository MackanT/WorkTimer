/**
 * The running timers and starting one (spec next-ui-build-1, ticket 06).
 *
 * `useRunningTimers()` is GET /api/timers, shared by the rail's list and the
 * project rows: every minute while signed in (the server decides which timers
 * are past the user's limit and which warnings are due), when the window gets
 * focus, and after a start. `useStartTimer()` starts a project's timer with a
 * request id made at the click (spec B6), so a repeat of the same click counts
 * once; then the timers and the Time Tracker load again.
 *
 * A timer ticks from its start, an instant (epoch seconds), on this device's
 * clock: `useNow()`, one clock for the page, and `formatElapsed()`.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { pollWhileSignedIn, SignedOutError } from "../api/session";
import { notify } from "../shell/notify";

export type RunningTimer = components["schemas"]["RunningTimer"];
export type TimerWarning = components["schemas"]["TimerWarning"];

export const TIMERS_KEY = ["timers"] as const;

/** The running timers load again this often (as NiceGUI's minute check). */
export const TIMERS_REFRESH_MS = 60_000;

/** The user's running timers (GET /api/timers): undefined until loaded, and after a failure. */
export function useRunningTimers() {
  return useQuery({
    queryKey: TIMERS_KEY,
    queryFn: ({ signal }) => api.get("/api/timers", { signal }),
    select: (data) => data.timers,
    refetchInterval: pollWhileSignedIn(TIMERS_REFRESH_MS),
  });
}

/** The running timer of a project, if one runs. */
export function useProjectTimer(projectId: number): RunningTimer | undefined {
  const { data } = useRunningTimers();
  return data?.find((timer) => timer.project_id === projectId);
}

/** A new request id for one click (spec B6). */
export function newRequestId(): string {
  return crypto.randomUUID();
}

export interface StartRequest {
  projectId: number;
  /** Made at the click: a retry of the same click sends the same id. */
  requestId: string;
}

/**
 * Starts a project's timer. Afterwards, also after a refusal (a timer another
 * tab started), the timers and the Time Tracker load again; a refusal shows
 * its reason.
 */
export function useStartTimer() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ projectId, requestId }: StartRequest) =>
      api.post("/api/timers/start", { body: { project_id: projectId, request_id: requestId } }),
    onError: (error) => {
      if (!(error instanceof SignedOutError)) notify(errorMessage(error), "error");
    },
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: TIMERS_KEY }),
        queryClient.invalidateQueries({ queryKey: ["time"] }),
      ]),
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
