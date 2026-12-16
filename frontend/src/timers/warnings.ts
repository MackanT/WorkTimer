/**
 * The running timers' warnings, each shown once (spec next-ui-build-1 B5).
 *
 * The API gives every warning due for each running timer (past the user's
 * limit, running since yesterday), each with an id ("long:42",
 * "yesterday:42"). This browser shows each id once, as a sticky notification,
 * and remembers the ids it has shown in localStorage, as NiceGUI remembers
 * them per browser: a reload or another tab does not show them again. The
 * ids of timers no longer running are dropped, as NiceGUI drops them. When the
 * storage is blocked, this page remembers them for as long as it is open.
 */
import { useEffect } from "react";
import { notify } from "../shell/notify";
import type { RunningTimer, TimerWarning } from "./useTimers";

export const WARNED_KEY = "worktimer.timers.warned";

/** The ids shown before, while storage is blocked. */
let unstored: string[] = [];

/** The warning ids this browser has shown. */
export function readWarned(): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(WARNED_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return unstored;
  }
}

function writeWarned(ids: string[]): void {
  unstored = ids;
  try {
    window.localStorage.setItem(WARNED_KEY, JSON.stringify(ids));
  } catch {
    // storage blocked: `unstored` keeps them for this page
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
 * Shows each warning of the running timers once, as a sticky notification.
 * Nothing while the timers are not known (loading, or a failed request):
 * the ids remembered stay.
 */
export function useTimerWarnings(timers: readonly RunningTimer[] | undefined): void {
  useEffect(() => {
    if (!timers) return;
    const before = readWarned();
    const { due, warned } = checkWarnings(timers, before);
    if (warned.join("\n") !== [...before].sort().join("\n")) writeWarned(warned);
    for (const warning of due) notify(warning.message, "warning", { sticky: true });
  }, [timers]);
}

/** Forget every warning shown: for tests only. */
export function resetWarned(): void {
  unstored = [];
  try {
    window.localStorage.removeItem(WARNED_KEY);
  } catch {
    // storage blocked
  }
}
