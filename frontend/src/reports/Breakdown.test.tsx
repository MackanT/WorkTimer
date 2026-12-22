import { FluentProvider } from "@fluentui/react-components";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import type { components } from "../api/schema";
import { theme } from "../theme";
import { Breakdown, NO_TIME_TEXT } from "./Breakdown";
import { DEFAULT_SORT, nextSort, type BreakdownSort } from "./csv";

type Report = components["schemas"]["Report"];

/** Granvik Logistik (SEK, coloured) most, then Tallbacka Bygg (SEK, no colour), then Acme (EUR). */
function report(): Report {
  const customer = (id: number, name: string, currency: string, color: string | null) => ({
    id,
    name,
    color,
    currency,
    expected_work_pct: null,
    enabled: true,
  });
  return {
    range: {
      start: "2026-12-01",
      end: "2026-12-21",
      prev_start: "2026-11-01",
      prev_end: "2026-11-21",
      today: "2026-12-21",
      current: true,
      label: { period: "month", first_day: "2026-12-01" },
    },
    customers: [
      customer(1, "Acme Analytics", "EUR", "#f97316"),
      customer(2, "Granvik Logistik", "SEK", "#38bdf8"),
      customer(3, "Tallbacka Bygg", "SEK", null),
    ],
    totals: {
      hours: { value: 1250, delta: null },
      entries: { value: 20, delta: null },
      active_days: { value: 15, delta: null },
      amounts: {
        values: [
          { currency: "EUR", amount: 23750 },
          { currency: "SEK", amount: 1068750 },
        ],
        delta: null,
      },
      bonus: { values: [], delta: null },
    },
    target: { hours_per_day: 8, percent: 100, workdays: 15, hours: 120 },
    days: [],
    over_time: { step: "day", buckets: [] },
    breakdown: [
      {
        id: 2,
        name: "Granvik Logistik",
        currency: "SEK",
        hours: 750,
        amount: 787500,
        projects: [
          { id: 21, name: "Route planning", hours: 500, amount: 525000 },
          { id: 22, name: "Support", hours: 250, amount: 262500 },
        ],
      },
      {
        id: 3,
        name: "Tallbacka Bygg",
        currency: "SEK",
        hours: 250,
        amount: 281250.4,
        projects: [{ id: 31, name: "Website", hours: 250, amount: 281250.4 }],
      },
      {
        id: 1,
        name: "Acme Analytics",
        currency: "EUR",
        hours: 250,
        amount: 23750,
        projects: [{ id: 11, name: "Workshops", hours: 250, amount: 23750 }],
      },
    ],
    work_items: [],
  };
}

/** The table with the page's sort in its own state, as ReportsPage holds it. */
function Sorted({ value }: { value: Report }) {
  const [sort, setSort] = useState<BreakdownSort>(DEFAULT_SORT);
  return <Breakdown report={value} sort={sort} onSort={(key) => setSort(nextSort(sort, key))} />;
}

function renderTable(value = report()) {
  render(
    <FluentProvider theme={theme}>
      <Sorted value={value} />
    </FluentProvider>,
  );
}

function table() {
  return screen.getByRole("table", { name: "Breakdown" });
}

/** The text of a row's cells, its header cell first. */
function cells(row: HTMLElement): string[] {
  return [...row.querySelectorAll("th, td")].map((cell) => cell.textContent ?? "");
}

/** The body's rows, each its cells' text. */
function bodyRows(): string[][] {
  const [, body] = within(table()).getAllByRole("rowgroup");
  return within(body)
    .getAllByRole("row")
    .map((row) => cells(row));
}

function header(name: string) {
  return within(table()).getByRole("columnheader", { name: new RegExp(`^${name}`) });
}

