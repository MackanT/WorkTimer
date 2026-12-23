import { FluentProvider } from "@fluentui/react-components";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { components } from "../api/schema";
import { theme } from "../theme";
import type { EChartProps } from "./charts/EChart";
import { ChartCard, ChartsSection } from "./ChartsSection";

type Report = components["schemas"]["Report"];

// jsdom has no layout for ECharts: each chart is a stand-in that keeps the
// props it was given, which these tests read (Playwright sees them drawn).
const drawn = vi.hoisted(() => ({ charts: [] as EChartProps[] }));
vi.mock("./charts/EChart", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./charts/EChart")>()),
  EChart: (props: EChartProps) => {
    drawn.charts.push(props);
    return <div role="img" aria-label={props.label} />;
  },
}));

beforeEach(() => {
  drawn.charts = [];
});

const REPORT: Report = {
  range: {
    start: "2026-12-01",
    end: "2026-12-21",
    prev_start: "2026-11-01",
    prev_end: "2026-11-21",
    today: "2026-12-21",
    current: true,
    label: { period: "month", first_day: "2026-12-01" },
  },
  customers: [],
  totals: {
    hours: { value: 0, delta: null },
    entries: { value: 0, delta: null },
    active_days: { value: 0, delta: null },
    amounts: { values: [], delta: null },
    bonus: { values: [], delta: null },
  },
  target: { hours_per_day: 8, percent: 100, workdays: 15, hours: 120 },
  days: [],
  over_time: { step: "day", buckets: [] },
  breakdown: [],
  work_items: [],
};

describe("the charts' place", () => {
  it("has the five charts' cards in the mockup's order, each named by its title", () => {
    render(
      <FluentProvider theme={theme}>
        <ChartsSection report={REPORT} selected={[]} onSelect={vi.fn()} />
      </FluentProvider>,
    );

    const titles = [
      "Hours over time",
      "Cumulative vs target",
      "Hours by project",
      "Hours by customer",
      "Top work items",
    ];
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(titles);
    for (const title of titles) {
      expect(screen.getByRole("region", { name: title })).toBeInTheDocument();
    }
  });

  it("puts Hours by project and Hours by customer side by side", () => {
    render(
      <FluentProvider theme={theme}>
        <ChartsSection report={REPORT} selected={[]} onSelect={vi.fn()} />
      </FluentProvider>,
    );

    const byProject = screen.getByRole("region", { name: "Hours by project" });
    const byCustomer = screen.getByRole("region", { name: "Hours by customer" });
    expect(byProject.parentElement).toBe(byCustomer.parentElement);
    expect(screen.getByRole("region", { name: "Hours over time" }).parentElement).not.toBe(
      byProject.parentElement,
    );
  });

  it("gives a card a subtitle and its chart", () => {
    render(
      <FluentProvider theme={theme}>
        <ChartCard title="Hours over time" subtitle="Hours per day">
          <p>the chart</p>
        </ChartCard>
      </FluentProvider>,
    );

    const card = screen.getByRole("region", { name: "Hours over time" });
    expect(card).toHaveTextContent("Hours over timeHours per daythe chart");
  });
});

// The bar charts' report: a breakdown and work items, and no days, so the
// time charts show their empty states and only the bar charts draw.
const CUSTOMERS: Report["customers"] = [
  { id: 1, name: "Granvik Logistik", color: "#38bdf8" },
  { id: 2, name: "Acme Analytics", color: "#f97316" },
  { id: 4, name: "Norrby Media", color: "#e879f9", enabled: false },
].map(({ enabled = true, ...customer }) => ({
  ...customer,
  currency: "SEK",
  expected_work_pct: null,
  enabled,
}));

const BREAKDOWN: Report["breakdown"] = [
  {
    id: 1,
    name: "Granvik Logistik",
    hours: 24.5,
    amount: 0,
    currency: "SEK",
    projects: [
      { id: 11, name: "Route planning", hours: 20, amount: 0 },
      { id: 12, name: "Support", hours: 4.5, amount: 0 },
    ],
  },
  {
    id: 2,
    name: "Acme Analytics",
    hours: 12,
    amount: 0,
    currency: "EUR",
    projects: [{ id: 21, name: "Data pipeline", hours: 12, amount: 0 }],
  },
  {
    id: 4,
    name: "Norrby Media",
    hours: 2,
    amount: 0,
    currency: "SEK",
    projects: [{ id: 41, name: "Campaign site", hours: 2, amount: 0 }],
  },
];

const WITH_BARS: Report = {
  ...REPORT,
  customers: CUSTOMERS,
  breakdown: BREAKDOWN,
  work_items: [{ id: 103, label: "#103 - Checkout flow", customer_id: 2, hours: 6 }],
};

function renderSection(report: Report, selected: number[] = [], onSelect = vi.fn()) {
  render(
    <FluentProvider theme={theme}>
      <ChartsSection report={report} selected={selected} onSelect={onSelect} />
    </FluentProvider>,
  );
  return onSelect;
}

