/**
 * The Log section's lines (spec next-ui-build-5 D8, D13; ticket 08; the
 * mockup), without the UI: what the page keeps of GET /api/log's answers,
 * what Clear and the filters leave of it, the texts around it and the file
 * Download saves. LogSection.tsx polls and shows it.
 *
 * - **The lines:** the page asks with the newest seq it has (`after`) and
 *   merges the answer in by seq, oldest first, keeping at most MAX_LINES, as
 *   the server's buffer does.
 * - **A restart** (D8, amended; ticket 21): every answer carries the server's
 *   `boot`, an id it drew when it started, and the page keeps its last
 *   answer's. An answer with another `boot` comes from a server that
 *   restarted, whatever its `last`: its seqs count from 1 again, shared by
 *   every user, so they can pass the page's `after` before it asks. The page
 *   then starts again from 0, with nothing kept. An answer whose `last` is
 *   below the `after` asked with still counts as a restart too: within one
 *   process it never is, so the check costs nothing and keeps a server that
 *   sends no `boot` covered. The first answer, with no `boot` kept yet, is no
 *   restart.
 * - **Clear** marks the newest seq the page has: the lines up to it leave the
 *   view, those after it come in as before. The server's buffer is untouched.
 * - **The filters:** a level (All, Warnings and errors, Errors), one source of
 *   those the lines have, and a search over message and source, any case. The
 *   lines shown are the ones left, newest first.
 * - **Download** saves the lines shown, as shown (newest first), one a line:
 *   "time  level  source  message", the time in the user's zone as the API
 *   gives it, the level by its full name. The file is
 *   `worktimer_log_<YYYY-MM-DD>_<HHMM>.txt`, now on the user's clock.
 */
import type { components } from "../api/schema";
import { wallClockAt } from "../time/clock";

export type LogLine = components["schemas"]["LogLine"];
export type LogAnswer = components["schemas"]["LogLines"];

/** The section asks for new lines this often while it polls, in ms (D13). */
export const POLL_MS = 3_000;

/** The most lines the page keeps: the server keeps as many (D8). */
export const MAX_LINES = 2_000;

// ── The lines the page has ──────────────────────────────────────────────────

export interface LogState {
  /** The lines the page has, oldest first, at most MAX_LINES. */
  lines: LogLine[];
  /** The newest seq the page has: the next request's `after` (0: all). */
  after: number;
  /** Clear's mark: the lines up to this seq are out of the view; null before a Clear. */
  cleared: number | null;
  /** The `boot` of the last answer: the server's id while it runs; null before the first. */
  boot: string | null;
}

/** A page that has nothing yet. */
export const EMPTY_LOG: LogState = { lines: [], after: 0, cleared: null, boot: null };

/**
 * Whether the answer to a request with `asked` comes from a server that
 * restarted since the page's last answer (D8, amended): its `boot` is another
 * than the one the page keeps, or the newest seq it keeps is below `asked`.
 * The first answer is no restart.
 */
export function restarted(state: LogState, asked: number, answer: LogAnswer): boolean {
  return (state.boot !== null && answer.boot !== state.boot) || answer.last < asked;
}

/**
 * The page's lines with the answer to a request with `asked` merged in: the
 * lines newer than the page's newest, in seq order after the ones it has, the
 * oldest dropped past MAX_LINES, and the answer's `boot` kept. After a restart
 * the page starts again: nothing kept, `after` 0, no Clear mark (the old seqs
 * mean nothing now), and the new server's `boot`. The answer's own lines go
 * too: they are those after the old `after`, so the page asks again from 0.
 */
export function mergeLines(state: LogState, asked: number, answer: LogAnswer): LogState {
  if (restarted(state, asked, answer)) return { ...EMPTY_LOG, boot: answer.boot };
  const known = state.boot === answer.boot ? state : { ...state, boot: answer.boot };
  const newest = known.lines.length ? known.lines[known.lines.length - 1].seq : 0;
  const fresh = answer.lines.filter((line) => line.seq > newest).sort((a, b) => a.seq - b.seq);
  if (!fresh.length) return known;
  const lines = [...known.lines, ...fresh].slice(-MAX_LINES);
  return { ...known, lines, after: Math.max(known.after, lines[lines.length - 1].seq) };
}

/** The page after Clear: every line it has leaves the view; newer ones still come in. */
export function clearLog(state: LogState): LogState {
  return { ...state, cleared: state.after };
}

/** The lines Clear left in the view, oldest first. */
export function visibleLines(state: LogState): LogLine[] {
  const mark = state.cleared;
  return mark === null ? state.lines : state.lines.filter((line) => line.seq > mark);
}

// ── Levels ──────────────────────────────────────────────────────────────────

/** Python's levels by name; another name counts as INFO. */
const LEVEL_RANKS: Record<string, number> = {
  DEBUG: 10,
  INFO: 20,
  WARNING: 30,
  ERROR: 40,
  CRITICAL: 50,
};

const WARNING_RANK = 30;
const ERROR_RANK = 40;

function rank(level: string): number {
  return LEVEL_RANKS[level] ?? LEVEL_RANKS.INFO;
}

/**
 * How a line's level is coloured (D13): INFO grey, WARNING yellow, ERROR and
 * CRITICAL red, DEBUG dim.
 */
export type LevelTone = "debug" | "info" | "warning" | "error";

export function levelTone(level: string): LevelTone {
  const value = rank(level);
  if (value >= ERROR_RANK) return "error";
  if (value >= WARNING_RANK) return "warning";
  return value < LEVEL_RANKS.INFO ? "debug" : "info";
}

