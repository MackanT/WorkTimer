import { FluentProvider } from "@fluentui/react-components";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { components } from "../../api/schema";
import { slate, theme } from "../../theme";
import { addDays, dayNumber } from "../format";
import { CumulativeChart } from "./CumulativeChart";
import type { ChartOption, EChartProps } from "./EChart";
import { cumulative } from "./series";

type Report = components["schemas"]["Report"];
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

/**
 * December to date, or the days `range` gives, with these hours per day;
 * Granvik and Acme have colours, Tallbacka none. The target is 8 h a workday
 * at 50 %, unless `target` says.
 */
function report(
  hours: Record<string, Hours>,
  target?: Report["target"],
  range: [string, string] = ["2026-12-01", TODAY],
): Report {
  const [start, end] = range;
  const days: Report["days"] = [];
  for (let day = start; day <= end; day = addDays(day, 1)) {
    days.push({ date: day, workday: (dayNumber(day) + 3) % 7 < 5, hours: hours[day] ?? {} });
  }
  const customer = (id: number, name: string, color: string | null) => ({
    id,
    name,
    color,
    currency: "SEK",
    expected_work_pct: null,
    enabled: true,
  });
  return {
    range: {
      start,
      end,
      prev_start: "2026-11-01",
      prev_end: "2026-11-21",
      today: TODAY,
      current: end === TODAY,
      label: { period: "month", first_day: start },
    },
    customers: [
      customer(1, "Granvik Logistik", "#38bdf8"),
      customer(2, "Acme Analytics", "#f97316"),
      customer(3, "Tallbacka Bygg", null),
    ],
    totals: {
      hours: { value: 0, delta: null },
      entries: { value: 0, delta: null },
      active_days: { value: 0, delta: null },
      amounts: { values: [], delta: null },
      bonus: { values: [], delta: null },
    },
    target: target ?? { hours_per_day: 8, percent: 50, workdays: 15, hours: 60 },
    days,
    over_time: { step: "day", buckets: [] },
    breakdown: [],
    work_items: [],
  };
}

// Tue 1, Wed 2 and Mon 7 December: 1, 2 and 5 workdays from the start, at 4 h each.
const MONTH = report({
  "2026-12-01": { 1: 6, 3: 1 },
  "2026-12-02": { 2: 2 },
  "2026-12-07": { 1: 4, 2: 1 },
});

function renderChart(answer: Report) {
  render(
    <FluentProvider theme={theme}>
      <CumulativeChart series={cumulative(answer)} phone={false} />
    </FluentProvider>,
  );
  return drawn.charts.at(-1)?.option as ChartOption;
}

function allSeries(option: ChartOption) {
  return option.series as Record<string, never>[];
}

function tooltip(option: ChartOption, index: number): string {
  const formatter = (option.tooltip as { formatter: (params: unknown) => string }).formatter;
  const element = document.createElement("div");
  element.innerHTML = formatter([{ dataIndex: index }]);
  return element.textContent ?? "";
}

