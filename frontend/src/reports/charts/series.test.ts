import { describe, expect, it } from "vitest";
import type { components } from "../../api/schema";
import { AMBER } from "../../theme";
import { addDays, dayNumber, weekday } from "../format";
import {
  averageAt,
  barsSummary,
  customerBars,
  customerColor,
  customerGroups,
  cumulative,
  dayTitle,
  hoursLabel,
  labelledAtEnd,
  MAX_STACKED_COLUMNS,
  NO_COLOR,
  OTHER_COLOR,
  overTime,
  projectBars,
  singleColor,
  tickIndices,
  tooltipHtml,
  TOP_CUSTOMERS,
  TOP_PROJECTS,
  TOP_WORK_ITEMS,
  workItemBars,
} from "./series";

type Report = components["schemas"]["Report"];
type Bucket = components["schemas"]["ReportBucket"];
type Hours = Record<number, number>;

const TODAY = "2026-12-21"; // a Monday

function customer(id: number, name: string, color: string | null = null) {
  return { id, name, color, currency: "SEK", expected_work_pct: null, enabled: true };
}

/** Every day from `start` to `end`, with the hours `hours` gives a day. */
function days(start: string, end: string, hours: Record<string, Hours> = {}): Report["days"] {
  const out: Report["days"] = [];
  for (let day = start; day <= end; day = addDays(day, 1)) {
    out.push({ date: day, workday: weekday(dayNumber(day)) < 5, hours: hours[day] ?? {} });
  }
  return out;
}

/** The API's day columns: one per day of the range, empty ones too. */
function dayBuckets(list: Report["days"]): Bucket[] {
  return list.map((day) => ({
    start: day.date,
    end: day.date,
    whole: day.date < TODAY,
    hours: day.hours,
  }));
}

/** A report of `list`'s days, by day columns unless `overTime` says otherwise. */
function report(
  list: Report["days"],
  more: Partial<Report> = {},
  customers = [
    customer(1, "Granvik Logistik", "#38bdf8"),
    customer(2, "Acme Analytics", "#F97316"),
  ],
): Report {
  return {
    range: {
      start: list[0]?.date ?? "2026-12-01",
      end: list.at(-1)?.date ?? TODAY,
      prev_start: "2026-11-01",
      prev_end: "2026-11-21",
      today: TODAY,
      current: true,
      label: { period: "month", first_day: list[0]?.date ?? "2026-12-01" },
    },
    customers,
    totals: {
      hours: { value: 0, delta: null },
      entries: { value: 0, delta: null },
      active_days: { value: 0, delta: null },
      amounts: { values: [], delta: null },
      bonus: { values: [], delta: null },
    },
    target: { hours_per_day: 8, percent: 100, workdays: 15, hours: 120 },
    days: list,
    over_time: { step: "day", buckets: dayBuckets(list) },
    breakdown: [],
    work_items: [],
    ...more,
  };
}

