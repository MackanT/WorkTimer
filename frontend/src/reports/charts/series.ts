/**
 * What the Reports page's charts draw (spec next-ui-build-4 D4, D5, D7 and
 * D9; decision 52; the mockup's `view()`), worked out from the report alone:
 * pure functions, tested with Vitest. HoursOverTime.tsx, CumulativeChart.tsx
 * and BarChart.tsx turn them into ECharts' options.
 *
 * - The customers: the biggest at the bottom of a stack and first in the
 *   legend, each in its own colour (light grey without one). More than
 *   MAX_SERIES fold the smallest into "Other (N customers)", so a chart never
 *   draws more than eight series.
 * - Hours over time: the API's columns (`over_time`), per day, ISO week or
 *   month by the range's span. Day columns are the days with time; week and
 *   month columns every one of the range, empty ones too, once the range has
 *   time (none without: the chart's empty state). Day columns get the
 *   7-day average (each column's mean with the six before it), week and month
 *   columns one flat line at the mean of the whole ones. Past
 *   MAX_STACKED_COLUMNS columns the chart is one area in one colour.
 * - Cumulative vs target: each customer's hours so far on each day with
 *   time, and the pace line: the target counted from the range's start to
 *   that day, rising on each workday (D4). A report without a target has no
 *   pace line (next-ui-build-5 D4).
 * - The bar charts (D7): Hours by project, the top 12 projects of the
 *   breakdown; Hours by customer, its top 12 customers; Top work items, the
 *   top 10 of `work_items`. Each bar is in its customer's colour, and with
 *   more than one customer shown a project's or a work item's label reads
 *   "<name> · <customer>" (51 k). Their tooltips name the customer.
 *
 * Days are the API's `YYYY-MM-DD` days on the user's calendar, never a Date
 * in the browser's zone (format.ts).
 *
 * The end of the file holds what the charts share: their fill and grid, the
 * dashed lines' labels, and the tooltips' HTML (every text escaped).
 */
import type { components } from "../../api/schema";
import { AMBER, slate } from "../../theme";
import type { IsoDay } from "../../time/format";
import { dayNumber, formatNumber, hasTarget, isoWeek, weekday } from "../format";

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

/** Each customer's name, colour and whether the toolbar offers it, by id. */
function customerLookup(report: Report) {
  const customers = new Map(report.customers.map((customer) => [customer.id, customer]));
  const names = new Map(report.breakdown.map((customer) => [customer.id, customer.name]));
  return {
    name: (id: number) => customers.get(id)?.name ?? names.get(id) ?? `Customer ${id}`,
    color: (id: number) => customerColor(customers.get(id)?.color),
    offered: (id: number) => customers.get(id)?.enabled ?? false,
  };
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
  const customer = customerLookup(report);
  const ordered = [...customerHours(report)]
    .filter(([, hours]) => hours > 0)
    .sort(
      ([a, aHours], [b, bHours]) =>
        bHours - aHours || customer.name(a).localeCompare(customer.name(b)),
    )
    .map(([id]): SeriesGroup => ({
      key: `customer-${id}`,
      name: customer.name(id),
      color: customer.color(id),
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
    weekday: weekday(n),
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
  // The API lists every day of the range; the chart draws the days with time,
  // and every week or month once the range has time at all. Without time
  // there are no columns, so the chart shows its empty state, not empty
  // columns under an average of 0 h.
  const timed = all.some((column) => column.total > 0);
  const columns = step === "day" ? all.filter((column) => column.total > 0) : timed ? all : [];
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
}

/** Cumulative vs target's dashed pace line (D4). */
export interface PaceLine {
  /** The target from the range's start to each point's day, in the points' order. */
  values: number[];
  /** Its label at the right: "Target 120 h", the Of target tile's. */
  label: string;
}

export interface CumulativeSeries {
  groups: SeriesGroup[];
  points: CumulativePoint[];
  /**
   * The pace line, or null without a target: a report whose `target.hours`
   * is 0 (next-ui-build-5 D4). A real target draws it even where it is 0 on
   * every day shown, as when the days with time all come before the range's
   * first workday.
   */
  pace: PaceLine | null;
  /**
   * What the card says beside its title, and the chart's name for a screen
   * reader: "Dashed: the target, rising each workday (8 h × 100 %)". Empty
   * without a target: no dashed line is drawn then.
   */
  subtitle: string;
}

/**
 * Cumulative vs target: on each day with time, each customer's hours so far
 * and, with a target, the target by then: hours per day × the workdays from
 * the range's start to that day × the percent (D4).
 */
export function cumulative(report: Report): CumulativeSeries {
  const groups = customerGroups(report);
  const index = groupIndex(groups);
  const { hours_per_day: perDay, percent } = report.target;
  const sums = new Array<number>(groups.length).fill(0);
  const points: CumulativePoint[] = [];
  const targets: number[] = [];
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
    });
    targets.push((perDay * workdays * percent) / 100);
  }
  if (!hasTarget(report.target.hours)) return { groups, points, pace: null, subtitle: "" };
  return {
    groups,
    points,
    pace: { values: targets, label: `Target ${formatNumber(report.target.hours, 0)} h` },
    subtitle: `Dashed: the target, rising each workday (${plainNumber(perDay)} h × ${plainNumber(
      percent,
    )} %)`,
  };
}

