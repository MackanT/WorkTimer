/**
 * The Reports page's numbers, days and labels (spec next-ui-build-4 D2, D6
 * and D8; the mockup's wording).
 *
 * Numbers read as NiceGUI's Reports formats them (src/pages/reports.py):
 * Python's format, digits grouped by three ("1,234.5") and an exact half
 * rounded to the even digit, so both pages show the same figure for the same
 * hours or amount. Money is shown in whole units of its currency, never summed
 * across currencies.
 *
 * Days are the API's `YYYY-MM-DD` days on the user's calendar, worked on as
 * day numbers counted in UTC, never as a Date in the browser's zone: the
 * labels and the stepping (useReport.ts) name the user's days wherever the
 * browser is.
 */
import type { components } from "../api/schema";
import type { IsoDay } from "../time/format";

export type ReportRange = components["schemas"]["ReportRange"];

/** What a report covers: a calendar period, or a custom range. */
export type PeriodKind = ReportRange["label"]["period"];

// ── Numbers ─────────────────────────────────────────────────────────────────

/** `digits` (decimal digits only) plus one in its last place: "199" → "200", "99" → "100". */
function plusOne(digits: string): string {
  const out = digits.split("");
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i] !== "9") {
      out[i] = String(Number(out[i]) + 1);
      return out.join("");
    }
    out[i] = "0";
  }
  return `1${out.join("")}`;
}

/**
 * `value` with `decimals` decimals, as Python's `f"{value:,.{decimals}f}"`
 * ("1,234.50"); without grouping as `f"{value:.{decimals}f}"` ("1234.50"),
 * the CSV's numbers.
 *
 * Python rounds the number's exact binary value, an exact half to the even
 * digit: 2.675 (2.67499999… in binary) gives "2.67", 0.125 (exact) "0.12".
 * Intl rounds the shortest decimal ("2.675" → "2.68") and toFixed a half up
 * ("0.13"), so the digits here come from the exact value: toFixed(100) writes
 * out a number below 1e21 in full.
 */
export function formatNumber(value: number, decimals: number, grouping = true): string {
  if (!Number.isFinite(value) || Math.abs(value) >= 1e21) return String(value);
  const [whole, fraction] = Math.abs(value).toFixed(100).split(".");
  let digits = whole + fraction.slice(0, decimals);
  const rest = fraction.slice(decimals);
  const half = rest[0] === "5" && !/[1-9]/.test(rest.slice(1));
  const odd = Number(digits[digits.length - 1]) % 2 === 1;
  if (rest[0] > "5" || (rest[0] === "5" && (!half || odd))) digits = plusOne(digits);
  const integer = digits.slice(0, digits.length - decimals).replace(/^0+(?=\d)/, "");
  const grouped = grouping ? integer.replace(/\B(?=(\d{3})+(?!\d))/g, ",") : integer;
  const sign = value < 0 ? "-" : "";
  return decimals > 0 ? `${sign}${grouped}.${digits.slice(-decimals)}` : `${sign}${grouped}`;
}

/** Hours as the breakdown shows them: two decimals, "1,234.50". */
export function hoursText(hours: number): string {
  return formatNumber(hours, 2);
}

/** An amount in whole units of its currency: "12,500 SEK". */
export function moneyText(amount: number, currency: string): string {
  return `${formatNumber(amount, 0)} ${currency}`;
}

/**
 * A tile's change against the comparison range: "▲ 12 % vs prev", "▼ 100 %
 * vs prev" (NiceGUI's arrow and rounding); null without a delta.
 */
export function deltaText(delta: number | null): string | null {
  if (delta === null) return null;
  return `${delta >= 0 ? "▲" : "▼"} ${formatNumber(Math.abs(delta), 0)} % vs prev`;
}

/**
 * Whether the range has a target: a target of 0 hours is none (spec
 * next-ui-build-5 D4). A time setting of 0 gives it, and so does a range
 * without workdays.
 */
export function hasTarget(targetHours: number): boolean {
  return targetHours > 0;
}

/** What Of target reads without a target (D4). */
export const NO_TARGET = "No target";