describe("the customers", () => {
  it("puts the biggest first, each in its colour, light grey without one", () => {
    const list = days("2026-12-01", "2026-12-03", {
      "2026-12-01": { 1: 2, 2: 3 },
      "2026-12-02": { 2: 4, 3: 1 },
      "2026-12-03": { 1: 1 },
    });
    const groups = customerGroups(
      report(list, {}, [
        customer(1, "Granvik Logistik", "#38bdf8"),
        customer(2, "Acme Analytics", "#F97316"),
        customer(3, "Tallbacka Bygg"),
      ]),
    );

    expect(groups).toEqual([
      { key: "customer-2", name: "Acme Analytics", color: "#f97316", ids: [2] },
      { key: "customer-1", name: "Granvik Logistik", color: "#38bdf8", ids: [1] },
      { key: "customer-3", name: "Tallbacka Bygg", color: NO_COLOR, ids: [3] },
    ]);
  });

  it("leaves out customers without time", () => {
    const list = days("2026-12-01", "2026-12-01", { "2026-12-01": { 1: 2, 2: 0 } });

    expect(customerGroups(report(list)).map((group) => group.name)).toEqual(["Granvik Logistik"]);
    expect(customerGroups(report(days("2026-12-01", "2026-12-02")))).toEqual([]);
  });

  /** `count` customers, customer i with i hours on one day. */
  function many(count: number): Report {
    const customers = Array.from({ length: count }, (_, i) =>
      customer(i + 1, `Customer ${i + 1}`, "#22c55e"),
    );
    const hours: Hours = Object.fromEntries(customers.map((c) => [c.id, c.id]));
    return report(days("2026-12-01", "2026-12-01", { "2026-12-01": hours }), {}, customers);
  }

  it("shows eight customers or fewer as they are", () => {
    const groups = customerGroups(many(8));

    expect(groups).toHaveLength(8);
    expect(groups.map((group) => group.name)).toEqual(
      [8, 7, 6, 5, 4, 3, 2, 1].map((n) => `Customer ${n}`),
    );
  });

  it("folds the smallest of nine or more into Other, in its own grey", () => {
    const groups = customerGroups(many(10));

    expect(groups).toHaveLength(8);
    expect(groups.slice(0, 7).map((group) => group.name)).toEqual(
      [10, 9, 8, 7, 6, 5, 4].map((n) => `Customer ${n}`),
    );
    expect(groups[7]).toEqual({
      key: "other",
      name: "Other (3 customers)",
      color: OTHER_COLOR,
      ids: [3, 2, 1],
    });
  });

  it("takes a colour only as #rrggbb", () => {
    expect(customerColor("#A3E635")).toBe("#a3e635");
    expect(customerColor(null)).toBe(NO_COLOR);
    expect(customerColor("red")).toBe(NO_COLOR);
    expect(customerColor("#abc")).toBe(NO_COLOR);
  });

  it("colours a chart in one colour with the one customer selected, else amber", () => {
    const list = days("2026-12-01", "2026-12-01");
    const customers = [customer(1, "Granvik Logistik", "#38BDF8"), customer(2, "Tallbacka Bygg")];

    expect(singleColor(report(list, {}, customers), [1])).toBe("#38bdf8");
    expect(singleColor(report(list, {}, customers), [2])).toBe(AMBER);
    expect(singleColor(report(list, {}, customers), [])).toBe(AMBER);
    expect(singleColor(report(list, {}, customers), [1, 2])).toBe(AMBER);
  });
});

describe("Hours over time by day", () => {
  const list = days("2026-12-01", TODAY, {
    "2026-12-01": { 1: 6, 2: 2 },
    "2026-12-02": { 1: 4 },
    "2026-12-03": { 2: 8 },
    "2026-12-04": { 1: 2 },
    "2026-12-07": { 1: 6 },
    "2026-12-08": { 1: 4 },
    "2026-12-09": { 1: 10 },
    "2026-12-10": { 1: 8 },
    "2026-12-21": { 2: 1.25 },
  });

  it("draws the days with time, each with its customers' hours", () => {
    const series = overTime(report(list));

    expect(series.step).toBe("day");
    expect(series.columns.map((column) => column.start)).toEqual([
      "2026-12-01",
      "2026-12-02",
      "2026-12-03",
      "2026-12-04",
      "2026-12-07",
      "2026-12-08",
      "2026-12-09",
      "2026-12-10",
      "2026-12-21",
    ]);
    expect(series.groups.map((group) => group.name)).toEqual([
      "Granvik Logistik",
      "Acme Analytics",
    ]);
    expect(series.columns[0]).toMatchObject({
      hours: [6, 2],
      total: 8,
      label: "1 Dec",
      title: "Tue 1 Dec 2026",
    });
    expect(series.columns[2].hours).toEqual([0, 8]);
    expect(series.stacked).toBe(true);
  });

  it("averages each column with the six before it", () => {
    const series = overTime(report(list));

    // Totals 8, 4, 8, 2, 6, 4, 10, 8, 1.25.
    expect(series.average).toEqual({
      kind: "rolling",
      values: [8, 6, 20 / 3, 5.5, 5.6, 32 / 6, 42 / 7, 42 / 7, 39.25 / 7],
    });
    expect(averageAt(series.average, 8)).toBeCloseTo(39.25 / 7);
    expect(series.averageName).toBe("7-day avg");
    expect(series.averageLabel).toBe("7-day avg 5.6 h");
    expect(series.subtitle).toBe("Hours per day · dashed: 7-day average");
  });

  it("has no average with one column", () => {
    const series = overTime(report(days("2026-12-01", "2026-12-03", { "2026-12-02": { 1: 3 } })));

    expect(series.columns).toHaveLength(1);
    expect(series.average).toBeNull();
    expect(series.averageLabel).toBeNull();
    expect(averageAt(series.average, 0)).toBeNull();
    expect(series.subtitle).toBe("Hours per day");
  });

  it("has no columns without time", () => {
    const series = overTime(report(days("2026-12-01", TODAY)));

    expect(series.columns).toEqual([]);
    expect(series.average).toBeNull();
    expect(series.subtitle).toBe("Hours per day");
  });
});

