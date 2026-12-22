import { FluentProvider } from "@fluentui/react-components";
import { render, screen } from "@testing-library/react";
import { BarChart, CustomChart, LineChart } from "echarts/charts";
import { GridComponent, MarkLineComponent, TooltipComponent } from "echarts/components";
import { SVGRenderer } from "echarts/renderers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { slate, theme } from "../../theme";
import { ChartEmpty, ChartLegend, EChart, NO_TIME, type ChartOption } from "./EChart";

// jsdom has no layout for ECharts to draw in: the chart it makes is a stand-in
// that records what it is asked to do. What EChart.tsx registers, once when it
// is imported, is kept in a plain list: the config's restoreMocks clears a
// mock's calls before each test.
const echarts = vi.hoisted(() => {
  const registered: unknown[] = [];
  return {
    chart: {
      setOption: vi.fn(),
      resize: vi.fn(),
      dispose: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
      isDisposed: vi.fn(),
    },
    init: vi.fn(),
    registered,
    use: (parts: unknown) => {
      registered.push(parts);
    },
  };
});
vi.mock("echarts/core", () => ({ init: echarts.init, use: echarts.use }));

/** The ResizeObservers made, each with the callback it was given and what it watches. */
let observers: { callback: () => void; watched: Element[]; disconnected: boolean }[] = [];

beforeEach(() => {
  echarts.init.mockReset().mockReturnValue(echarts.chart);
  echarts.chart.setOption.mockReset();
  echarts.chart.resize.mockReset();
  echarts.chart.dispose.mockReset();
  echarts.chart.on.mockReset();
  echarts.chart.off.mockReset();
  echarts.chart.isDisposed.mockReset().mockReturnValue(false);
  observers = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      private entry: (typeof observers)[number];
      constructor(callback: () => void) {
        this.entry = { callback, watched: [], disconnected: false };
        observers.push(this.entry);
      }
      observe(element: Element) {
        this.entry.watched.push(element);
      }
      unobserve() {}
      disconnect() {
        this.entry.disconnected = true;
      }
    },
  );
});

const OPTION: ChartOption = { xAxis: { type: "category", data: ["1 Dec"] }, series: [] };

function renderChart(option: ChartOption = OPTION, onClick?: (index: number) => void) {
  return render(
    <FluentProvider theme={theme}>
      <EChart option={option} height={224} label="Hours per day" onClick={onClick} />
    </FluentProvider>,
  );
}

/** The click handler the chart was given, if any. */
function clickHandler(): ((params: unknown) => void) | undefined {
  const call = echarts.chart.on.mock.calls.find(([event]) => event === "click");
  return call?.[1] as ((params: unknown) => void) | undefined;
}

/** Every colour in an ECharts theme, by the keys that hold one. */
function colours(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((item) => colours(item, out));
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (/color$/i.test(key) && typeof item === "string") out.push(item);
      else colours(item, out);
    }
  }
  return out;
}

