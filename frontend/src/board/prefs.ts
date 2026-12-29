/**
 * The Board's choices remembered in this browser, per user (spec
 * next-ui-build-7 D9; decision 56's Q12), as Reports' customers are
 * (reports/useReport.ts): localStorage `worktimer.board.<name>.<user_key>`,
 * one key per choice, each a JSON value:
 *
 * - `tab`: the tab's key (GET /api/board's);
 * - `combined`: Combined;
 * - `level`: the combined board's level;
 * - `done`: Incl. done;
 * - `view`: the view last shown, `board` or `hierarchy`.
 *
 * The type and the search are not remembered: a tab opens on its preferred
 * type, the page with no search. Reading keeps only a value of its kind, so a
 * damaged one, or blocked storage, reads as nothing remembered. A remembered
 * tab or level the board no longer has falls back (tabToShow, levelToShow).
 */
import type { BoardView } from "./types";

/** The remembered choices' keys, `<this>.<name>.<user_key>`. */
export const PREFS_KEY = "worktimer.board";

/** The combined board's level when none is remembered: the working level, as NiceGUI's. */
export const WORKING_LEVEL = "Working items";

/** What the Board remembers for a user. */
export interface BoardPrefs {
  /** The tab's key; null for none remembered (the first tab). */
  tab: string | null;
  combined: boolean;
  /** The combined board's level; null for none remembered (the working level). */
  level: string | null;
  /** Incl. done (it applies with a search only). */
  done: boolean;
  view: BoardView;
}

export type PrefName = keyof BoardPrefs;

/** Nothing remembered: the first tab, not Combined, the working level, the Board view. */
export const NO_PREFS: BoardPrefs = {
  tab: null,
  combined: false,
  level: null,
  done: false,
  view: "board",
};

/** The localStorage key of the user's choice `name`. */
export function prefKey(name: PrefName, userKey: number): string {
  return `${PREFS_KEY}.${name}.${userKey}`;
}

/** The stored value of `name`, parsed; undefined for none, not JSON, or blocked storage. */
function stored(name: PrefName, userKey: number): unknown {
  try {
    const raw = window.localStorage.getItem(prefKey(name, userKey));
    return raw === null ? undefined : JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function flag(value: unknown): boolean {
  return value === true;
}

function view(value: unknown): BoardView {
  return value === "hierarchy" ? "hierarchy" : "board";
}

/** The user's remembered choices, anything unusable read as not remembered. */
export function readPrefs(userKey: number): BoardPrefs {
  return {
    tab: text(stored("tab", userKey)),
    combined: flag(stored("combined", userKey)),
    level: text(stored("level", userKey)),
    done: flag(stored("done", userKey)),
    view: view(stored("view", userKey)),
  };
}

/** Remembers the user's choice `name` in this browser. */
export function rememberPref<K extends PrefName>(
  userKey: number,
  name: K,
  value: BoardPrefs[K],
): void {
  try {
    window.localStorage.setItem(prefKey(name, userKey), JSON.stringify(value));
  } catch {
    // storage blocked: this page keeps the choice
  }
}

/** The tab to show: the one `key` names while the tabs have it, else the first; null with none. */
export function tabToShow<T extends { key: string }>(
  tabs: readonly T[],
  key: string | null,
): T | null {
  return tabs.find((tab) => tab.key === key) ?? tabs[0] ?? null;
}

/**
 * The combined board's level to show: `level` while the board has it, else
 * the working level, else the first; null with none (not ready yet).
 */
export function levelToShow(levels: readonly string[], level: string | null): string | null {
  if (level !== null && levels.includes(level)) return level;
  return levels.includes(WORKING_LEVEL) ? WORKING_LEVEL : (levels[0] ?? null);
}