describe("Hours over time by week and by month", () => {
  function bucket(start: string, end: string, whole: boolean, hours: Hours): Bucket {
    return { start, end, whole, hours };
  }

  /** A report of these columns, each one's hours on its first day. */
  function columns(step: "week" | "month", buckets: Bucket[]): Report {
    const hours = Object.fromEntries(buckets.map((b) => [b.start, b.hours]));
    const list = days(buckets[0].start, buckets[buckets.length - 1].end, hours);
    return report(list, { over_time: { step, buckets } });
  }

  /** 1 Oct 2026 (a Thursday) to today: the first and the current week cut, one week empty. */
  const weeks = columns("week", [
    bucket("2026-10-01", "2026-10-04", false, { 1: 5 }),
    bucket("2026-10-05", "2026-10-11", true, { 1: 30, 2: 10 }),
    bucket("2026-10-12", "2026-10-18", true, {}),
    bucket("2026-10-19", "2026-10-25", true, { 2: 20 }),
    bucket("2026-12-21", TODAY, false, { 1: 3 }),
  ]);

  it("draws every week, empty ones too, named by its ISO week", () => {
    const series = overTime(weeks);

    expect(series.columns.map((column) => column.label)).toEqual([
      "W40",
      "W41",
      "W42",
      "W43",
      "W52",
    ]);
    expect(series.columns.map((column) => column.title)).toEqual([
      "Week 40 · 1 Oct – 4 Oct 2026",
      "Week 41 · 5 Oct – 11 Oct 2026",
      "Week 42 · 12 Oct – 18 Oct 2026",
      "Week 43 · 19 Oct – 25 Oct 2026",
      "Week 52 · 21 Dec – 21 Dec 2026",
    ]);
    expect(series.columns.map((column) => column.total)).toEqual([5, 40, 0, 20, 3]);
  });

  it("draws one flat line at the average whole week, counting those left out", () => {
    const series = overTime(weeks);

    expect(series.average).toEqual({ kind: "flat", value: 20, leftOut: 2 });
    expect(averageAt(series.average, 0)).toBe(20);
    expect(series.averageName).toBe("Average week");
    expect(series.averageLabel).toBe("Average week 20.0 h");
    expect(series.subtitle).toBe(
      "Hours per week · dashed: the average whole week (2 part-filled weeks left out)",
    );
  });

  it("says one part-filled week, and nothing when every week is whole", () => {
    const one = columns("week", [
      bucket("2026-10-05", "2026-10-11", true, { 1: 30 }),
      bucket("2026-10-12", "2026-10-18", false, { 1: 10 }),
    ]);
    expect(overTime(one).subtitle).toBe(
      "Hours per week · dashed: the average whole week (1 part-filled week left out)",
    );

    const all = columns("week", [
      bucket("2026-10-05", "2026-10-11", true, { 1: 30 }),
      bucket("2026-10-12", "2026-10-18", true, { 1: 10 }),
    ]);
    expect(overTime(all).subtitle).toBe("Hours per week · dashed: the average whole week");
  });

  it("has no line without a whole week, or with one column", () => {
    const none = columns("week", [
      bucket("2026-12-14", "2026-12-20", false, { 1: 30 }),
      bucket("2026-12-21", TODAY, false, { 1: 2 }),
    ]);
    expect(overTime(none).average).toBeNull();
    expect(overTime(none).subtitle).toBe("Hours per week");

    const single = columns("week", [bucket("2026-12-14", "2026-12-20", true, { 1: 30 })]);
    expect(overTime(single).average).toBeNull();
  });

  it("has no columns and no line without time, by week or by month", () => {
    const noWeeks = overTime(
      columns("week", [
        bucket("2026-10-05", "2026-10-11", true, {}),
        bucket("2026-10-12", "2026-10-18", true, {}),
        bucket("2026-10-19", "2026-10-25", false, {}),
      ]),
    );
    expect(noWeeks.columns).toEqual([]);
    expect(noWeeks.average).toBeNull();
    expect(noWeeks.averageLabel).toBeNull();
    expect(noWeeks.subtitle).toBe("Hours per week");

    const noMonths = overTime(
      columns("month", [
        bucket("2026-01-01", "2026-01-31", true, {}),
        bucket("2026-02-01", "2026-02-28", true, { 1: 0 }),
        bucket("2026-03-01", "2026-03-31", true, {}),
      ]),
    );
    expect(noMonths.columns).toEqual([]);
    expect(noMonths.average).toBeNull();
    expect(noMonths.subtitle).toBe("Hours per month");
  });

  it("names months, with the year when the range spans two", () => {
    const series = overTime(
      columns("month", [
        bucket("2025-12-01", "2025-12-31", true, { 1: 100 }),
        bucket("2026-01-01", "2026-01-31", true, { 1: 180 }),
        bucket("2026-02-01", "2026-02-10", false, { 1: 60 }),
      ]),
    );

    expect(series.columns.map((column) => column.label)).toEqual(["Dec 25", "Jan 26", "Feb 26"]);
    expect(series.columns.map((column) => column.title)).toEqual([
      "December 2025",
      "January 2026",
      "February 2026",
    ]);
    expect(series.averageLabel).toBe("Average month 140.0 h");
    expect(series.subtitle).toBe(
      "Hours per month · dashed: the average whole month (1 part-filled month left out)",
    );

    const oneYear = columns("month", [
      bucket("2026-01-01", "2026-01-31", true, { 1: 100 }),
      bucket("2026-02-01", "2026-02-28", true, { 1: 100 }),
    ]);
    expect(overTime(oneYear).columns.map((column) => column.label)).toEqual(["Jan", "Feb"]);
  });

  it("stacks up to 62 columns, and draws one area past them", () => {
    const monthly = (count: number) =>
      columns(
        "month",
        Array.from({ length: count }, (_, i) => {
          const start = `${2000 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}-01`;
          return bucket(start, addDays(start, 27), true, { 1: 10 });
        }),
      );

    expect(overTime(monthly(MAX_STACKED_COLUMNS)).stacked).toBe(true);
    expect(overTime(monthly(MAX_STACKED_COLUMNS + 1)).stacked).toBe(false);
  });
});