/** The chart drawn in the card named `title`, by its screen reader's summary. */
function chartIn(title: string): EChartProps {
  const summary = screen
    .getByRole("region", { name: title })
    .querySelector("[role='img']")
    ?.getAttribute("aria-label");
  const chart = drawn.charts.find((props) => props.label === summary);
  if (!chart) throw new Error(`${title} draws no chart`);
  return chart;
}

/** The labels of a bar chart's rows, top to bottom. */
function rowLabels(chart: EChartProps): string[] {
  const axis = chart.option.yAxis as {
    data: string[];
    axisLabel: { formatter: (value: string, index: number) => string };
  };
  return axis.data.map((value, index) => axis.axisLabel.formatter(value, index));
}

describe("the bar charts", () => {
  it("draws the projects, the customers and the work items, each named with its customer", () => {
    renderSection(WITH_BARS);

    expect(rowLabels(chartIn("Hours by project"))).toEqual([
      "Route planning · Granvik Logistik",
      "Data pipeline · Acme Analytics",
      "Support · Granvik Logistik",
      "Campaign site · Norrby Media",
    ]);
    expect(rowLabels(chartIn("Hours by customer"))).toEqual([
      "Granvik Logistik",
      "Acme Analytics",
      "Norrby Media",
    ]);
    expect(rowLabels(chartIn("Top work items"))).toEqual(["#103 - Checkout flow · Acme Analytics"]);
    expect(screen.getByRole("region", { name: "Hours by customer" })).toHaveTextContent(
      "Click a customer to show only theirs",
    );
  });

  it("shows only the customer whose bar is clicked, never one the toolbar does not offer", () => {
    const onSelect = renderSection(WITH_BARS);
    const byCustomer = chartIn("Hours by customer");

    byCustomer.onClick?.(1);
    expect(onSelect).toHaveBeenLastCalledWith([2]);
    // Norrby Media is disabled: counted, but not a choice.
    byCustomer.onClick?.(2);
    expect(onSelect).toHaveBeenCalledTimes(1);
    // The other charts are not clickable.
    expect(chartIn("Hours by project").onClick).toBeUndefined();
    expect(chartIn("Top work items").onClick).toBeUndefined();
  });

  it("hides Hours by customer with one customer selected, and names no customer then", () => {
    const one: Report = {
      ...WITH_BARS,
      breakdown: BREAKDOWN.slice(1, 2),
      work_items: WITH_BARS.work_items,
    };
    renderSection(one, [2]);

    expect(screen.queryByRole("region", { name: "Hours by customer" })).not.toBeInTheDocument();
    expect(rowLabels(chartIn("Hours by project"))).toEqual(["Data pipeline"]);
    expect(rowLabels(chartIn("Top work items"))).toEqual(["#103 - Checkout flow"]);
  });

  it("shows Hours by customer with several customers selected", () => {
    renderSection(WITH_BARS, [1, 2]);

    expect(screen.getByRole("region", { name: "Hours by customer" })).toBeInTheDocument();
  });

  it("says what each has none of without time", () => {
    renderSection(REPORT);

    expect(screen.getByRole("region", { name: "Hours by project" })).toHaveTextContent(
      "No projects.",
    );
    expect(screen.getByRole("region", { name: "Hours by customer" })).toHaveTextContent(
      "No data.",
    );
    expect(screen.getByRole("region", { name: "Top work items" })).toHaveTextContent(
      "No linked work items.",
    );
    expect(drawn.charts).toEqual([]);
  });
});

describe("Cumulative vs target's card", () => {
  // Two days with time, so the chart draws; the other charts show their empty states.
  const TIMED: Report = {
    ...REPORT,
    customers: CUSTOMERS,
    days: [
      { date: "2026-12-01", workday: true, hours: { 1: 6 } },
      { date: "2026-12-02", workday: true, hours: { 1: 2 } },
    ],
  };

  it("says what the dashed pace line is, and names its chart so", () => {
    renderSection(TIMED);

    const subtitle = "Dashed: the target, rising each workday (8 h × 100 %)";
    expect(screen.getByRole("region", { name: "Cumulative vs target" })).toHaveTextContent(
      `Cumulative vs target${subtitle}`,
    );
    const chart = chartIn("Cumulative vs target");
    expect(chart.label).toBe(subtitle);
    expect(chart.option.series).toHaveLength(2);
  });

  it.each([
    ["target hours per day", { hours_per_day: 0, percent: 100, workdays: 15, hours: 0 }],
    ["target %", { hours_per_day: 8, percent: 0, workdays: 15, hours: 0 }],
  ])("says nothing of a pace line with a %s of 0", (_, target) => {
    renderSection({ ...TIMED, target });

    expect(screen.getByRole("region", { name: "Cumulative vs target" })).toHaveTextContent(
      /^Cumulative vs target$/,
    );
    const chart = chartIn("Cumulative vs target");
    expect(chart.label).toBe("");
    expect(chart.option.series).toHaveLength(1);
  });
});
