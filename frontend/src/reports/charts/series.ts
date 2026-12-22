/**
 * What the time charts draw (spec next-ui-build-4 D4, D5 and D9; decision
 * 52; the mockup's `view()`), worked out from the report alone: pure
 * functions, tested with Vitest. HoursOverTime.tsx and CumulativeChart.tsx
 * turn them into ECharts' options.
 *
 * - The customers: the biggest at the bottom of a stack and first in the
 *   legend, each in its own colour (light grey without one). More than
 *   MAX_SERIES fold the smallest into "Other (N customers)", so a chart never
 *   draws more than eight series.
 * - Hours over time: the API's columns (`over_time`), per day, ISO week or
 *   month by the range's span. Day columns are the days with time; week and
 *   month columns every one of the range, empty ones too. Day columns get the
 *   7-day average (each column's mean with the six before it), week and month
 *   columns one flat line at the mean of the whole ones. Past
 *   MAX_STACKED_COLUMNS columns the chart is one area in one colour.
 * - Cumulative vs target: each customer's hours so far on each day with
 *   time, and the pace line: the target counted from the range's start to
 *   that day, rising on each workday (D4).
 *
 * Days are the API's `YYYY-MM-DD` days on the user's calendar, never a Date
 * in the browser's zone (format.ts).
 *
 * The end of the file holds what both charts share: their fill and grid, the
 * dashed lines' labels, and the tooltips' HTML (every text escaped).
 */
import type { components } from "../../api/schema";
import { AMBER, slate } from "../../theme";
import type { IsoDay } from "../../time/format";
import { dayNumber, formatNumber, isoWeek } from "../format";

type Report = components["schemas"]["Report"];

/** How Hours over time splits its range: per day, ISO week or month (D5). */
export type Step = Report["over_time"]["step"];

/** A customer without a colour of its own (52 Q28). */
export const NO_COLOR = "#cbd5e1";

/** "Other", the smallest customers folded together (52 Q30). */
export const OTHER_COLOR = "#94a3b8";

/** The most series a chart draws: past it, the smallest customers are "Other". */
export const MAX_SERIES = 8;

/** Past this many columns, Hours over time is one area in one colour (D9). */
export const MAX_STACKED_COLUMNS = 62;

/** The rolling average's window, in columns. */
const AVERAGE_COLUMNS = 7;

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

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

// ── Customers ───────────────────────────────────────────────────────────────

/** One series: a customer, or "Other" holding the smallest ones. */
export interface SeriesGroup {
  /** "customer-<id>", or "other". */
  key: string;
  name: string;
  /** #rrggbb. */
  color: string;
  /** The customers it holds: one, or Other's several. */
  ids: number[];
}

/** A customer's colour: its own (#rrggbb), else light grey. */
export function customerColor(color: string | null | undefined): string {
  return color && HEX_COLOR.test(color) ? color.toLowerCase() : NO_COLOR;
}

/** The range's hours per customer id, from its days. */
function customerHours(report: Report): Map<number, number> {
  const totals = new Map<number, number>();
  for (const day of report.days) {
    for (const [id, hours] of Object.entries(day.hours)) {
      totals.set(Number(id), (totals.get(Number(id)) ?? 0) + hours);
    }
  }
  return totals;
}

/**
 * The customers with time in the range, most hours first: the stacks'
 * order from the bottom and the legend's. Nine or more give the seven
 * biggest and "Other (N customers)" in OTHER_COLOR; eight or fewer, all.
 */
export function customerGroups(report: Report): SeriesGroup[] {
  const customers = new Map(report.customers.map((customer) => [customer.id, customer]));
  const names = new Map(report.breakdown.map((customer) => [customer.id, customer.name]));
  const nameOf = (id: number) => customers.get(id)?.name ?? names.get(id) ?? `Customer ${id}`;
  const ordered = [...customerHours(report)]
    .filter(([, hours]) => hours > 0)
    .sort(([a, aHours], [b, bHours]) => bHours - aHours || nameOf(a).localeCompare(nameOf(b)))
    .map(([id]): SeriesGroup => ({
      key: `customer-${id}`,
      name: nameOf(id),
      color: customerColor(customers.get(id)?.color),
      ids: [id],
    }));
  if (ordered.length <= MAX_SERIES) return ordered;
  const kept = ordered.slice(0, MAX_SERIES - 1);
  const rest = ordered.slice(MAX_SERIES - 1);
  return [
    ...kept,
    {
      key: "other",
      name: `Other (${rest.length} customers)`,
      color: OTHER_COLOR,
      ids: rest.flatMap((group) => group.ids),
    },
  ];
}