describe("Cumulative vs target", () => {
  it("stacks each customer's hours so far, the biggest at the bottom, see-through under a solid line", () => {
    const option = renderChart(MONTH);

    expect((option.xAxis as { data: string[] }).data).toEqual(["1 Dec", "2 Dec", "7 Dec"]);
    const areas = allSeries(option).slice(0, 3);
    expect(areas.map((area) => area.name)).toEqual([
      "Granvik Logistik",
      "Acme Analytics",
      "Tallbacka Bygg",
    ]);
    expect(areas[0]).toMatchObject({
      type: "line",
      stack: "hours",
      data: [6, 6, 10],
      symbol: "none",
      lineStyle: { color: "#38bdf8", width: 2 },
      areaStyle: { color: "#38bdf8", opacity: 0.35 },
    });
    expect(areas[1]).toMatchObject({ stack: "hours", data: [0, 2, 3] });
    // Without a colour of its own: light grey.
    expect(areas[2]).toMatchObject({
      stack: "hours",
      data: [1, 1, 1],
      lineStyle: { color: "#cbd5e1" },
      areaStyle: { color: "#cbd5e1" },
    });
  });

  it("draws the target as a dashed pace line rising each workday, labelled at the right", () => {
    const option = renderChart(MONTH);

    const pace = allSeries(option)[3];
    expect(pace).toMatchObject({
      type: "line",
      name: "Target",
      silent: true,
      tooltip: { show: false },
      lineStyle: { color: slate[400], type: [6, 4] },
    });
    expect(pace.stack).toBeUndefined();
    const data = pace.data as unknown[];
    expect(data.slice(0, 2)).toEqual([4, 8]);
    const last = data[2] as { value: number; label: { formatter: () => string } };
    expect(last.value).toBe(20);
    expect(last.label.formatter()).toBe("Target 60 h");
  });

  it("shows a day's hours so far per customer, the total so far and the target by then", () => {
    const option = renderChart(MONTH);

    expect(tooltip(option, 1)).toBe(
      "Wed 2 Dec 2026Granvik Logistik6.0 hAcme Analytics2.0 hTallbacka Bygg1.0 hTotal so far9.0 hTarget by then8.0 h",
    );
    // A customer without hours so far is left out.
    expect(tooltip(option, 0)).toBe(
      "Tue 1 Dec 2026Granvik Logistik6.0 hTallbacka Bygg1.0 hTotal so far7.0 hTarget by then4.0 h",
    );
    expect(option.tooltip).toMatchObject({ trigger: "axis", confine: true });
  });

  it("names the customers in a legend with two or more", () => {
    renderChart(MONTH);

    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Granvik Logistik",
      "Acme Analytics",
      "Tallbacka Bygg",
    ]);
    expect(
      screen.getByRole("img", { name: "Dashed: the target, rising each workday (8 h × 50 %)" }),
    ).toBeInTheDocument();
  });

  it("shows one customer in its colour, without a legend", () => {
    const option = renderChart(report({ "2026-12-01": { 2: 3 }, "2026-12-02": { 2: 2 } }));

    expect(screen.queryByRole("list")).not.toBeInTheDocument();
    const [area, pace] = allSeries(option);
    expect(area).toMatchObject({
      name: "Acme Analytics",
      areaStyle: { color: "#f97316" },
      data: [3, 5],
    });
    expect(pace.name).toBe("Target");
    expect(option.series).toHaveLength(2);
  });

  it.each([
    ["target hours per day", { hours_per_day: 0, percent: 50, workdays: 15, hours: 0 }],
    ["target %", { hours_per_day: 8, percent: 0, workdays: 15, hours: 0 }],
  ])("draws no pace line with a %s of 0: no target", (_, target) => {
    const option = renderChart(
      report(
        { "2026-12-01": { 1: 6, 3: 1 }, "2026-12-02": { 2: 2 }, "2026-12-07": { 1: 4 } },
        target,
      ),
    );

    const series = allSeries(option);
    expect(series.map((one) => one.name)).toEqual([
      "Granvik Logistik",
      "Acme Analytics",
      "Tallbacka Bygg",
    ]);
    expect(series.every((one) => one.stack === "hours")).toBe(true);
    expect(tooltip(option, 1)).toBe(
      "Wed 2 Dec 2026Granvik Logistik6.0 hAcme Analytics2.0 hTallbacka Bygg1.0 hTotal so far9.0 h",
    );
    // Its name follows the subtitle, which says nothing of a pace line.
    expect(screen.getByRole("img")).toHaveAttribute("aria-label", "");
  });

  it("draws a real target's pace line at 0 before the range's first workday", () => {
    // August 2026 starts on a Saturday: time on the weekend of 1 and 2 only.
    const option = renderChart(
      report(
        { "2026-08-01": { 1: 3 }, "2026-08-02": { 1: 2 } },
        { hours_per_day: 8, percent: 100, workdays: 21, hours: 168 },
        ["2026-08-01", "2026-08-31"],
      ),
    );

    const [area, pace] = allSeries(option);
    expect(area).toMatchObject({ name: "Granvik Logistik", data: [3, 5] });
    expect(pace).toMatchObject({ name: "Target", lineStyle: { type: [6, 4] } });
    const data = pace.data as unknown[];
    expect(data[0]).toBe(0);
    const last = data[1] as { value: number; label: { formatter: () => string } };
    expect(last.value).toBe(0);
    expect(last.label.formatter()).toBe("Target 168 h");
    expect(tooltip(option, 1)).toBe(
      "Sun 2 Aug 2026Granvik Logistik5.0 hTotal so far5.0 hTarget by then0.0 h",
    );
    expect(
      screen.getByRole("img", { name: "Dashed: the target, rising each workday (8 h × 100 %)" }),
    ).toBeInTheDocument();
  });

  it("marks a single day's point, which draws no line", () => {
    const option = renderChart(report({ "2026-12-02": { 1: 3 } }));

    expect(allSeries(option)[0]).toMatchObject({ symbol: "circle", data: [3] });
  });

  it("says so without time, and draws nothing", () => {
    renderChart(report({}));

    expect(screen.getByText("No time in this range.")).toBeInTheDocument();
    expect(drawn.charts).toEqual([]);
  });
});