describe("days before 1970", () => {
  it("name their weekday in a tooltip", () => {
    expect(dayTitle("1969-03-04")).toBe("Tue 4 Mar 1969");
    expect(dayTitle("1969-12-28")).toBe("Sun 28 Dec 1969");
    expect(dayTitle("1900-01-01")).toBe("Mon 1 Jan 1900");
  });

  it("label day columns with their weekday", () => {
    const list = days("1969-12-27", "1969-12-29", {
      "1969-12-27": { 1: 2 },
      "1969-12-29": { 1: 3 },
    });
    expect(list.map((day) => day.workday)).toEqual([false, false, true]);
    const series = overTime(report(list));

    expect(series.columns.map((column) => [column.label, column.title])).toEqual([
      ["27 Dec", "Sat 27 Dec 1969"],
      ["29 Dec", "Mon 29 Dec 1969"],
    ]);
  });

  it("number ISO weeks across the year's end, in 1969 and 1900", () => {
    const bucket = (start: string, end: string): Bucket => ({
      start,
      end,
      whole: true,
      hours: { 1: 8 },
    });
    // Each week's hours on its first day.
    const weeks = (buckets: Bucket[]) => {
      const hours = Object.fromEntries(buckets.map((b) => [b.start, b.hours]));
      const list = days(buckets[0].start, buckets[buckets.length - 1].end, hours);
      return overTime(report(list, { over_time: { step: "week", buckets } })).columns.map(
        (column) => [column.label, column.title],
      );
    };

    expect(
      weeks([
        bucket("1969-12-15", "1969-12-21"),
        bucket("1969-12-22", "1969-12-28"),
        bucket("1969-12-29", "1970-01-04"),
        bucket("1970-01-05", "1970-01-11"),
      ]),
    ).toEqual([
      ["W51", "Week 51 · 15 Dec – 21 Dec 1969"],
      ["W52", "Week 52 · 22 Dec – 28 Dec 1969"],
      ["W1", "Week 1 · 29 Dec – 4 Jan 1970"],
      ["W2", "Week 2 · 5 Jan – 11 Jan 1970"],
    ]);
    expect(
      weeks([
        bucket("1900-01-01", "1900-01-07"),
        bucket("1900-12-24", "1900-12-30"),
        bucket("1900-12-31", "1901-01-06"),
      ]),
    ).toEqual([
      ["W1", "Week 1 · 1 Jan – 7 Jan 1900"],
      ["W52", "Week 52 · 24 Dec – 30 Dec 1900"],
      ["W1", "Week 1 · 31 Dec – 6 Jan 1901"],
    ]);
  });
});

