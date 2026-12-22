import { FluentProvider } from "@fluentui/react-components";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { components } from "../api/schema";
import { theme } from "../theme";
import { ChartCard, ChartsSection } from "./ChartsSection";

type Report = components["schemas"]["Report"];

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