/** Each customer id's group, by its index in `groups`. */
function groupIndex(groups: SeriesGroup[]): Map<number, number> {
  const index = new Map<number, number>();
  groups.forEach((group, i) => group.ids.forEach((id) => index.set(id, i)));
  return index;
}

/** Hours per customer id as hours per group, in the groups' order. */
function groupHours(hours: Record<string, number>, index: Map<number, number>, count: number) {
  const values = new Array<number>(count).fill(0);
  for (const [id, value] of Object.entries(hours)) {
    const i = index.get(Number(id));
    if (i !== undefined) values[i] += value;
  }
  return values;
}

/**
 * The colour of a chart in one colour (Hours over time past
 * MAX_STACKED_COLUMNS columns): the one selected customer's own, else amber,
 * the app's brand (D9).
 */
export function singleColor(report: Report, selected: number[]): string {
  if (selected.length !== 1) return AMBER;
  const color = report.customers.find((customer) => customer.id === selected[0])?.color;
  return color && HEX_COLOR.test(color) ? color.toLowerCase() : AMBER;
}

// ── Days and labels ─────────────────────────────────────────────────────────

interface Parts {
  year: number;
  /** 0–11. */
  month: number;
  date: number;
  /** Monday 0 to Sunday 6. */
  weekday: number;
}

function parts(day: IsoDay): Parts {
  const n = dayNumber(day);
  const at = new Date(n * 86_400_000);
  return {
    year: at.getUTCFullYear(),
    month: at.getUTCMonth(),
    date: at.getUTCDate(),
    weekday: (n + 3) % 7, // 1970-01-01 was a Thursday
  };
}

/** "21 Dec", or "21 Dec 2026" with the year. */
function shortDay(day: IsoDay, withYear = false): string {
  const p = parts(day);
  return `${p.date} ${MONTHS[p.month]}${withYear ? ` ${p.year}` : ""}`;
}

/** "Mon 21 Dec 2026": a day in a tooltip. */
export function dayTitle(day: IsoDay): string {
  return `${WEEKDAYS[parts(day).weekday]} ${shortDay(day, true)}`;
}

/** Hours with one decimal, as the charts show them: "6.5 h", "1,234.0 h". */
export function hoursLabel(hours: number): string {
  return `${formatNumber(hours, 1)} h`;
}

/** A setting's number without trailing zeros: 8 → "8", 7.5 → "7.5". */
function plainNumber(value: number): string {
  return formatNumber(value, 2).replace(/\.?0+$/, "");
}

/**
 * Which of `count` axis labels to show: `wanted` spread evenly, the first
 * and the last among them (the mockup's: 7 on a desktop, 3 on a phone).
 */
export function tickIndices(count: number, wanted: number): number[] {
  const shown = Math.min(wanted, count);
  const indices: number[] = [];
  for (let j = 0; j < shown; j++) {
    const i = shown === 1 ? 0 : Math.round((j * (count - 1)) / (shown - 1));
    if (!indices.includes(i)) indices.push(i);
  }
  return indices;
}

// ── Hours over time ─────────────────────────────────────────────────────────

/** One column of Hours over time. */
export interface Column {
  start: IsoDay;
  end: IsoDay;
  /** A full week or month inside the range that ended before today (D5). */
  whole: boolean;
  /** Hours per group, in the groups' order. */
  hours: number[];
  total: number;
  /** The axis's label: "21 Dec", "W51", "Dec" ("Dec 26" when the range spans years). */
  label: string;
  /** The tooltip's: "Mon 21 Dec 2026", "Week 51 · 14 Dec – 20 Dec 2026", "December 2026". */
  title: string;
}

/** The dashed average: per column (days), or one flat line (weeks, months). */
export type Average =
  { kind: "rolling"; values: number[] } | { kind: "flat"; value: number; leftOut: number };