/** The hours as a percent of the target; null without a target (D4). */
export function targetPercent(hours: number, targetHours: number): number | null {
  return hasTarget(targetHours) ? (hours / targetHours) * 100 : null;
}

/** How far the hours are from the target: "3.5 h ahead", "12.0 h behind". */
export function paceText(hours: number, targetHours: number): string {
  const gap = hours - targetHours;
  return `${formatNumber(Math.abs(gap), 1)} h ${gap >= 0 ? "ahead" : "behind"}`;
}

// ── Days ────────────────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_NAMES = [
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

/** A day's number: days since 1970-01-01. */
export function dayNumber(day: IsoDay): number {
  const match = ISO_DAY.exec(day);
  if (!match) throw new Error(`Not a day: ${day}`);
  const [year, month, date] = match.slice(1).map(Number);
  return Math.round(Date.UTC(year, month - 1, date) / DAY_MS);
}

/** The day with number `n`. */
export function dayOf(n: number): IsoDay {
  return new Date(n * DAY_MS).toISOString().slice(0, 10);
}

/** The day `days` after `day` (before it when negative). */
export function addDays(day: IsoDay, days: number): IsoDay {
  return dayOf(dayNumber(day) + days);
}

/** How many days `start` to `end` cover, both counted. */
export function dayCount(start: IsoDay, end: IsoDay): number {
  return dayNumber(end) - dayNumber(start) + 1;
}

/**
 * The weekday of day number `n`: Monday 0 to Sunday 6 (1970-01-01 was a
 * Thursday). `%` keeps the sign of a day before 1970, so the remainder is
 * taken twice to keep it 0–6. The labels here, the charts' (series.ts) and
 * the week's Monday (useReport.ts) all use this one.
 */
export function weekday(n: number): number {
  return (((n + 3) % 7) + 7) % 7;
}

/** The ISO week number of a day: the week's Thursday decides its year. */
export function isoWeek(day: IsoDay): number {
  const n = dayNumber(day);
  const thursday = n - weekday(n) + 3;
  const year = new Date(thursday * DAY_MS).getUTCFullYear();
  const firstOfYear = Math.round(Date.UTC(year, 0, 1) / DAY_MS);
  return 1 + Math.floor((thursday - firstOfYear) / 7);
}

interface Parts {
  year: number;
  /** 0–11. */
  month: number;
  date: number;
  weekday: number;
}

function parts(day: IsoDay): Parts {
  const n = dayNumber(day);
  const at = new Date(n * DAY_MS);
  return {
    year: at.getUTCFullYear(),
    month: at.getUTCMonth(),
    date: at.getUTCDate(),
    weekday: weekday(n),
  };
}

/** "21 Dec", or "21 Dec 2026" with the year. */
function short(day: IsoDay, withYear: boolean): string {
  const p = parts(day);
  return `${p.date} ${MONTHS[p.month]}${withYear ? ` ${p.year}` : ""}`;
}

/**
 * What the toolbar names a range by, as the mockup words it: "Mon 21 Dec 2026
 * · today", "Week 52 · 21 Dec – today", "Week 51 · 14 Dec – 20 Dec 2026",
 * "December 2026 · to date", "November 2026", "2026 · to date", "2025", and a
 * custom range "1 Nov 2026 – 21 Dec 2026". A current period runs to today;
 * a past one is whole.
 */
export function rangeLabel(range: ReportRange): string {
  const { start, end, current } = range;
  const first = parts(range.label.first_day);
  switch (range.label.period) {
    case "day":
      return `${WEEKDAYS[first.weekday]} ${short(start, true)}${current ? " · today" : ""}`;
    case "week":
      return `Week ${isoWeek(start)} · ${short(start, false)} – ${
        current ? "today" : short(end, true)
      }`;
    case "month":
      return `${MONTH_NAMES[first.month]} ${first.year}${current ? " · to date" : ""}`;
    case "year":
      return `${first.year}${current ? " · to date" : ""}`;
    case "custom":
      return `${short(start, true)} – ${short(end, true)}`;
  }
}

/** What ‹ and › step by: "day", "week", "month", "year", or a custom "range". */
export function periodName(period: PeriodKind): string {
  return period === "custom" ? "range" : period;
}
