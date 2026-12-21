/**
 * The running timers' warnings, each shown once (spec next-ui-build-1 B5).
 *
 * The API gives every warning due for each running timer (past the user's
 * limit, running since yesterday), each with an id ("long:42",
 * "yesterday:42"). This browser shows each id once, as a sticky notification,
 * and remembers the ids it has shown in localStorage, as NiceGUI remembers
 * them per browser: a reload or another tab does not show them again. The
 * list is the user's own (its key ends with their `user_key` from /api/me),
 * as NiceGUI keys every browser preference by user: two people on one
 * browser are each warned. Until /api/me answers nothing is checked or
 * stored. The ids of timers no longer running are dropped, as NiceGUI drops
 * them. When the storage is blocked, this page remembers them for as long as
 * it is open.
 *
 * 6.5.0 kept one list for everyone on the browser, under the bare
 * `worktimer.timers.warned`: it is deleted on load (decision 44), and the
 * per-user lists are left as they are.
 */
import { useEffect } from "react";
import { notify } from "../shell/notify";
import type { RunningTimer, TimerWarning } from "./useTimers";

/**
 * The start of each user's key: `worktimer.timers.warned.<user_key>`. Bare,
 * it was 6.5.0's one key for every user of the browser.
 */
export const WARNED_KEY = "worktimer.timers.warned";

/** The localStorage key of the warning ids shown to the user. */
export function warnedKey(userKey: number): string {
  return `${WARNED_KEY}.${userKey}`;
}

/** The ids shown before, by key, while storage is blocked. */
const unstored = new Map<string, string[]>();

/** The warning ids this browser has shown the user. */
export function readWarned(userKey: number): string[] {
  const key = warnedKey(userKey);
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(key) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return unstored.get(key) ?? [];
  }
}

function writeWarned(userKey: number, ids: string[]): void {
  const key = warnedKey(userKey);
  unstored.set(key, ids);
  try {
    window.localStorage.setItem(key, JSON.stringify(ids));
  } catch {
    // storage blocked: `unstored` keeps them for this page
  }
}

/** Deletes 6.5.0's key, the bare WARNED_KEY; the per-user keys stay. */
export function forgetOldWarned(): void {
  try {
    window.localStorage.removeItem(WARNED_KEY);
  } catch {
    // storage blocked: nothing to delete
  }
}

export interface WarningCheck {
  /** The warnings to show now: not shown before. */
  due: TimerWarning[];
  /** The ids to remember: those shown before or now, of timers still running. */
  warned: string[];
}

/** Which warnings to show now and which ids to remember (as src/timers.py decides it). */
export function checkWarnings(
  timers: readonly RunningTimer[],
  warned: readonly string[],
): WarningCheck {
  const shown = new Set(warned);
  const running = new Set(timers.map((timer) => String(timer.id)));
  const due: TimerWarning[] = [];
  const keep = new Set(warned.filter((id) => running.has(id.slice(id.lastIndexOf(":") + 1))));
  for (const timer of timers) {
    for (const warning of timer.warnings) {
      if (shown.has(warning.id)) continue;
      due.push(warning);
      shown.add(warning.id);
      keep.add(warning.id);
    }
  }
  return { due, warned: [...keep].sort() };
}

/**
 * Shows each warning of the running timers once to the user (`userKey`, from
 * /api/me), as a sticky notification. Nothing while the user or the timers
 * are not known (loading, or a failed request): the ids remembered stay.
 * On load it deletes 6.5.0's key (forgetOldWarned).
 */
export function useTimerWarnings(
  timers: readonly RunningTimer[] | undefined,
  userKey: number | undefined,
): void {
  useEffect(forgetOldWarned, []);
  useEffect(() => {
    if (!timers || userKey === undefined) return;
    const before = readWarned(userKey);
    const { due, warned } = checkWarnings(timers, before);
    if (warned.join("\n") !== [...before].sort().join("\n")) writeWarned(userKey, warned);
    for (const warning of due) notify(warning.message, "warning", { sticky: true });
  }, [timers, userKey]);
}

/** Forget every warning shown, every user's: for tests only. */
export function resetWarned(): void {
  unstored.clear();
  try {
    const keys = Array.from({ length: window.localStorage.length }, (_, i) =>
      window.localStorage.key(i),
    );
    for (const key of keys) {
      if (key === WARNED_KEY || key?.startsWith(`${WARNED_KEY}.`)) {
        window.localStorage.removeItem(key);
      }
    }
  } catch {
    // storage blocked
  }
}
