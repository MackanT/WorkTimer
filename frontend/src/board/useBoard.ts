/**
 * The Board page's state (spec next-ui-build-7 D9; decision 56's Q11, Q12,
 * Q18, Q19): the tabs, the filters the toolbar sets and both views read, the
 * sync line, and how the page stays current.
 *
 * - **The tabs:** GET /api/board (TABS_KEY), with the trackers' state.
 * - **Try again** (useTryAgain, the not-connected notice's `retry`): POST
 *   /api/tracker/connect, which ends the server's pause after the start that
 *   did not connect and starts the trackers again at once (spec
 *   next-ui-build-7 D17's Q35, ticket 32). Its answer, the status (then
 *   `connecting`), becomes the sync status's, and the page follows it as any
 *   check: the tabs load again as the state changed ("Connecting…"), and the
 *   5 s checks bring the board, or the message again.
 * - **The filters** (useBoard), the views' BoardFilters:
 *   - a tab opens on its preferred type; changing tab keeps the type if the
 *     new tab has it, else takes its preferred type;
 *   - the tab, Combined, the level and Incl. done are remembered per user
 *     (prefs.ts), a remembered tab that is gone falling back to the first and
 *     a level to the working level;
 *   - the search reaches the filters 250 ms after the last key, trimmed, and
 *     Incl. done only with a search;
 *   - Combined is the Board view's: the Hierarchy is one tab's tree, the
 *     remembered tab's, Combined or not.
 * - **Staying current** (useSyncStatus): GET /api/tracker/sync, Settings ›
 *   Trackers' key, every 30 s, and every 5 s while a sync runs or the
 *   trackers connect (the first sync follows the connection), or could not
 *   connect (`not_connected`: once the server's pause after the start that
 *   failed is over, the next check connects them again). The board's
 *   data (BOARD_KEY) loads again when last_sync, last_full_sync or the state
 *   changed, or a sync ended, whichever app ran it, and when the browser tab
 *   is shown again. Nothing is asked while the tab is hidden (TanStack
 *   Query's interval waits for it to be shown, and so does ours), nor once
 *   signed out.
 * - **Sync now** (useSyncNow): POST /api/tracker/sync, incremental, as
 *   Settings › Trackers' (TrackersSection.tsx): busy from the click until a
 *   status says nothing runs, its result then a notification (an error one
 *   when it did not finish), a refusal (409) a warning. Any sync running,
 *   whoever started it, makes it busy too.
 */
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { isSignedOut, SignedOutError } from "../api/session";
import { notify } from "../shell/notify";
import { BOARD_KEY, invalidateBoard, SYNC_STATUS_KEY, TABS_KEY } from "./boardKeys";
import {
  levelToShow,
  NO_PREFS,
  readPrefs,
  rememberPref,
  tabToShow,
  type BoardPrefs,
  type PrefName,
} from "./prefs";
import type { BoardFilters, BoardView } from "./types";

export type BoardTabs = components["schemas"]["BoardTabs"];
export type BoardTab = components["schemas"]["BoardTab"];
export type SyncStatus = components["schemas"]["SyncStatus"];
type SyncResult = components["schemas"]["SyncResult"];

/** How often the sync status is asked for. */
export const SYNC_CHECK_MS = 30_000;
/** How often while a sync runs, or the trackers connect or could not. */
export const SYNC_RUNNING_CHECK_MS = 5_000;
/** How long the search waits after the last key. */
export const SEARCH_DELAY_MS = 250;

// ── Staying current ─────────────────────────────────────────────────────────

/** The trackers are on their way: connecting, or not connected until the next try. */
const ON_THE_WAY: readonly SyncStatus["state"][] = ["connecting", "not_connected"];

/**
 * The sync status's next check after `status`: 5 s while a sync runs, the
 * trackers connect or they could not connect (the next check after the
 * server's pause connects them again), else 30 s; none while the browser
 * tab is hidden or the session has ended.
 */
export function syncCheckInterval(status: SyncStatus | undefined): number | false {
  if (isSignedOut() || document.visibilityState === "hidden") return false;
  const moving = status !== undefined && (status.running || ON_THE_WAY.includes(status.state));
  return moving ? SYNC_RUNNING_CHECK_MS : SYNC_CHECK_MS;
}

/**
 * Whether the board shown with `before` is out of date with `now`: the
 * trackers' state changed, a sync's time did (in either app), or a sync ended.
 */
export function boardOutdated(before: SyncStatus, now: SyncStatus): boolean {
  return (
    before.state !== now.state ||
    before.last_sync !== now.last_sync ||
    before.last_full_sync !== now.last_full_sync ||
    (before.running && !now.running)
  );
}

/**
 * GET /api/tracker/sync, checked every 30 s (5 s while something moves), and
 * the board loaded again when that says it is out of date and when the
 * browser tab is shown again.
 */
