/**
 * The Time Tracker's numbers, dates and calendar (spec next-ui-build-1,
 * ticket 05).
 *
 * Numbers read as on the NiceGUI page (src/pages/time_tracking.py,
 * `format_value`): hours `f"{v:.2f} h"` ("3.75 h"), bonus `f"{v:,.0f} {currency}"`
 * ("1,250 SEK") in the customer's own currency, never summed across
 * currencies. Python rounds an exact half to the even number, so this does
 * too: a bonus of 1,250.50 is "1,250 SEK" on both pages.
 *
 * Dates are the API's `YYYY-MM-DD` days on the user's calendar, handled as
 * text, never as a Date in the browser's zone. The midnight refresh counts to
 * the next midnight in the user's zone (from /api/me), wherever the browser is.
 */

/** A day as the API gives it: `YYYY-MM-DD`. */
export type IsoDay = string;

export interface DayRange {
  start: IsoDay;
  end: IsoDay;
}

// ── Numbers ─────────────────────────────────────────────────────────────────

/** Rounds to a whole number, an exact half to the even one (Python's round). */
export function roundHalfEven(value: number): number {
  const floor = Math.floor(value);
  const rest = value - floor; // exact for any number a bonus can be
  if (rest > 0.5) return floor + 1;
  if (rest < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

/** "1250" → "1,250": groups of three digits, as Python's `,` format. */
function groupThousands(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Hours to two decimals: "3.75 h", "1234.50 h" (no grouping, as today). */
export function formatHours(hours: number): string {
  return `${hours.toFixed(2)} h`;
}

/** A bonus in whole units of its currency: "1,250 SEK". */
export function formatBonus(bonus: number, currency: string): string {
  const whole = roundHalfEven(bonus);
  const sign = whole < 0 ? "-" : "";
  return `${sign}${groupThousands(String(Math.abs(whole)))} ${currency}`;
}

/** A project's or a customer's value: its hours, or with Bonus on its bonus. */
export function formatValue(
  value: { hours: number; bonus: number },
  showBonus: boolean,
  currency: string,
): string {
  return showBonus ? formatBonus(value.bonus, currency) : formatHours(value.hours);
}

/** A customer's total: the sum of its projects' hours and bonus (one currency). */
export function customerTotal(projects: readonly { hours: number; bonus: number }[]): {
  hours: number;
  bonus: number;
} {
  let hours = 0;
  let bonus = 0;
  for (const project of projects) {
    hours += project.hours;
    bonus += project.bonus;
  }
  return { hours, bonus };
}

// ── Days ────────────────────────────────────────────────────────────────────

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

interface Day {
  year: number;
  month: number; // 1–12
  day: number;
}

function parseDay(text: IsoDay): Day | null {
  const match = ISO_DAY.exec(text);
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * A day someone picked: a real date in a sensible year. A date field gives
 * "0002-03-01" while its year is being typed; that is no range to show.
 */
export function isPickedDay(text: string): text is IsoDay {
  const day = parseDay(text);
  return day !== null && day.year >= 1900 && day.year <= 2999;
}

/**
 * The range shown in the toolbar: "1 Mar 2026" (a day), "23 Feb – 1 Mar 2026",
 * "1 – 31 Mar 2026" (a month), "2026" (a year), "2 Jun 2025 – 1 Mar 2026".
 */
export function rangeLabel(range: DayRange): string {
  const start = parseDay(range.start);
  const end = parseDay(range.end);
  if (!start || !end) return `${range.start} – ${range.end}`;
  const full = (d: Day) => `${d.day} ${MONTHS[d.month - 1]} ${d.year}`;
  if (range.start === range.end) return full(start);
  if (start.year === end.year) {
    if (start.month === 1 && start.day === 1 && end.month === 12 && end.day === 31) {
      return String(start.year);
    }
    if (
      start.month === end.month &&
      start.day === 1 &&
      end.day === daysInMonth(end.year, end.month)
    ) {
      return `1 – ${end.day} ${MONTHS[end.month - 1]} ${end.year}`;
    }
    return `${start.day} ${MONTHS[start.month - 1]} – ${full(end)}`;
  }
  return `${full(start)} – ${full(end)}`;
}

/**
 * The range after one of its ends was picked: the other end follows when the
 * pick passes it, so the start is never after the end.
 */
export function pickDay(range: DayRange | undefined, end: "start" | "end", day: IsoDay): DayRange {
  if (!range) return { start: day, end: day };
  if (end === "start") return { start: day, end: day > range.end ? day : range.end };
  return { start: day < range.start ? day : range.start, end: day };
}

// ── The user's midnight ─────────────────────────────────────────────────────

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const formatters = new Map<string, Intl.DateTimeFormat>();

function wallClock(zone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(zone, formatter);
  }
  return formatter;
}

/** The wall-clock time in `zone` at `instant` (ms), as if it were UTC (ms). */
function wallTime(instant: number, zone: string): number {
  const parts: Record<string, number> = {};
  for (const part of wallClock(zone).formatToParts(new Date(instant))) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

function localDay(instant: number, zone: string): number {
  return Math.floor(wallTime(instant, zone) / DAY_MS);
}

/**
 * The first instant of the next day in `zone` after `now`: its midnight, or
 * where a clock change skips midnight, the first time that day has.
 */
export function nextMidnight(now: Date, zone: string): Date {
  const instant = now.getTime();
  const today = localDay(instant, zone);
  const midnight = (today + 1) * DAY_MS; // the wall time to reach
  // The instant with that wall time: the offset, read twice around a change.
  let next = midnight - (wallTime(midnight, zone) - midnight);
  next = midnight - (wallTime(next, zone) - next);
  // A skipped midnight lands before the new day: move on to where it starts.
  while (localDay(next, zone) <= today) next += HOUR_MS;
  return new Date(next);
}

/** Milliseconds from `now` to the next midnight in `zone`. */
export function msUntilNextMidnight(now: Date, zone: string): number {
  return nextMidnight(now, zone).getTime() - now.getTime();
}