export interface OverTimeSeries {
  step: Step;
  groups: SeriesGroup[];
  columns: Column[];
  /** Columns split by customer; false past MAX_STACKED_COLUMNS: one area in one colour. */
  stacked: boolean;
  /** Null with fewer than two columns, or week / month columns without a whole one. */
  average: Average | null;
  /** The average in the tooltip: "7-day avg", "Average week", "Average month". */
  averageName: string;
  /** The dashed line's label at the right: "7-day avg 6.5 h", "Average month 140.0 h". */
  averageLabel: string | null;
  /** "Hours per day · dashed: 7-day average", what the card says beside its title. */
  subtitle: string;
}

/** The average at column `index`, or null without one. */
export function averageAt(average: Average | null, index: number): number | null {
  if (!average) return null;
  return average.kind === "rolling" ? (average.values[index] ?? null) : average.value;
}

function columnLabels(
  step: Step,
  start: IsoDay,
  end: IsoDay,
  range: Report["range"],
): Pick<Column, "label" | "title"> {
  if (step === "day") return { label: shortDay(start), title: dayTitle(start) };
  if (step === "week") {
    return {
      label: `W${isoWeek(start)}`,
      title: `Week ${isoWeek(start)} · ${shortDay(start)} – ${shortDay(end, true)}`,
    };
  }
  const p = parts(start);
  const years = parts(range.start).year !== parts(range.end).year;
  return {
    label: `${MONTHS[p.month]}${years ? ` ${String(p.year).slice(2)}` : ""}`,
    title: `${MONTH_NAMES[p.month]} ${p.year}`,
  };
}

/** Hours over time's columns, averages and subtitle (D5, D9). */
export function overTime(report: Report): OverTimeSeries {
  const { step } = report.over_time;
  const groups = customerGroups(report);
  const index = groupIndex(groups);
  const all = report.over_time.buckets.map((bucket): Column => {
    const hours = groupHours(bucket.hours, index, groups.length);
    return {
      start: bucket.start,
      end: bucket.end,
      whole: bucket.whole,
      hours,
      total: hours.reduce((sum, value) => sum + value, 0),
      ...columnLabels(step, bucket.start, bucket.end, report.range),
    };
  });
  // The API lists every day of the range; the chart draws the days with time.
  const columns = step === "day" ? all.filter((column) => column.total > 0) : all;
  const totals = columns.map((column) => column.total);
  const unit = step === "week" ? "week" : "month";

  let average: Average | null = null;
  if (columns.length >= 2 && step === "day") {
    average = {
      kind: "rolling",
      values: totals.map((_, i) => {
        const window = totals.slice(Math.max(0, i - AVERAGE_COLUMNS + 1), i + 1);
        return window.reduce((sum, value) => sum + value, 0) / window.length;
      }),
    };
  } else if (columns.length >= 2) {
    const wholes = columns.filter((column) => column.whole).map((column) => column.total);
    if (wholes.length > 0) {
      average = {
        kind: "flat",
        value: wholes.reduce((sum, value) => sum + value, 0) / wholes.length,
        leftOut: columns.length - wholes.length,
      };
    }
  }

  const averageName = step === "day" ? "7-day avg" : `Average ${unit}`;
  let averageLabel: string | null = null;
  if (average) {
    const value = averageAt(average, columns.length - 1) ?? 0;
    averageLabel = `${averageName} ${hoursLabel(value)}`;
  }

  let subtitle: string;
  if (step === "day") {
    subtitle = `Hours per day${average ? " · dashed: 7-day average" : ""}`;
  } else {
    subtitle = `Hours per ${unit}`;
    if (average?.kind === "flat") {
      subtitle += ` · dashed: the average whole ${unit}`;
      const left = average.leftOut;
      if (left > 0) subtitle += ` (${left} part-filled ${unit}${left > 1 ? "s" : ""} left out)`;
    }
  }

  return {
    step,
    groups,
    columns,
    stacked: columns.length <= MAX_STACKED_COLUMNS,
    average,
    averageName,
    averageLabel,
    subtitle,
  };
}

// ── Cumulative vs target ────────────────────────────────────────────────────

/** A day with time on Cumulative vs target. */
export interface CumulativePoint {
  date: IsoDay;
  /** The axis's label: "21 Dec". */
  label: string;
  /** The tooltip's: "Mon 21 Dec 2026". */
  title: string;
  /** Hours so far per group, in the groups' order. */
  hours: number[];
  total: number;
  /** The pace line: the target from the range's start to this day (D4). */
  target: number;
}

