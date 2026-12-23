import { FluentProvider, tabClassNames } from "@fluentui/react-components";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { theme } from "../theme";
import type { ReportRange } from "./format";
import { ALL_CUSTOMERS, ReportToolbar, type ReportToolbarProps } from "./ReportToolbar";
import type { ReportCustomer, Selection } from "./useReport";

const TODAY = "2026-12-21"; // a Monday

/** The range of `selection` as the API answers it, today being TODAY. */
function rangeOf(selection: Selection): ReportRange {
  const ranges: Record<string, [string, string, boolean]> = {
    "month 0": ["2026-12-01", TODAY, true],
    "month -1": ["2026-11-01", "2026-11-30", false],
    "week 0": [TODAY, TODAY, true],
  };
  const [start, end, current] =
    selection.period === "custom"
      ? [selection.start, selection.end, selection.end === TODAY]
      : ranges[`${selection.period} ${selection.offset}`];
  return {
    start,
    end,
    prev_start: start,
    prev_end: end,
    today: TODAY,
    current,
    label: { period: selection.period, first_day: start },
  };
}

function customer(id: number, name: string, color: string | null): ReportCustomer {
  return { id, name, color, currency: "SEK", expected_work_pct: null, enabled: true };
}

const CUSTOMERS = [
  customer(1, "Acme Analytics", "#f97316"),
  customer(2, "Granvik Logistik", "#38bdf8"),
  customer(3, "Tallbacka Bygg", null),
];

function renderToolbar(props: Partial<ReportToolbarProps> = {}) {
  const handlers = { onCustomers: vi.fn(), onSelection: vi.fn(), onCsv: vi.fn() };
  const selection = props.selection ?? { period: "month", offset: 0 };
  render(
    <FluentProvider theme={theme}>
      <ReportToolbar
        selection={selection}
        range={rangeOf(selection)}
        customers={CUSTOMERS}
        selected={[]}
        {...handlers}
        {...props}
      />
    </FluentProvider>,
  );
  return handlers;
}

/** A tab's label (Fluent draws it twice, the second copy hidden, to reserve its bold width). */
function label(tab: HTMLElement): string | null | undefined {
  return tab.querySelector(`.${tabClassNames.content}`)?.textContent;
}

function tab(name: string) {
  return screen.getAllByRole("tab").find((t) => label(t) === name)!;
}

describe("the period", () => {
  it("is Day, Week, Month, Year or Custom, the one shown selected", () => {
    renderToolbar();

    expect(screen.getByRole("tablist", { name: "Period" })).toBeInTheDocument();
    expect(screen.getAllByRole("tab").map(label)).toEqual([
      "Day",
      "Week",
      "Month",
      "Year",
      "Custom",
    ]);
    expect(tab("Month")).toHaveAttribute("aria-selected", "true");
  });

  it("starts at the current one when chosen", async () => {
    const user = userEvent.setup();
    const { onSelection } = renderToolbar({
      selection: { period: "month", offset: -1 },
    });

    await user.click(tab("Week"));

    expect(onSelection).toHaveBeenCalledWith({ period: "week", offset: 0 });
  });

  it("turns Custom on with the range shown", async () => {
    const user = userEvent.setup();
    const { onSelection } = renderToolbar();

    await user.click(tab("Custom"));

    expect(onSelection).toHaveBeenCalledWith({
      period: "custom",
      start: "2026-12-01",
      end: TODAY,
    });
  });

  it("offers no Custom before a range is known", () => {
    renderToolbar({ range: undefined });

    expect(tab("Custom")).toBeDisabled();
    expect(screen.getByText("…")).toBeInTheDocument();
  });
});