describe("Cumulative vs target", () => {
  it("adds up each customer's hours on the days with time", () => {
    const list = days("2026-12-01", "2026-12-08", {
      "2026-12-01": { 1: 6, 2: 2 },
      "2026-12-03": { 2: 8 },
      "2026-12-08": { 1: 5 },
    });
    const series = cumulative(report(list));

    expect(series.groups.map((group) => group.name)).toEqual([
      "Granvik Logistik",
      "Acme Analytics",
    ]);
    expect(series.points.map(({ date, hours, total }) => ({ date, hours, total }))).toEqual([
      { date: "2026-12-01", hours: [6, 2], total: 8 },
      { date: "2026-12-03", hours: [6, 10], total: 16 },
      { date: "2026-12-08", hours: [11, 10], total: 21 },
    ]);
    expect(series.points[2]).toMatchObject({ label: "8 Dec", title: "Tue 8 Dec 2026" });
  });

  it("rises the pace line on each workday from the range's start", () => {
    // Tue 1 to Tue 8 December: the weekend of 5 and 6 adds nothing.
    const list = days("2026-12-01", "2026-12-08", {
      "2026-12-01": { 1: 6 },
      "2026-12-04": { 1: 6 },
      "2026-12-06": { 1: 1 },
      "2026-12-08": { 1: 6 },
    });
    const series = cumulative(
      report(list, { target: { hours_per_day: 7.5, percent: 60, workdays: 6, hours: 27 } }),
    );

    // 7.5 h × 60 % = 4.5 h a workday: 1, 4, 4 and 6 workdays by then.
    expect(series.pace).toEqual({ values: [4.5, 18, 18, 27], label: "Target 27 h" });
    expect(series.subtitle).toBe("Dashed: the target, rising each workday (7.5 h × 60 %)");
  });

  it("names the target as the tile does", () => {
    const series = cumulative(report(days("2026-12-01", TODAY, { "2026-12-01": { 1: 1 } })));

    expect(series.pace?.label).toBe("Target 120 h");
    expect(series.subtitle).toBe("Dashed: the target, rising each workday (8 h × 100 %)");
  });

  it.each([
    ["target hours per day", { hours_per_day: 0, percent: 100, workdays: 15, hours: 0 }],
    ["target %", { hours_per_day: 8, percent: 0, workdays: 15, hours: 0 }],
  ])("has no pace line with a %s of 0, and says nothing of one", (_, target) => {
    const list = days("2026-12-01", "2026-12-08", {
      "2026-12-01": { 1: 6 },
      "2026-12-03": { 2: 2 },
    });
    const series = cumulative(report(list, { target }));

    expect(series.pace).toBeNull();
    expect(series.subtitle).toBe("");
    // The hours so far are drawn as with a target.
    expect(series.points.map((point) => point.hours)).toEqual([
      [6, 0],
      [6, 2],
    ]);
  });

  it("keeps a real target's pace line at 0 before the range's first workday", () => {
    // August 2026 starts on a Saturday: time on the weekend of 1 and 2 only.
    const list = days("2026-08-01", "2026-08-31", {
      "2026-08-01": { 1: 3 },
      "2026-08-02": { 1: 2 },
    });
    const series = cumulative(
      report(list, { target: { hours_per_day: 8, percent: 100, workdays: 21, hours: 168 } }),
    );

    expect(series.pace).toEqual({ values: [0, 0], label: "Target 168 h" });
    expect(series.subtitle).toBe("Dashed: the target, rising each workday (8 h × 100 %)");
  });

  it("has no points without time", () => {
    expect(cumulative(report(days("2026-12-01", TODAY))).points).toEqual([]);
  });

  it("folds the smallest customers into Other as Hours over time does", () => {
    const customers = Array.from({ length: 9 }, (_, i) => customer(i + 1, `Customer ${i + 1}`));
    const hours: Hours = Object.fromEntries(customers.map((c) => [c.id, c.id]));
    const series = cumulative(
      report(days("2026-12-01", "2026-12-01", { "2026-12-01": hours }), {}, customers),
    );

    expect(series.groups.map((group) => group.name).at(-1)).toBe("Other (2 customers)");
    expect(series.points[0].hours).toEqual([9, 8, 7, 6, 5, 4, 3, 3]);
  });
});