export interface CumulativeSeries {
  groups: SeriesGroup[];
  points: CumulativePoint[];
  /** The pace line's label at the right: "Target 120 h", the Of target tile's. */
  targetLabel: string;
  /** "Dashed: the target, rising each workday (8 h × 100 %)". */
  subtitle: string;
}

/**
 * Cumulative vs target: on each day with time, each customer's hours so far
 * and the target by then, hours per day × the workdays from the range's
 * start to that day × the percent (D4).
 */
export function cumulative(report: Report): CumulativeSeries {
  const groups = customerGroups(report);
  const index = groupIndex(groups);
  const { hours_per_day: perDay, percent } = report.target;
  const sums = new Array<number>(groups.length).fill(0);
  const points: CumulativePoint[] = [];
  let workdays = 0;
  for (const day of report.days) {
    if (day.workday) workdays += 1;
    const hours = groupHours(day.hours, index, groups.length);
    if (hours.reduce((sum, value) => sum + value, 0) <= 0) continue;
    hours.forEach((value, i) => (sums[i] += value));
    points.push({
      date: day.date,
      label: shortDay(day.date),
      title: dayTitle(day.date),
      hours: [...sums],
      total: sums.reduce((sum, value) => sum + value, 0),
      target: (perDay * workdays * percent) / 100,
    });
  }
  return {
    groups,
    points,
    targetLabel: `Target ${formatNumber(report.target.hours, 0)} h`,
    subtitle: `Dashed: the target, rising each workday (${plainNumber(perDay)} h × ${plainNumber(
      percent,
    )} %)`,
  };
}

// ── The look both charts share ──────────────────────────────────────────────

/** A segment's or an area's fill: its colour, see-through (the mockup's). */
export const FILL_OPACITY = 0.35;

/** The axes' room: ECharts 6 keeps the axis labels inside the chart itself. */
export const CHART_GRID = { left: 0, right: 8, top: 16, bottom: 0 };

/** How many axis labels a chart shows: `tickIndices`' `wanted`. */
export const AXIS_LABELS = { desktop: 7, phone: 3 } as const;

/** A dashed line's label: small, muted, on the card's colour so it reads over the series. */
export const LINE_LABEL = {
  color: slate[400],
  fontSize: 11,
  backgroundColor: slate[800],
  padding: [1, 4],
};

/**
 * A dashed line's data, labelled at its right end: the last point carries
 * the label, above it and ending at it (an invisible symbol holds it).
 */
export function labelledAtEnd(values: number[], label: string) {
  return values.map((value, i) =>
    i === values.length - 1
      ? {
          value,
          symbol: "circle",
          symbolSize: 0,
          label: {
            show: true,
            position: "top" as const,
            align: "right" as const,
            distance: 6,
            formatter: () => label,
            ...LINE_LABEL,
          },
        }
      : value,
  );
}

// ── Tooltips ────────────────────────────────────────────────────────────────

/** A line of a tooltip: a customer's, the total's or a reference line's. */
export interface TooltipLine {
  name: string;
  value: string;
  /** The square before the name: a series' colour. None for the total and the averages. */
  color?: string;
  /** The total: in the brightest ink. */
  strong?: boolean;
}

function escapeHtml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
  );
}

/**
 * A tooltip's HTML (ECharts shows a formatter's string as HTML): the title,
 * then a line per name with its value at the right, as the mockup draws it.
 * Every text is escaped: customer names are the user's.
 */
export function tooltipHtml(title: string, lines: TooltipLine[]): string {
  const rows = lines.map((line) => {
    const ink = line.strong ? slate[100] : slate[300];
    const dot = line.color && HEX_COLOR.test(line.color) ? line.color : "transparent";
    return (
      `<div style="display:flex;align-items:center;gap:6px;color:${ink}">` +
      `<span style="flex:none;width:8px;height:8px;border-radius:2px;background:${dot}"></span>` +
      `<span style="flex:1">${escapeHtml(line.name)}</span>` +
      `<span style="padding-left:14px;font-variant-numeric:tabular-nums">${escapeHtml(
        line.value,
      )}</span></div>`
    );
  });
  return `<div style="font-weight:600">${escapeHtml(title)}</div>${rows.join("")}`;
}
