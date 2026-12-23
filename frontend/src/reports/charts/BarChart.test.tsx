import { FluentProvider } from "@fluentui/react-components";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { slate, theme } from "../../theme";
import { BarChart } from "./BarChart";
import type { ChartOption, EChartProps } from "./EChart";
import { NO_COLOR, type Bar } from "./series";

// jsdom has no layout for ECharts: the chart is a stand-in that keeps the
// props it was given, which these tests read (Playwright sees it drawn).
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

function bar(
  key: string,
  label: string,
  hours: number,
  color: string,
  more: Partial<Bar> = {},
): Bar {
  return {
    key,
    label,
    hours,
    customerId: 1,
    color,
    tooltip: {
      title: label.split(" · ")[0],
      lines: [{ name: label.split(" · ")[1] ?? "Hours", value: `${hours.toFixed(1)} h`, color }],
    },
    pickable: false,
    ...more,
  };
}

const PROJECTS = [
  bar("project-11", "Route planning · Granvik Logistik", 20, "#38bdf8"),
  bar("project-21", "Data pipeline · Acme Analytics", 12.5, "#f97316"),
  bar("project-31", "Website · Tallbacka Bygg", 0.1, NO_COLOR),
];

function renderChart(props: Partial<Parameters<typeof BarChart>[0]> = {}) {
  render(
    <FluentProvider theme={theme}>
      <BarChart bars={PROJECTS} labelWidth={220} empty="No projects." {...props} />
    </FluentProvider>,
  );
  return drawn.charts.at(-1) as EChartProps;
}

type Axis = Record<string, never>;

/** The option's one bar series, as a plain object. */
function barSeries(option: ChartOption) {
  return (option.series as Record<string, unknown>[])[0] as {
    type: string;
    barWidth: number;
    barMinHeight: number;
    emphasis: object;
    cursor?: string;
    label: { show: boolean; position: string; color: string; formatter: (p: object) => string };
    data: { value: number; cursor: string; itemStyle: { color: string; borderRadius: number[] } }[];
  };
}

/** The tooltip's text for row `index`. */
function tooltip(option: ChartOption, index: number): string {
  const formatter = (option.tooltip as { formatter: (params: unknown) => string }).formatter;
  const element = document.createElement("div");
  element.innerHTML = formatter([{ dataIndex: index }]);
  return element.textContent ?? "";
}

describe("a bar chart", () => {
  it("draws a row per bar, the most hours at the top, each in its customer's colour", () => {
    const { option, height, label } = renderChart();

    // The mockup's 30 px rows, and what it shows for a screen reader.
    expect(height).toBe(90);
    expect(label).toBe(
      "Route planning · Granvik Logistik 20.0 h, Data pipeline · Acme Analytics 12.5 h, " +
        "Website · Tallbacka Bygg 0.1 h",
    );
    const yAxis = option.yAxis as Axis;
    expect(yAxis).toMatchObject({
      type: "category",
      inverse: true,
      data: ["0", "1", "2"],
      triggerEvent: false,
      axisLabel: {
        interval: 0,
        width: 220,
        overflow: "truncate",
        ellipsis: "…",
        color: slate[300],
      },
    });
    const formatter = (yAxis.axisLabel as { formatter: (value: string, index: number) => string })
      .formatter;
    expect([0, 1, 2].map((index) => formatter(String(index), index))).toEqual(
      PROJECTS.map((project) => project.label),
    );
    expect(option.xAxis).toMatchObject({ type: "value", show: false, min: 0 });
    // The labels' column and the gap after it, the same whatever the labels' length.
    expect(option.grid).toMatchObject({ left: 230, outerBoundsMode: "none" });

    const series = barSeries(option);
    expect(series).toMatchObject({
      type: "bar",
      barWidth: 14,
      barMinHeight: 3,
      emphasis: { disabled: true },
    });
    expect(series.data.map((item) => [item.value, item.itemStyle.color])).toEqual([
      [20, "#38bdf8"],
      [12.5, "#f97316"],
      [0.1, NO_COLOR],
    ]);
    expect(series.data[0].itemStyle.borderRadius).toEqual([0, 4, 4, 0]);
  });

  it("shows each bar's hours at its end", () => {
    const series = barSeries(renderChart().option);

    expect(series.label).toMatchObject({ show: true, position: "right", color: slate[100] });
    expect(series.label.formatter({ value: 12.34 })).toBe("12.3 h");
    expect(series.label.formatter({ value: 1234 })).toBe("1,234.0 h");
  });

  it("names the bar, its customer and its hours in the tooltip of the row under the pointer", () => {
    const { option } = renderChart();

    expect(option.tooltip).toMatchObject({
      trigger: "axis",
      confine: true,
      className: "wt-chart-tooltip",
      axisPointer: { type: "shadow" },
    });
    expect(tooltip(option, 1)).toBe("Data pipelineAcme Analytics12.5 h");
    expect(tooltip(option, 9)).toBe("");
  });

  it("is not clickable without onPick", () => {
    const { option, onClick } = renderChart();

    expect(onClick).toBeUndefined();
    expect(barSeries(option).data.map((item) => item.cursor)).toEqual([
      "default",
      "default",
      "default",
    ]);
  });

  it("picks a pickable bar or its label on a click, and no other", () => {
    const onPick = vi.fn();
    const customers = [
      bar("customer-2", "Acme Analytics", 30, "#f97316", { customerId: 2, pickable: true }),
      bar("customer-4", "Norrby Media", 5, "#e879f9", { customerId: 4 }),
    ];
    const { option, onClick } = renderChart({ bars: customers, onPick });

    expect(option.yAxis).toMatchObject({ triggerEvent: true });
    expect(barSeries(option).data.map((item) => item.cursor)).toEqual(["pointer", "default"]);
    onClick?.(0);
    onClick?.(1);
    onClick?.(5);

    expect(onPick.mock.calls).toEqual([[customers[0]]]);
  });

  it("says so without bars, and draws nothing", () => {
    renderChart({ bars: [], empty: "No linked work items." });

    expect(screen.getByText("No linked work items.")).toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(drawn.charts).toEqual([]);
  });
});