describe("a chart", () => {
  it("registers only the parts of ECharts the charts draw with", () => {
    expect(echarts.registered).toEqual([
      [
        BarChart,
        CustomChart,
        LineChart,
        GridComponent,
        MarkLineComponent,
        TooltipComponent,
        SVGRenderer,
      ],
    ]);
  });

  it("is made in SVG in its own element, at its height and the card's width, and drawn", () => {
    renderChart();

    const element = screen.getByRole("img", { name: "Hours per day" });
    expect(element).toHaveStyle({ height: "224px", width: "100%" });
    expect(echarts.init).toHaveBeenCalledTimes(1);
    const [node, , options] = echarts.init.mock.calls[0];
    expect(node).toBe(element);
    expect(options).toEqual({ renderer: "svg" });
    expect(echarts.chart.setOption).toHaveBeenCalledWith(OPTION, { notMerge: true });
  });

  it("takes a new option whole, in the same chart", () => {
    const { rerender } = renderChart();
    const next: ChartOption = { xAxis: { type: "category", data: ["2 Dec"] }, series: [] };

    rerender(
      <FluentProvider theme={theme}>
        <EChart option={next} height={224} label="Hours per day" />
      </FluentProvider>,
    );

    expect(echarts.init).toHaveBeenCalledTimes(1);
    expect(echarts.chart.setOption).toHaveBeenLastCalledWith(next, { notMerge: true });
  });

  it("resizes with its card", () => {
    renderChart();
    const element = screen.getByRole("img", { name: "Hours per day" });

    expect(observers).toHaveLength(1);
    expect(observers[0].watched).toEqual([element]);
    observers[0].callback();

    expect(echarts.chart.resize).toHaveBeenCalledTimes(1);
  });

  it("is disposed when it leaves the page", () => {
    const { unmount } = renderChart();

    unmount();

    expect(echarts.chart.dispose).toHaveBeenCalledTimes(1);
    expect(observers[0].disconnected).toBe(true);
  });

  it("tells a click on a data item or a category's label by its index", () => {
    const onClick = vi.fn();
    renderChart(OPTION, onClick);

    const clicked = clickHandler();
    expect(clicked).toBeDefined();
    clicked?.({ componentType: "series", dataIndex: 2 });
    clicked?.({ componentType: "yAxis", targetType: "axisLabel", dataIndex: 0 });
    clicked?.({ componentType: "yAxis", targetType: "axisName" });

    expect(onClick.mock.calls).toEqual([[2], [0]]);
  });

  it("listens to no click without onClick, and lets go of it when it goes", () => {
    const { rerender } = renderChart();
    expect(clickHandler()).toBeUndefined();

    rerender(
      <FluentProvider theme={theme}>
        <EChart option={OPTION} height={224} label="Hours per day" onClick={vi.fn()} />
      </FluentProvider>,
    );
    const clicked = clickHandler();
    expect(clicked).toBeDefined();

    rerender(
      <FluentProvider theme={theme}>
        <EChart option={OPTION} height={224} label="Hours per day" />
      </FluentProvider>,
    );
    expect(echarts.chart.off).toHaveBeenCalledWith("click", clicked);
  });

  it("draws in the theme's inks: text, axes, grid lines and tooltip never in a series' colour", () => {
    renderChart();
    const chartTheme = echarts.init.mock.calls[0][1];

    const inks = new Set<string>(Object.values(slate));
    const found = colours(chartTheme);
    expect(found.length).toBeGreaterThan(5);
    for (const colour of found) expect(inks.has(colour) || colour === "transparent").toBe(true);
    expect(chartTheme).toMatchObject({
      backgroundColor: "transparent",
      textStyle: { color: slate[300], fontFamily: theme.fontFamilyBase },
      categoryAxis: {
        axisLabel: { color: slate[400] },
        axisLine: { lineStyle: { color: slate[600] } },
      },
      valueAxis: { splitLine: { lineStyle: { color: slate[700] } } },
      tooltip: { backgroundColor: slate[900], borderColor: slate[600] },
    });
  });
});

describe("a chart's legend and empty state", () => {
  it("lists the customers in order, each with its colour", () => {
    render(
      <FluentProvider theme={theme}>
        <ChartLegend
          groups={[
            { key: "customer-2", name: "Granvik Logistik", color: "#38bdf8", ids: [2] },
            { key: "other", name: "Other (2 customers)", color: "#94a3b8", ids: [1, 3] },
          ]}
        />
      </FluentProvider>,
    );

    const items = screen.getAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Granvik Logistik",
      "Other (2 customers)",
    ]);
    expect(items[0].querySelector("span")).toHaveStyle({ backgroundColor: "#38bdf8" });
    expect(items[1].querySelector("span")).toHaveStyle({ backgroundColor: "#94a3b8" });
  });

  it("says there is no time", () => {
    render(
      <FluentProvider theme={theme}>
        <ChartEmpty />
      </FluentProvider>,
    );

    expect(screen.getByText(NO_TIME)).toBeInTheDocument();
    expect(NO_TIME).toBe("No time in this range.");
  });

  it("says what a chart has none of, in its own words", () => {
    render(
      <FluentProvider theme={theme}>
        <ChartEmpty text="No projects." />
      </FluentProvider>,
    );

    expect(screen.getByText("No projects.")).toBeInTheDocument();
    expect(screen.queryByText(NO_TIME)).not.toBeInTheDocument();
  });
});