/** The mockup's short names, so the level column stays narrow; another level by its own name. */
const LEVEL_LABELS: Record<string, string> = { WARNING: "WARN", CRITICAL: "CRIT" };

/** A level as the lines show it: WARN, ERROR, INFO, DEBUG, CRIT. */
export function levelLabel(level: string): string {
  return LEVEL_LABELS[level] ?? level;
}

// ── The filters ─────────────────────────────────────────────────────────────

export type LevelChoice = "all" | "warnings" | "errors";

/** The level choice's buttons, in the mockup's order. */
export const LEVEL_CHOICES: readonly { value: LevelChoice; label: string }[] = [
  { value: "all", label: "All" },
  { value: "warnings", label: "Warnings and errors" },
  { value: "errors", label: "Errors" },
];

export interface LogFilter {
  level: LevelChoice;
  /** One source's lines alone; null for every source. */
  source: string | null;
  /** Text the message or the source holds, any case; blank for any. */
  search: string;
}

/** Every line. */
export const NO_FILTER: LogFilter = { level: "all", source: null, search: "" };

/** Whether the filter leaves any line out: a level, a source or a search is chosen. */
export function isFiltered(filter: LogFilter): boolean {
  return filter.level !== "all" || filter.source !== null || filter.search.trim() !== "";
}

function levelMatches(level: string, choice: LevelChoice): boolean {
  if (choice === "all") return true;
  return rank(level) >= (choice === "errors" ? ERROR_RANK : WARNING_RANK);
}

/** The lines `filter` leaves of `lines` (oldest first), newest first. */
export function shownLines(lines: readonly LogLine[], filter: LogFilter): LogLine[] {
  const search = filter.search.trim().toLowerCase();
  return lines
    .filter(
      (line) =>
        levelMatches(line.level, filter.level) &&
        (filter.source === null || line.source === filter.source) &&
        (!search || `${line.message} ${line.source}`.toLowerCase().includes(search)),
    )
    .reverse();
}

const collator = new Intl.Collator("en");

/**
 * The source select's choices: the sources `lines` have, A to Z, and the
 * chosen one even when no line has it any more (after a Clear).
 */
export function sourceChoices(lines: readonly LogLine[], chosen: string | null): string[] {
  const sources = new Set(lines.map((line) => line.source));
  if (chosen !== null) sources.add(chosen);
  return [...sources].sort(collator.compare);
}

// ── The texts ───────────────────────────────────────────────────────────────

const count = new Intl.NumberFormat("en-US");

/**
 * "Showing 3 of 12 lines, newest first. WorkTimer keeps your last 2,000 lines
 * while it runs.": the lines shown of those Clear left in the view.
 */
export function countText(shown: number, visible: number): string {
  return (
    `Showing ${count.format(shown)} of ${count.format(visible)} ` +
    `${visible === 1 ? "line" : "lines"}, newest first. ` +
    `WorkTimer keeps your last ${count.format(MAX_LINES)} lines while it runs.`
  );
}

export const NO_MATCH = "No lines match. Change the level, the source or the search.";
export const CLEARED = "Cleared. New lines show up here as they come.";
/** Nothing logged for the user yet (the mockup always has lines; its "Cleared" said otherwise). */
export const NO_LINES = "No lines yet. New lines show up here as they come.";

/** What the lines' place says when none is shown. */
export function emptyText(filter: LogFilter, state: LogState): string {
  if (isFiltered(filter)) return NO_MATCH;
  return state.cleared === null ? NO_LINES : CLEARED;
}

/** Clear's toast. */
export const CLEARED_NOTE = "The view is cleared. New lines keep coming.";

// ── Times ───────────────────────────────────────────────────────────────────

/** An ISO time's day and time on its own clock: the API's are in the user's zone. */
const ISO_TIME = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/;

/** A line's time as the lines show it, HH:MM:SS, in the user's zone. */
export function lineTime(line: LogLine): string {
  return ISO_TIME.exec(line.time)?.[2] ?? line.time;
}

/** A line's day and time as the file has them, YYYY-MM-DD HH:MM:SS, in the user's zone. */
export function lineStamp(line: LogLine): string {
  const match = ISO_TIME.exec(line.time);
  return match ? `${match[1]} ${match[2]}` : line.time;
}

// ── Download ────────────────────────────────────────────────────────────────

/** The longest level name: the file's level column is this wide. */
const LEVEL_WIDTH = "CRITICAL".length;

/**
 * The file Download saves: `lines` in the order given (the lines shown, newest
 * first), each "time  level  source  message" on a line of its own, the
 * columns padded to line up.
 */
export function downloadText(lines: readonly LogLine[]): string {
  const sourceWidth = Math.max(0, ...lines.map((line) => line.source.length));
  return lines
    .map(
      (line) =>
        `${lineStamp(line)}  ${line.level.padEnd(LEVEL_WIDTH)}  ` +
        `${line.source.padEnd(sourceWidth)}  ${line.message}\n`,
    )
    .join("");
}

/**
 * The file's name, `worktimer_log_<YYYY-MM-DD>_<HHMM>.txt`, at `now` (ms) on
 * the clock of `zone`, the user's; null while the zone is not known (never
 * this browser's own clock).
 */
export function downloadName(now: number, zone: string | undefined): string | null {
  const wall = wallClockAt(now, zone);
  if (!wall) return null;
  return `worktimer_log_${wall.date}_${wall.time.replace(":", "")}.txt`;
}