describe("the breakdown", () => {
  it("lists each customer, then its projects, with hours, amount and share", () => {
    renderTable();

    expect(screen.getByRole("heading", { level: 2, name: "Breakdown" })).toBeInTheDocument();
    expect(bodyRows()).toEqual([
      ["Granvik Logistik", "750.00", "787,500 SEK", "60 %"],
      ["Route planning", "500.00", "525,000 SEK", "40 %"],
      ["Support", "250.00", "262,500 SEK", "20 %"],
      ["Tallbacka Bygg", "250.00", "281,250 SEK", "20 %"],
      ["Website", "250.00", "281,250 SEK", "20 %"],
      ["Acme Analytics", "250.00", "23,750 EUR", "20 %"],
      ["Workshops", "250.00", "23,750 EUR", "20 %"],
    ]);
  });

  it("gives each customer its dot in its colour, an empty one without", () => {
    renderTable();

    const dot = (name: string) =>
      screen.getByRole("rowheader", { name }).querySelector<HTMLElement>("[data-dot]");
    expect(dot("Granvik Logistik")).toHaveStyle({ backgroundColor: "#38bdf8" });
    expect(dot("Acme Analytics")).toHaveStyle({ backgroundColor: "#f97316" });
    expect(dot("Tallbacka Bygg")?.style.backgroundColor).toBe("transparent");
    expect(dot("Support")).toBeNull(); // projects have none
  });

  it("totals the hours, the amounts per currency and 100 %", () => {
    renderTable();

    const [, , foot] = within(table()).getAllByRole("rowgroup");
    expect(cells(foot)).toEqual([
      "Total",
      "1,250.00",
      "23,750 EUR · 1,068,750 SEK",
      "100 %",
    ]);
  });

  it("opens sorted by hours, most first", () => {
    renderTable();

    expect(header("Hours")).toHaveAttribute("aria-sort", "descending");
    expect(header("Customer / Project")).toHaveAttribute("aria-sort", "none");
    expect(header("Share")).toHaveAttribute("aria-sort", "none");
    expect(header("Hours")).toHaveTextContent("Hours↓");
  });

  it("sorts by a header's click, projects within their customer, and turns around", async () => {
    const user = userEvent.setup();
    renderTable();

    await user.click(within(header("Customer / Project")).getByRole("button"));

    expect(header("Customer / Project")).toHaveAttribute("aria-sort", "ascending");
    expect(header("Hours")).toHaveAttribute("aria-sort", "none");
    expect(bodyRows().map(([name]) => name)).toEqual([
      "Acme Analytics",
      "Workshops",
      "Granvik Logistik",
      "Route planning",
      "Support",
      "Tallbacka Bygg",
      "Website",
    ]);

    await user.click(within(header("Customer / Project")).getByRole("button"));

    expect(header("Customer / Project")).toHaveAttribute("aria-sort", "descending");
    expect(bodyRows().map(([name]) => name)).toEqual([
      "Tallbacka Bygg",
      "Website",
      "Granvik Logistik",
      "Support",
      "Route planning",
      "Acme Analytics",
      "Workshops",
    ]);

    await user.click(within(header("Share")).getByRole("button"));
    expect(header("Share")).toHaveAttribute("aria-sort", "descending");
    await user.click(within(header("Share")).getByRole("button"));
    expect(header("Share")).toHaveAttribute("aria-sort", "ascending");
    expect(bodyRows()[0][0]).toBe("Tallbacka Bygg"); // ties keep the API's order
    expect(bodyRows().at(-3)?.[0]).toBe("Granvik Logistik");
  });

  it("does not sort by amount, which mixes currencies", () => {
    renderTable();

    const amount = header("Amount");
    expect(amount).not.toHaveAttribute("aria-sort");
    expect(within(amount).queryByRole("button")).not.toBeInTheDocument();
  });

  it("keeps its header and Total row without time, and says so under them, as the mockup", () => {
    const empty = report();
    renderTable({
      ...empty,
      totals: {
        ...empty.totals,
        hours: { value: 0, delta: null },
        amounts: { values: [], delta: null },
      },
      breakdown: [],
    });

    expect(
      within(table())
        .getAllByRole("columnheader")
        .map((cell) => cell.textContent),
    ).toEqual(["Customer / Project", "Hours↓", "Amount", "Share"]);
    const [, body, foot] = within(table()).getAllByRole("rowgroup");
    expect(within(body).queryAllByRole("row")).toEqual([]);
    expect(cells(foot)).toEqual(["Total", "0.00", "0", ""]);
    const note = screen.getByText(NO_TIME_TEXT);
    // Under the table, inside the card.
    expect(table().compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(table().contains(note)).toBe(false);
    expect(screen.getByRole("region", { name: "Breakdown" })).toContainElement(note);
  });

  it("says nothing of an empty range while it has time", () => {
    renderTable();

    expect(screen.queryByText(NO_TIME_TEXT)).not.toBeInTheDocument();
  });
});
