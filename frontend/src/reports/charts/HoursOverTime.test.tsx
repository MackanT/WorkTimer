import { FluentProvider } from "@fluentui/react-components";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { components } from "../../api/schema";
import { slate, theme } from "../../theme";
import { addDays, dayNumber } from "../format";
import type { ChartOption, EChartProps } from "./EChart";
import { HoursOverTime } from "./HoursOverTime";
import { overTime } from "./series";

type Report = components["schemas"]["Report"];
type Bucket = components["schemas"]["ReportBucket"];
type Hours = Record<number, number>;

// jsdom has no layout for ECharts: the chart is a stand-in that keeps the
// option it was given, which these tests read (Playwright sees it drawn).
const drawn = vi.hoisted(() => ({ charts: [] as EChartProps[] }));
vi.mock("./EChart", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./EChart")>()),
  EChart: (props: EChartProps) => {
    drawn.charts.push(props);
    return <div role="img" aria-label={props.label} />;
  },
}));

beforeEach(() => {
  drawn.charts = [];
});

const TODAY = "2026-12-21";
const GRANVIK = { id: 1, name: "Granvik Logistik", color: "#38bdf8" };
const ACME = { id: 2, name: "Acme Analytics", color: "#f97316" };

function report(hours: Record<string, Hours>, more: Partial<Report> = {}): Report {
  const days: Report["days"] = [];
  for (let day = "2026-12-01"; day <= TODAY; day = addDays(day, 1)) {
    days.push({ date: day, workday: (dayNumber(day) + 3) % 7 < 5, hours: hours[day] ?? {} });
  }
  return {
    range: {
      start: "2026-12-01",
      end: TODAY,
      prev_start: "2026-11-01",
      prev_end: "2026-11-21",
      today: TODAY,
      current: true,
      label: { period: "month", first_day: "2026-12-01" },
    },
    customers: [GRANVIK, ACME].map((c) => ({
      ...c,
      currency: "SEK",
      expected_work_pct: null,
      enabled: true,
    })),
    totals: {
      hours: { value: 0, delta: null },
      entries: { value: 0, delta: null },
      active_days: { value: 0, delta: null },
      amounts: { values: [], delta: null },
      bonus: { values: [], delta: null },
    },
    target: { hours_per_day: 8, percent: 100, workdays: 15, hours: 120 },
    days,
    over_time: {
      step: "day",
      buckets: days.map((d) => ({
        start: d.date,
        end: d.date,
        whole: d.date < TODAY,
        hours: d.hours,
      })),
    },
    breakdown: [],
    work_items: [],
    ...more,
  };
}

const MONTH = report({
  "2026-12-01": { 1: 6, 2: 2 },
  "2026-12-02": { 1: 4 },
  "2026-12-03": { 2: 3 },
});

function renderChart(answer: Report, color = "#fbbf24", phone = false) {
  render(
    <FluentProvider theme={theme}>
      <HoursOverTime series={overTime(answer)} color={color} phone={phone} />
    </FluentProvider>,
  );
  return drawn.charts.at(-1)?.option as ChartOption;
}

/** A series of the option, as a plain object. */
function series(option: ChartOption, index: number) {
  return (option.series as Record<string, unknown>[])[index] as Record<string, never>;
}

/** The tooltip's text for column `index`, and its HTML. */
function tooltip(option: ChartOption, index: number): { text: string; element: HTMLElement } {
  const formatter = (option.tooltip as { formatter: (params: unknown) => string }).formatter;
  const element = document.createElement("div");
  element.innerHTML = formatter([{ dataIndex: index }]);
  return { text: element.textContent ?? "", element };
}

/** A render API that puts column x at 50 px slots and an hour at 10 px, 0 h at y 200. */
function renderApi(index: number) {
  return {
    value: (dim: number) => (dim === 0 ? index : 0),
    size: () => [50, 0],
    coord: ([x, y]: number[]) => [x * 50 + 25, 200 - y * 10],
  };
}