export function useSyncStatus(): UseQueryResult<SyncStatus> {
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: SYNC_STATUS_KEY,
    queryFn: ({ signal }) => api.get("/api/tracker/sync", { signal }),
    refetchInterval: (query) => syncCheckInterval(query.state.data),
  });

  // Each new answer against the one before (structural sharing keeps an
  // unchanged answer the same object, so this runs on changes only).
  const data = status.data;
  const seen = useRef<SyncStatus | undefined>(undefined);
  useEffect(() => {
    if (data === undefined) return;
    const before = seen.current;
    seen.current = data;
    if (before !== undefined && boardOutdated(before, data)) void invalidateBoard(queryClient);
  }, [data, queryClient]);

  // Shown again: what it shows may have changed meanwhile. A fetch already on
  // its way (TanStack Query's own, on focus) is not asked again.
  useEffect(() => {
    const shown = () => {
      if (document.visibilityState !== "visible" || isSignedOut()) return;
      const once = { cancelRefetch: false };
      void queryClient.invalidateQueries({ queryKey: SYNC_STATUS_KEY }, once);
      void queryClient.invalidateQueries({ queryKey: BOARD_KEY }, once);
    };
    document.addEventListener("visibilitychange", shown);
    return () => document.removeEventListener("visibilitychange", shown);
  }, [queryClient]);

  return status;
}

/** Sync now's state and its start. */
export interface SyncNow {
  /** A sync runs: the one started here, from the click on, or any other. */
  busy: boolean;
  /** Sync now can start: the trackers are ready and no sync runs. */
  ready: boolean;
  start: () => void;
}

/** Sync now (incremental), its outcome notified once a status says it has ended. */
export function useSyncNow(status: SyncStatus | undefined): SyncNow {
  const queryClient = useQueryClient();
  // The id the started sync's result gets, until a status says nothing runs.
  const [started, setStarted] = useState<number | null>(null);
  const [ended, setEnded] = useState<{ result: SyncResult | null } | null>(null);
  const start = useMutation({
    mutationFn: () => api.post("/api/tracker/sync", { body: { full: false } }),
    // A status asked for before the start, or while it was on its way, must
    // not land after it and end it early (TrackersSection.tsx says why).
    onMutate: () => queryClient.cancelQueries({ queryKey: SYNC_STATUS_KEY }),
    onSuccess: async (answer) => {
      await queryClient.cancelQueries({ queryKey: SYNC_STATUS_KEY });
      queryClient.setQueryData(SYNC_STATUS_KEY, answer);
      setStarted(answer.result_id);
    },
    onError: (error) => {
      // A signed-out tab says so in its banner.
      if (error instanceof SignedOutError) return;
      const refused = error instanceof ApiError && error.status === 409;
      notify(errorMessage(error), refused ? "warning" : "error");
      void queryClient.invalidateQueries({ queryKey: SYNC_STATUS_KEY });
    },
  });

  // Ended once a status says nothing runs: its outcome is the result with its
  // id (none: the server restarted meanwhile, or a later sync's is kept).
  if (started !== null && status !== undefined && !status.running) {
    const result = status.last_result;
    setStarted(null);
    setEnded({ result: result !== null && result.id === started ? result : null });
  }
  useEffect(() => {
    const result = ended?.result;
    if (result) notify(result.message, result.ok ? "success" : "error");
  }, [ended]);

  const busy = start.isPending || started !== null || (status?.running ?? false);
  return { busy, ready: status?.state === "ready" && !busy, start: () => start.mutate() };
}

/**
 * Try again: POST /api/tracker/connect starts the trackers again at once, and
 * its answer is the sync status from then on. A status asked for before it,
 * or while it was on its way, would land after it with `not_connected`: those
 * are cancelled, as Sync now's are. A failure is notified, and the status and
 * the tabs are asked for again.
 */
export function useTryAgain(): () => void {
  const queryClient = useQueryClient();
  const connect = useMutation({
    mutationFn: () => api.post("/api/tracker/connect"),
    onMutate: () => queryClient.cancelQueries({ queryKey: SYNC_STATUS_KEY }),
    onSuccess: async (answer) => {
      await queryClient.cancelQueries({ queryKey: SYNC_STATUS_KEY });
      queryClient.setQueryData(SYNC_STATUS_KEY, answer);
    },
    onError: (error) => {
      // A signed-out tab says so in its banner.
      if (error instanceof SignedOutError) return;
      notify(errorMessage(error), "error");
      void queryClient.invalidateQueries({ queryKey: SYNC_STATUS_KEY });
      void queryClient.invalidateQueries({ queryKey: TABS_KEY });
    },
  });
  return () => connect.mutate();
}

// ── The tabs and the filters ────────────────────────────────────────────────

/** GET /api/board: the trackers' state, the tabs and the combined board's levels. */
export function useBoardTabs(): UseQueryResult<BoardTabs> {
  return useQuery({
    queryKey: TABS_KEY,
    queryFn: ({ signal }) => api.get("/api/board", { signal }),
  });
}