describe("the charts' parts", () => {
  it("spreads the axis labels, the first and the last among them", () => {
    expect(tickIndices(10, 7)).toEqual([0, 2, 3, 5, 6, 8, 9]);
    expect(tickIndices(21, 3)).toEqual([0, 10, 20]);
    expect(tickIndices(2, 7)).toEqual([0, 1]);
    expect(tickIndices(1, 3)).toEqual([0]);
    expect(tickIndices(0, 3)).toEqual([]);
  });

  it("writes hours with one decimal, as Python rounds them", () => {
    expect(hoursLabel(6.5)).toBe("6.5 h");
    expect(hoursLabel(1234)).toBe("1,234.0 h");
    expect(hoursLabel(0.25)).toBe("0.2 h");
  });

  it("labels a dashed line at its last point", () => {
    const data = labelledAtEnd([1, 2, 3], "Target 3 h");

    expect(data.slice(0, 2)).toEqual([1, 2]);
    const last = data[2] as Exclude<(typeof data)[number], number>;
    expect(last).toMatchObject({
      value: 3,
      label: { show: true, position: "top", align: "right" },
    });
    expect(last.label.formatter()).toBe("Target 3 h");
  });

  it("writes a tooltip with the customers' colours, every text escaped", () => {
    const html = tooltipHtml("Mon 21 Dec 2026", [
      { name: "<b>Acme</b> & Co", value: "2.5 h", color: "#f97316" },
      { name: "Total", value: "2.5 h", strong: true },
      { name: "7-day avg", value: "3.0 h", color: "red;background:url(x)" },
    ]);
    const tip = document.createElement("div");
    tip.innerHTML = html;

    expect(tip.querySelector("b")).toBeNull();
    expect(tip.textContent).toBe("Mon 21 Dec 2026<b>Acme</b> & Co2.5 hTotal2.5 h7-day avg3.0 h");
    const lines = [...tip.children].slice(1) as HTMLElement[];
    expect((lines[0].firstElementChild as HTMLElement).style.background).toBe("rgb(249, 115, 22)");
    expect(lines[1].style.color).toBe("rgb(241, 245, 249)"); // slate-100
    expect(lines[0].style.color).toBe("rgb(203, 213, 225)"); // slate-300
    expect((lines[2].firstElementChild as HTMLElement).style.background).toBe("transparent");
  });
});