describe("Hours over time", () => {
  it("draws each day with time as a column, its customers stacked, the biggest at the bottom", () => {
    const option = renderChart(MONTH);

    expect((option.xAxis as { data: string[] }).data).toEqual(["1 Dec", "2 Dec", "3 Dec"]);
    const columns = series(option, 0);
    expect(columns).toMatchObject({
      type: "custom",
      data: [
        [0, 8],
        [1, 4],
        [2, 3],
      ],
      encode: { x: 0, y: 1 },
    });
    const renderItem = columns.renderItem as (params: unknown, api: unknown) => unknown;

    // 1 Dec: Granvik's 6 h at the bottom, Acme's 2 h on top; 30 px wide, centred at 25.
    expect(renderItem({ dataIndex: 0 }, renderApi(0))).toEqual({
      type: "group",
      emphasisDisabled: true,
      children: [
        // see-through, then its solid top edge, with a 2 px gap above it
        {
          type: "rect",
          shape: { x: 10, y: 142, width: 30, height: 58, r: 0 },
          style: { fill: "#38bdf8", opacity: 0.35 },
        },
        {
          type: "rect",
          shape: { x: 10, y: 142, width: 30, height: 2, r: 0 },
          style: { fill: "#38bdf8" },
        },
        // the top segment: no gap, its top corners rounded
        {
          type: "rect",
          shape: { x: 10, y: 120, width: 30, height: 20, r: [4, 4, 0, 0] },
          style: { fill: "#f97316", opacity: 0.35 },
        },
        {
          type: "rect",
          shape: { x: 10, y: 120, width: 30, height: 2, r: [2, 2, 0, 0] },
          style: { fill: "#f97316" },
        },
      ],
    });
    // 3 Dec: Acme alone.
    const third = renderItem({ dataIndex: 2 }, renderApi(2)) as { children: { style: object }[] };
    expect(third.children.map((child) => child.style)).toEqual([
      { fill: "#f97316", opacity: 0.35 },
      { fill: "#f97316" },
    ]);
  });

  it("names the customers in a legend, the biggest first", () => {
    renderChart(MONTH);

    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Granvik Logistik",
      "Acme Analytics",
    ]);
    expect(
      screen.getByRole("img", { name: "Hours per day · dashed: 7-day average" }),
    ).toBeInTheDocument();
  });

  it("draws the 7-day average dashed over a halo, labelled at the right", () => {
    const option = renderChart(MONTH);

    // Totals 8, 4 and 3: the means so far.
    const halo = series(option, 1);
    const average = series(option, 2);
    expect(halo).toMatchObject({ type: "line", data: [8, 6, 5], z: 4, silent: true });
    expect(average).toMatchObject({
      type: "line",
      name: "7-day avg",
      z: 5,
      silent: true,
      tooltip: { show: false },
      lineStyle: { color: slate[300], type: [6, 4] },
    });
    const data = average.data as unknown[];
    expect(data.slice(0, 2)).toEqual([8, 6]);
    const last = data[2] as { value: number; label: { formatter: () => string } };
    expect(last.value).toBe(5);
    expect(last.label).toMatchObject({ show: true, position: "top", align: "right" });
    expect(last.label.formatter()).toBe("7-day avg 5.0 h");
  });

  it("shows a column's day, each customer's hours, the total and the average", () => {
    const option = renderChart(MONTH);

    expect(tooltip(option, 0).text).toBe(
      "Tue 1 Dec 2026Granvik Logistik6.0 hAcme Analytics2.0 hTotal8.0 h7-day avg8.0 h",
    );
    // A customer without time that day is left out.
    expect(tooltip(option, 1).text).toBe(
      "Wed 2 Dec 2026Granvik Logistik4.0 hTotal4.0 h7-day avg6.0 h",
    );
    expect(option.tooltip).toMatchObject({ trigger: "axis", confine: true });
  });

  it("shows one customer selected in its colour, without a legend", () => {
    const option = renderChart(
      report({ "2026-12-01": { 2: 2 }, "2026-12-02": { 2: 3 } }),
      "#f97316",
    );

    expect(screen.queryByRole("list")).not.toBeInTheDocument();
    const renderItem = series(option, 0).renderItem as (
      params: unknown,
      api: unknown,
    ) => {
      children: { style: { fill: string } }[];
    };
    const fills = renderItem({ dataIndex: 0 }, renderApi(0)).children.map(
      (child) => child.style.fill,
    );
    expect(fills).toEqual(["#f97316", "#f97316"]);
  });

  it("has no average with one column", () => {
    const option = renderChart(report({ "2026-12-02": { 1: 3 } }));

    expect(option.series).toHaveLength(1);
    expect(tooltip(option, 0).text).toBe("Wed 2 Dec 2026Granvik Logistik3.0 hTotal3.0 h");
  });

  it("draws week columns with a flat line at the average whole week", () => {
    const buckets: Bucket[] = [
      { start: "2026-12-01", end: "2026-12-06", whole: false, hours: { 1: 10 } },
      { start: "2026-12-07", end: "2026-12-13", whole: true, hours: { 1: 30, 2: 10 } },
      { start: "2026-12-14", end: "2026-12-20", whole: true, hours: { 2: 20 } },
      { start: "2026-12-21", end: TODAY, whole: false, hours: {} },
    ];
    const answer = report(
      { "2026-12-01": { 1: 10 }, "2026-12-07": { 1: 30, 2: 10 }, "2026-12-14": { 2: 20 } },
      { over_time: { step: "week", buckets } },
    );
    const option = renderChart(answer);

    expect((option.xAxis as { data: string[] }).data).toEqual(["W49", "W50", "W51", "W52"]);
    expect(option.series).toHaveLength(1);
    const markLine = series(option, 0).markLine as {
      silent: boolean;
      data: { yAxis: number; lineStyle: object; label: { formatter?: () => string } }[];
    };
    expect(markLine.silent).toBe(true);
    expect(markLine.data.map((line) => line.yAxis)).toEqual([30, 30]);
    expect(markLine.data[1].lineStyle).toMatchObject({ color: slate[300], type: [6, 4] });
    expect(markLine.data[1].label.formatter?.()).toBe("Average week 30.0 h");
    expect(tooltip(option, 1).text).toBe(
      "Week 50 · 7 Dec – 13 Dec 2026Granvik Logistik30.0 hAcme Analytics10.0 hTotal40.0 hAverage week30.0 h",
    );
    // An empty week is a column too.
    expect(tooltip(option, 3).text).toBe(
      "Week 52 · 21 Dec – 21 Dec 2026Total0.0 hAverage week30.0 h",
    );
  });

  it("draws past 62 columns one area in one colour", () => {
    const buckets: Bucket[] = Array.from({ length: 63 }, (_, i) => {
      const start = `${2000 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}-01`;
      return { start, end: addDays(start, 27), whole: true, hours: { 1: 100 + i, 2: 1 } };
    });
    const answer = report(
      { "2026-12-01": { 1: 6, 2: 2 } },
      { over_time: { step: "month", buckets } },
    );
    const option = renderChart(answer, "#22c55e");

    expect(screen.queryByRole("list")).not.toBeInTheDocument();
    expect(series(option, 0)).toMatchObject({
      type: "line",
      lineStyle: { color: "#22c55e", width: 2 },
      areaStyle: { color: "#22c55e", opacity: 0.35 },
    });
    expect((series(option, 0).data as number[]).slice(0, 2)).toEqual([101, 102]);
    const { text, element } = tooltip(option, 0);
    expect(text).toBe("January 2000Hours101.0 hAverage month132.0 h");
    const dot = element.children[1].firstElementChild as HTMLElement;
    expect(dot.style.background).toBe("rgb(34, 197, 94)");
  });

  it("shows fewer day labels on a phone, the first and the last among them", () => {
    const hours: Record<string, Hours> = {};
    for (let day = "2026-12-01"; day <= "2026-12-10"; day = addDays(day, 1)) hours[day] = { 1: 1 };
    const interval = (phone: boolean) => {
      const option = renderChart(report(hours), "#fbbf24", phone);
      const axis = option.xAxis as { axisLabel: { interval: (index: number) => boolean } };
      return [...Array(10).keys()].filter((index) => axis.axisLabel.interval(index));
    };

    expect(interval(false)).toEqual([0, 2, 3, 5, 6, 8, 9]);
    expect(interval(true)).toEqual([0, 5, 9]);
  });

  it("says so without time, and draws nothing", () => {
    renderChart(report({}));

    expect(screen.getByText("No time in this range.")).toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(drawn.charts).toEqual([]);
  });

  it("says so without time by week or by month too: no empty columns, no 0 h average", () => {
    const weeks: Bucket[] = [
      { start: "2026-12-01", end: "2026-12-06", whole: false, hours: {} },
      { start: "2026-12-07", end: "2026-12-13", whole: true, hours: {} },
      { start: "2026-12-14", end: "2026-12-20", whole: true, hours: {} },
      { start: "2026-12-21", end: TODAY, whole: false, hours: {} },
    ];
    const months: Bucket[] = [
      { start: "2026-10-01", end: "2026-10-31", whole: true, hours: {} },
      { start: "2026-11-01", end: "2026-11-30", whole: true, hours: {} },
      { start: "2026-12-01", end: TODAY, whole: false, hours: {} },
    ];
    for (const [step, buckets] of [
      ["week", weeks],
      ["month", months],
    ] as const) {
      const { unmount } = render(
        <FluentProvider theme={theme}>
          <HoursOverTime
            series={overTime(report({}, { over_time: { step, buckets } }))}
            color="#fbbf24"
            phone={false}
          />
        </FluentProvider>,
      );

      expect(screen.getByText("No time in this range.")).toBeInTheDocument();
      expect(screen.queryByRole("img")).not.toBeInTheDocument();
      expect(screen.queryByText(/Average/)).not.toBeInTheDocument();
      expect(drawn.charts).toEqual([]);
      unmount();
    }
  });
});