/** `value`, once it has stayed the same for `ms`. */
export function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/** `type` on `tab` when it has it, else the tab's preferred type. */
export function typeOn(tab: BoardTab, type: string | null): string {
  return type !== null && tab.types.includes(type) ? type : tab.preferred_type;
}

/** What the user chose on this page, over what is remembered. */
interface Chosen {
  tab?: string;
  type?: string;
  combined?: boolean;
  level?: string;
  done?: boolean;
}

export interface Board {
  /** GET /api/board: the trackers' state, the tabs and the levels. */
  tabs: UseQueryResult<BoardTabs>;
  /** The page waits for the tabs, or for the user (whose choices are remembered). */
  loading: boolean;
  /** GET /api/tracker/sync's last answer. */
  status: SyncStatus | undefined;
  sync: SyncNow;
  /** Try again: the trackers started again at once (useTryAgain). */
  retry: () => void;
  /** The tab shown (the Hierarchy's, and the Board's unless Combined); null with none. */
  tab: BoardTab | null;
  /** What the views show. */
  filters: BoardFilters;
  /** The search as typed. */
  search: string;
  /** Incl. done, ticked or not (it applies with a search only). */
  inclDone: boolean;
  /** Combined, ticked or not (it applies in the Board view only). */
  combined: boolean;
  chooseTab: (key: string) => void;
  chooseType: (type: string) => void;
  chooseLevel: (level: string) => void;
  setSearch: (text: string) => void;
  setInclDone: (on: boolean) => void;
  setCombined: (on: boolean) => void;
}

/** The Board page's state in `view`. */
export function useBoard(view: BoardView): Board {
  const queryClient = useQueryClient();
  const me = useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => api.get("/api/me", { signal }),
  });
  const userKey = me.data?.user_key;
  // Without the user nothing remembered can be read: the page waits for them,
  // unless /api/me failed, when it shows the first tab.
  const userKnown = userKey !== undefined || me.isError;
  const tabs = useBoardTabs();
  const status = useSyncStatus();
  const sync = useSyncNow(status.data);
  const retry = useTryAgain();

  // The tabs asked for before the status said they changed: their state then
  // says other than the status's (connected meanwhile, or the first sync
  // ended), so they are asked for again. Never in a loop: this runs only when
  // an answer changes.
  const board = tabs.data;
  const latest = status.data;
  useEffect(() => {
    if (board === undefined || latest === undefined) return;
    if (board.state !== latest.state || (board.syncing && !latest.running)) {
      void queryClient.invalidateQueries({ queryKey: TABS_KEY }, { cancelRefetch: false });
    }
  }, [board, latest, queryClient]);

  const stored = useMemo(
    () => (userKey === undefined ? NO_PREFS : readPrefs(userKey)),
    [userKey],
  );
  const [chosen, setChosen] = useState<Chosen>({});
  const [search, setSearch] = useState("");
  const q = useDebounced(search.trim(), SEARCH_DELAY_MS);

  const list = useMemo(() => board?.tabs ?? [], [board]);
  const tab = userKnown ? tabToShow(list, chosen.tab ?? stored.tab) : null;
  const type = tab === null ? null : typeOn(tab, chosen.type ?? null);
  const level = levelToShow(board?.combined_levels ?? [], chosen.level ?? stored.level);
  const combined = chosen.combined ?? stored.combined;
  const inclDone = chosen.done ?? stored.done;
  const tabKey = tab?.key ?? null;
  const filters = useMemo<BoardFilters>(
    () => ({
      tab: tabKey,
      type,
      combined: view === "board" && combined,
      level,
      q,
      done: q !== "" && inclDone,
    }),
    [tabKey, type, view, combined, level, q, inclDone],
  );

  const remember = <K extends PrefName>(name: K, value: BoardPrefs[K]) => {
    if (userKey !== undefined) rememberPref(userKey, name, value);
  };

  return {
    tabs,
    loading: tabs.isPending || !userKnown,
    status: status.data,
    sync,
    retry,
    tab,
    filters,
    search,
    inclDone,
    combined,
    chooseTab: (key) => {
      const next = list.find((candidate) => candidate.key === key);
      if (next === undefined) return;
      setChosen((before) => ({ ...before, tab: key, type: typeOn(next, type) }));
      remember("tab", key);
    },
    chooseType: (next) => setChosen((before) => ({ ...before, type: next })),
    chooseLevel: (next) => {
      setChosen((before) => ({ ...before, level: next }));
      remember("level", next);
    },
    setSearch,
    setInclDone: (on) => {
      setChosen((before) => ({ ...before, done: on }));
      remember("done", on);
    },
    setCombined: (on) => {
      setChosen((before) => ({ ...before, combined: on }));
      remember("combined", on);
    },
  };
}