// ── The bar charts ──────────────────────────────────────────────────────────

type Breakdown = Report["breakdown"][number];

/** A breakdown customer with its projects, as [id, name, hours]; its hours their sum. */
function owner(id: number, name: string, projects: [number, string, number][]): Breakdown {
  return {
    id,
    name,
    hours: projects.reduce((sum, [, , hours]) => sum + hours, 0),
    amount: 0,
    currency: "SEK",
    projects: projects.map(([projectId, projectName, hours]) => ({
      id: projectId,
      name: projectName,
      hours,
      amount: 0,
    })),
  };
}

const BAR_CUSTOMERS = [
  customer(1, "Granvik Logistik", "#38bdf8"),
  customer(2, "Acme Analytics", "#f97316"),
  customer(3, "Tallbacka Bygg"),
  { ...customer(4, "Norrby Media", "#e879f9"), enabled: false },
];

/** A report with this breakdown and these work items, most hours first as the API lists them. */
function barReport(breakdown: Breakdown[], workItems: Report["work_items"] = []): Report {
  return report(
    days("2026-12-01", "2026-12-01"),
    { breakdown, work_items: workItems },
    BAR_CUSTOMERS,
  );
}

describe("Hours by project", () => {
  const breakdown = [
    owner(1, "Granvik Logistik", [
      [11, "Route planning", 20],
      [12, "Support", 4.5],
    ]),
    owner(2, "Acme Analytics", [[21, "Data pipeline", 12.25]]),
    owner(3, "Tallbacka Bygg", [[31, "Website", 6]]),
  ];

  it("lists the projects by hours, each named with its customer, in the customer's colour", () => {
    const bars = projectBars(barReport(breakdown));

    expect(bars.map((bar) => [bar.label, bar.hours, bar.color, bar.customerId])).toEqual([
      ["Route planning · Granvik Logistik", 20, "#38bdf8", 1],
      ["Data pipeline · Acme Analytics", 12.25, "#f97316", 2],
      ["Website · Tallbacka Bygg", 6, NO_COLOR, 3],
      ["Support · Granvik Logistik", 4.5, "#38bdf8", 1],
    ]);
    expect(bars.map((bar) => bar.key)).toEqual([
      "project-11",
      "project-21",
      "project-31",
      "project-12",
    ]);
    expect(bars.every((bar) => !bar.pickable)).toBe(true);
  });

  it("names the customer and the hours in the tooltip", () => {
    const [first] = projectBars(barReport(breakdown));

    expect(first.tooltip).toEqual({
      title: "Route planning",
      lines: [{ name: "Granvik Logistik", value: "20.0 h", color: "#38bdf8" }],
    });
  });

  it("leaves the customer out of the label with one customer shown, not out of the tooltip", () => {
    const bars = projectBars(barReport(breakdown.slice(0, 1)));

    expect(bars.map((bar) => bar.label)).toEqual(["Route planning", "Support"]);
    expect(bars[1].tooltip.lines[0].name).toBe("Granvik Logistik");
  });

  it(`draws the top ${TOP_PROJECTS}, and no project without time`, () => {
    const many = Array.from({ length: 15 }, (_, i): [number, string, number] => [
      100 + i,
      `Project ${i + 1}`,
      i + 1,
    ]);
    const bars = projectBars(
      barReport([
        owner(1, "Granvik Logistik", many.slice(0, 8)),
        owner(2, "Acme Analytics", [...many.slice(8), [200, "Idle", 0]]),
      ]),
    );

    expect(bars).toHaveLength(12);
    expect(bars.map((bar) => bar.hours)).toEqual([15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4]);
    expect(bars[0].label).toBe("Project 15 · Acme Analytics");
  });

  it("has no bars without time", () => {
    expect(projectBars(barReport([]))).toEqual([]);
  });
});