// ── The bar charts ──────────────────────────────────────────────────────────

/** How many bars Hours by project, Hours by customer and Top work items draw (D7). */
export const TOP_PROJECTS = 12;
export const TOP_CUSTOMERS = 12;
export const TOP_WORK_ITEMS = 10;

/** The bars' label column in pixels (the mockup's): projects' and customers', work items'. */
export const BAR_LABEL_WIDTH = { desktop: 220, phone: 118 } as const;
export const ITEM_LABEL_WIDTH = { desktop: 320, phone: 150 } as const;

/** What each bar chart says without bars: the mockup's words. */
export const NO_PROJECTS = "No projects.";
export const NO_CUSTOMERS = "No data.";
export const NO_WORK_ITEMS = "No linked work items.";

/** One bar: a project, a customer or a work item, in its customer's colour. */
export interface Bar {
  /** "project-<id>", "customer-<id>" or "item-<customer id>-<id>". */
  key: string;
  /**
   * The axis's label, cut to its column when long: a project's or a work
   * item's reads "<name> · <customer>" with more than one customer shown.
   */
  label: string;
  hours: number;
  customerId: number;
  /** The customer's colour, #rrggbb. */
  color: string;
  /** The tooltip: its title (the bar's own name, never cut), then a line naming the customer and the hours. */
  tooltip: { title: string; lines: TooltipLine[] };
  /** Hours by customer's: the toolbar offers this customer, so a click can show only theirs. */
  pickable: boolean;
}

/** More than one customer shown: the project and work item bars name theirs (51 k). */
function severalCustomers(report: Report): boolean {
  return report.breakdown.length > 1;
}

/** The `count` with the most hours, most first; a tie keeps the report's order. */
function top<T extends { hours: number }>(items: T[], count: number): T[] {
  return items
    .filter((item) => item.hours > 0)
    .sort((a, b) => b.hours - a.hours)
    .slice(0, count);
}

/** Hours by project: the TOP_PROJECTS projects of the breakdown with the most hours (D7). */
export function projectBars(report: Report): Bar[] {
  const customer = customerLookup(report);
  const several = severalCustomers(report);
  const projects = report.breakdown.flatMap((owner) =>
    owner.projects.map((project) => ({ owner, project, hours: project.hours })),
  );
  return top(projects, TOP_PROJECTS).map(({ owner, project, hours }): Bar => {
    const color = customer.color(owner.id);
    return {
      key: `project-${project.id}`,
      label: several ? `${project.name} · ${owner.name}` : project.name,
      hours,
      customerId: owner.id,
      color,
      tooltip: { title: project.name, lines: [{ name: owner.name, value: hoursLabel(hours), color }] },
      pickable: false,
    };
  });
}

/**
 * Hours by customer: the TOP_CUSTOMERS customers with the most hours (D7). A
 * disabled customer with time in the range is counted but not offered by the
 * toolbar, so a click cannot show it alone.
 */
export function customerBars(report: Report): Bar[] {
  const customer = customerLookup(report);
  return top(report.breakdown, TOP_CUSTOMERS).map((owner): Bar => {
    const color = customer.color(owner.id);
    return {
      key: `customer-${owner.id}`,
      label: owner.name,
      hours: owner.hours,
      customerId: owner.id,
      color,
      tooltip: { title: owner.name, lines: [{ name: "Hours", value: hoursLabel(owner.hours), color }] },
      pickable: customer.offered(owner.id),
    };
  });
}

/**
 * Top work items: the TOP_WORK_ITEMS of `work_items`, each by the API's
 * label (its ref and title from the tracker cache, or its id alone; D7).
 */
export function workItemBars(report: Report): Bar[] {
  const customer = customerLookup(report);
  const several = severalCustomers(report);
  return top(report.work_items, TOP_WORK_ITEMS).map((item): Bar => {
    const name = customer.name(item.customer_id);
    const color = customer.color(item.customer_id);
    return {
      key: `item-${item.customer_id}-${item.id}`,
      label: several ? `${item.label} · ${name}` : item.label,
      hours: item.hours,
      customerId: item.customer_id,
      color,
      tooltip: { title: item.label, lines: [{ name, value: hoursLabel(item.hours), color }] },
      pickable: false,
    };
  });
}

/** What a bar chart shows, for a screen reader: "Route planning 40.0 h, Support 12.5 h". */
export function barsSummary(bars: Bar[]): string {
  return bars.map((bar) => `${bar.label} ${hoursLabel(bar.hours)}`).join(", ");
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