describe("stepping", () => {
  it("names the range as the mockup does", () => {
    renderToolbar();
    expect(screen.getByText("December 2026 · to date")).toBeInTheDocument();
  });

  it("names a current week from its Monday to today", () => {
    renderToolbar({ selection: { period: "week", offset: 0 } });
    expect(screen.getByText("Week 52 · 21 Dec – today")).toBeInTheDocument();
  });

  it("steps back a period with ‹", async () => {
    const user = userEvent.setup();
    const { onSelection } = renderToolbar();

    await user.click(screen.getByRole("button", { name: "Previous month" }));

    expect(onSelection).toHaveBeenCalledWith({ period: "month", offset: -1 });
  });

  it("disables › at the current period, and says why", async () => {
    const user = userEvent.setup();
    const { onSelection } = renderToolbar();

    const next = screen.getByRole("button", { name: "No later month: this one runs to today" });
    expect(next).toHaveAttribute("aria-disabled", "true");
    await user.click(next);

    expect(onSelection).not.toHaveBeenCalled();
  });

  it("steps on from a past period with ›", async () => {
    const user = userEvent.setup();
    const { onSelection } = renderToolbar({ selection: { period: "month", offset: -1 } });

    expect(screen.getByText("November 2026")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next month" }));

    expect(onSelection).toHaveBeenCalledWith({ period: "month", offset: 0 });
  });

  it("steps a custom range by its own length, and not past today", async () => {
    const user = userEvent.setup();
    const { onSelection } = renderToolbar({
      selection: { period: "custom", start: "2026-11-22", end: "2026-12-01" },
    });

    await user.click(screen.getByRole("button", { name: "Previous range" }));
    expect(onSelection).toHaveBeenLastCalledWith({
      period: "custom",
      start: "2026-11-12",
      end: "2026-11-21",
    });

    await user.click(screen.getByRole("button", { name: "Next range" }));
    expect(onSelection).toHaveBeenLastCalledWith({
      period: "custom",
      start: "2026-12-02",
      end: "2026-12-11",
    });
  });

  it("disables › for a custom range that ends today", () => {
    renderToolbar({ selection: { period: "custom", start: "2026-12-01", end: TODAY } });

    expect(
      screen.getByRole("button", { name: "No later range: this one runs to today" }),
    ).toHaveAttribute("aria-disabled", "true");
  });

  it("disables ‹ where the range before would start before 1900", () => {
    renderToolbar({ selection: { period: "custom", start: "1900-01-01", end: "1900-01-31" } });

    expect(
      screen.getByRole("button", { name: "No earlier range: reports start in 1900" }),
    ).toHaveAttribute("aria-disabled", "true");
  });
});

describe("Custom's dates", () => {
  const CUSTOM: Selection = { period: "custom", start: "2026-11-01", end: "2026-11-30" };

  it("show the range, never past today", () => {
    renderToolbar({ selection: CUSTOM });

    const from = screen.getByLabelText("From");
    const to = screen.getByLabelText("To");
    expect(from).toHaveValue("2026-11-01");
    expect(to).toHaveValue("2026-11-30");
    expect(from).toHaveAttribute("max", TODAY);
    expect(to).toHaveAttribute("max", TODAY);
    expect(screen.queryByText("November 2026")).not.toBeInTheDocument();
  });

  it("pick a new range, the other end following a pick that passes it", () => {
    const { onSelection } = renderToolbar({ selection: CUSTOM });

    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-11-10" } });
    expect(onSelection).toHaveBeenLastCalledWith({
      period: "custom",
      start: "2026-11-10",
      end: "2026-11-30",
    });

    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-12-05" } });
    expect(onSelection).toHaveBeenLastCalledWith({
      period: "custom",
      start: "2026-12-05",
      end: "2026-12-05",
    });
  });

  it("do not take a day after today, nor one being typed", () => {
    const { onSelection } = renderToolbar({ selection: CUSTOM });

    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-12-22" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "0002-12-01" } });

    expect(onSelection).not.toHaveBeenCalled();
  });
});

describe("the customers", () => {
  // The list sits in a focus-trapping popover, which Tabster can leave
  // aria-hidden on a slow test worker (src/test/overlays.ts): its queries take
  // `hidden: true`.
  const LIST = { name: "Customers", hidden: true } as const;

  async function openList(user: ReturnType<typeof userEvent.setup>, name = ALL_CUSTOMERS) {
    await user.click(screen.getByRole("button", { name: `Customers: ${name}` }));
    return screen.findByRole("group", LIST);
  }

  it("start as all customers, and list each with its dot", async () => {
    const user = userEvent.setup();
    renderToolbar();

    const list = await openList(user);

    const boxes = within(list).getAllByRole("checkbox", { hidden: true });
    const names = ["Acme Analytics", "Granvik Logistik", "Tallbacka Bygg"];
    expect(boxes).toHaveLength(names.length);
    for (const [i, name] of names.entries()) {
      expect(boxes[i]).toHaveAccessibleName(name);
      expect(boxes[i]).not.toBeChecked();
    }
    const dot = (name: string) => within(list).getByText(name).querySelector("span");
    expect(dot("Acme Analytics")).toHaveStyle({ backgroundColor: "#f97316" });
    expect(dot("Tallbacka Bygg")?.style.backgroundColor).toBe("transparent");
  });

  it("show the page for a ticked customer at once, in the list's order", async () => {
    const user = userEvent.setup();
    const { onCustomers } = renderToolbar({ selected: [2] });

    const list = await openList(user, "Granvik Logistik");
    const granvik = within(list).getByRole("checkbox", { name: "Granvik Logistik", hidden: true });
    expect(granvik).toBeChecked();
    await user.click(within(list).getByRole("checkbox", { name: "Acme Analytics", hidden: true }));

    expect(onCustomers).toHaveBeenCalledWith([1, 2]);
  });

  it("untick a customer", async () => {
    const user = userEvent.setup();
    const { onCustomers } = renderToolbar({ selected: [1, 2] });

    const list = await openList(user, "Acme Analytics, Granvik Logistik");
    await user.click(within(list).getByRole("checkbox", { name: "Acme Analytics", hidden: true }));

    expect(onCustomers).toHaveBeenCalledWith([2]);
  });

  it("go back to all with All customers, which closes the list", async () => {
    const user = userEvent.setup();
    const { onCustomers } = renderToolbar({ selected: [1] });

    const list = await openList(user, "Acme Analytics");
    await user.click(within(list).getByRole("button", { name: ALL_CUSTOMERS, hidden: true }));

    expect(onCustomers).toHaveBeenCalledWith([]);
    await waitFor(() => expect(screen.queryByRole("group", LIST)).toBeNull());
  });

  it("close with Done", async () => {
    const user = userEvent.setup();
    renderToolbar();

    const list = await openList(user);
    await user.click(within(list).getByRole("button", { name: "Done", hidden: true }));

    await waitFor(() => expect(screen.queryByRole("group", LIST)).toBeNull());
  });

  it("name three or more by their count", () => {
    renderToolbar({ selected: [1, 2, 3] });
    expect(screen.getByRole("button", { name: "Customers: 3 customers" })).toHaveTextContent(
      "3 customers",
    );
  });

  it("are counted while their names are not known yet", () => {
    renderToolbar({ customers: undefined, selected: [2] });
    expect(screen.getByRole("button", { name: "Customers: 1 customer" })).toBeDisabled();
  });
});

describe("CSV and Export", () => {
  it("downloads the CSV", async () => {
    const user = userEvent.setup();
    const { onCsv } = renderToolbar();

    await user.click(screen.getByRole("button", { name: "CSV" }));

    expect(onCsv).toHaveBeenCalledTimes(1);
  });

  it("has no CSV before a report", () => {
    renderToolbar({ onCsv: undefined });
    expect(screen.getByRole("button", { name: "CSV" })).toBeDisabled();
  });

  it("has no Export without its drawer", () => {
    renderToolbar();
    expect(screen.getByRole("button", { name: "Export" })).toBeDisabled();
  });

  it("opens the Export drawer", async () => {
    const user = userEvent.setup();
    const onExport = vi.fn();
    renderToolbar({ onExport });

    await user.click(screen.getByRole("button", { name: "Export" }));

    expect(onExport).toHaveBeenCalledTimes(1);
  });

  it("wait while the report before is shown and the new one loads", async () => {
    const user = userEvent.setup();
    const onExport = vi.fn();
    const { onCsv } = renderToolbar({ onExport, loading: true });

    const csv = screen.getByRole("button", { name: "CSV" });
    const exportButton = screen.getByRole("button", { name: "Export" });
    expect(csv).toBeDisabled();
    expect(exportButton).toBeDisabled();
    await user.click(csv);
    await user.click(exportButton);
    expect(onCsv).not.toHaveBeenCalled();
    expect(onExport).not.toHaveBeenCalled();
    // Stepping and the customers do not wait.
    expect(screen.getByRole("button", { name: "Previous month" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Customers: All customers" })).toBeEnabled();
  });

  it("show the mockup's icons: a download arrow and an export arrow", () => {
    renderToolbar({ onExport: vi.fn() });

    const icon = (name: string) =>
      screen.getByRole("button", { name }).querySelector("svg")?.getAttribute("data-icon");
    expect(icon("CSV")).toBe("download");
    expect(icon("Export")).toBe("export");
  });
});