describe("Hours by customer", () => {
  it("lists the customers by hours, each in its colour, the offered ones pickable", () => {
    const bars = customerBars(
      barReport([
        owner(2, "Acme Analytics", [[21, "Data pipeline", 30]]),
        owner(1, "Granvik Logistik", [[11, "Route planning", 12]]),
        owner(4, "Norrby Media", [[41, "Campaign site", 5]]),
        owner(3, "Tallbacka Bygg", [[31, "Website", 2.5]]),
      ]),
    );

    expect(bars.map((bar) => [bar.key, bar.label, bar.hours, bar.color, bar.pickable])).toEqual([
      ["customer-2", "Acme Analytics", 30, "#f97316", true],
      ["customer-1", "Granvik Logistik", 12, "#38bdf8", true],
      // Disabled: counted, but the toolbar does not offer it.
      ["customer-4", "Norrby Media", 5, "#e879f9", false],
      ["customer-3", "Tallbacka Bygg", 2.5, NO_COLOR, true],
    ]);
    expect(bars[0].tooltip).toEqual({
      title: "Acme Analytics",
      lines: [{ name: "Hours", value: "30.0 h", color: "#f97316" }],
    });
  });

  it(`draws the top ${TOP_CUSTOMERS}`, () => {
    const breakdown = Array.from({ length: 14 }, (_, i) =>
      owner(10 + i, `Customer ${i + 1}`, [[100 + i, "Work", 14 - i]]),
    );
    const bars = customerBars(barReport(breakdown));

    expect(bars).toHaveLength(12);
    expect(bars.at(-1)).toMatchObject({ label: "Customer 12", hours: 3, color: NO_COLOR });
    // A customer the report does not list by colour is still named, never offered.
    expect(bars[0]).toMatchObject({ label: "Customer 1", pickable: false });
  });
});

describe("Top work items", () => {
  const breakdown = [
    owner(3, "Tallbacka Bygg", [[31, "Website", 20]]),
    owner(1, "Granvik Logistik", [[11, "Route planning", 8]]),
  ];
  const items: Report["work_items"] = [
    { id: 103, label: "#103 - Checkout flow", customer_id: 3, hours: 9.5 },
    { id: 7, label: "7", customer_id: 1, hours: 3 },
  ];

  it("labels each by the API's label and its customer, in the customer's colour", () => {
    const bars = workItemBars(barReport(breakdown, items));

    expect(bars.map((bar) => [bar.key, bar.label, bar.hours, bar.color])).toEqual([
      ["item-3-103", "#103 - Checkout flow · Tallbacka Bygg", 9.5, NO_COLOR],
      // Not in the tracker cache: the id alone.
      ["item-1-7", "7 · Granvik Logistik", 3, "#38bdf8"],
    ]);
    expect(bars[0].tooltip).toEqual({
      title: "#103 - Checkout flow",
      lines: [{ name: "Tallbacka Bygg", value: "9.5 h", color: NO_COLOR }],
    });
  });

  it("leaves the customer out of the label with one customer shown", () => {
    const bars = workItemBars(barReport(breakdown.slice(0, 1), items.slice(0, 1)));

    expect(bars.map((bar) => bar.label)).toEqual(["#103 - Checkout flow"]);
  });

  it(`draws the top ${TOP_WORK_ITEMS}, and none without linked time`, () => {
    const many = Array.from({ length: 12 }, (_, i) => ({
      id: i + 1,
      label: `#${i + 1} - Item`,
      customer_id: 1,
      hours: 12 - i,
    }));

    expect(workItemBars(barReport(breakdown, many))).toHaveLength(10);
    expect(workItemBars(barReport(breakdown))).toEqual([]);
  });

  it("sums up each chart's bars for a screen reader", () => {
    expect(barsSummary(workItemBars(barReport(breakdown, items)))).toBe(
      "#103 - Checkout flow · Tallbacka Bygg 9.5 h, 7 · Granvik Logistik 3.0 h",
    );
  });
});
