import { FluentProvider } from "@fluentui/react-components";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { components } from "../api/schema";
import { theme } from "../theme";
import { Tiles } from "./Tiles";

type Report = components["schemas"]["Report"];
type Totals = Report["totals"];

/** A report with these totals and a 120 h target; nothing else matters to the tiles. */
function report(totals: Partial<Totals> = {}, targetHours = 120): Report {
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
    customers: [],
    totals: {
      hours: { value: 130.25, delta: 12.4 },
      entries: { value: 1234, delta: -3.6 },
      active_days: { value: 15, delta: 0 },
      amounts: { values: [{ currency: "SEK", amount: 137500.5 }], delta: 8 },
      bonus: { values: [{ currency: "SEK", amount: 13750 }], delta: -100 },
      ...totals,
    },
    target: { hours_per_day: 8, percent: 100, workdays: 15, hours: targetHours },
    days: [],
    over_time: { step: "day", buckets: [] },
    breakdown: [],
    work_items: [],
  };
}

function renderTiles(value: Report) {
  render(
    <FluentProvider theme={theme}>
      <Tiles report={value} />
    </FluentProvider>,
  );
}

/** A tile's text, its parts (the elements holding text alone) joined by "|". */
function tile(name: string): string {
  const group = screen.getByRole("group", { name });
  return [...group.querySelectorAll("*")]
    .filter((part) => part.children.length === 0 && part.textContent)
    .map((part) => part.textContent)
    .join("|");
}

describe("the tiles", () => {
  it("are the six of the mockup, in its order", () => {
    renderTiles(report());

    expect(screen.getAllByRole("group").map((group) => group.getAttribute("aria-label"))).toEqual([
      "Total hours",
      "Amount",
      "Bonus",
      "Entries",
      "Active days",
      "Of target",
    ]);
  });

  it("show each figure with its change against the comparison range", () => {
    renderTiles(report());

    expect(tile("Total hours")).toBe("Total hours|130.2|h|▲ 12 % vs prev");
    expect(tile("Amount")).toBe("Amount|137,500|SEK|▲ 8 % vs prev");
    // An empty range after a paid one.
    expect(tile("Bonus")).toBe("Bonus|13,750|SEK|▼ 100 % vs prev");
    expect(tile("Entries")).toBe("Entries|1,234|▼ 4 % vs prev");
    expect(tile("Active days")).toBe("Active days|15|▲ 0 % vs prev");
  });

  it("leave the change out where there is none, and show money per currency", () => {
    renderTiles(
      report({
        hours: { value: 8, delta: null },
        amounts: {
          values: [
            { currency: "EUR", amount: 950 },
            { currency: "SEK", amount: 12500 },
          ],
          delta: null,
        },
        bonus: { values: [], delta: null },
        active_days: { value: 1, delta: null },
      }),
    );

    expect(tile("Total hours")).toBe("Total hours|8.0|h");
    expect(tile("Amount")).toBe("Amount|950|EUR|12,500|SEK"); // never summed
    expect(tile("Bonus")).toBe("Bonus|0");
    expect(tile("Active days")).toBe("Active days|1");
  });

  it("show the hours against the target, ahead or behind", () => {
    renderTiles(report());
    expect(tile("Of target")).toBe("Of target|109|%|10.2 h ahead|Target 120 h");
  });

  it("say behind when the hours are short of the target", () => {
    renderTiles(report({ hours: { value: 90, delta: null } }));
    expect(tile("Of target")).toBe("Of target|75|%|30.0 h behind|Target 120 h");
  });

  it("say No target when the target is 0 hours, without a percent, a pace or a target line", () => {
    renderTiles(report({}, 0));
    expect(tile("Of target")).toBe("Of target|No target");
  });

  it("show 0 % of a target with no hours yet", () => {
    renderTiles(report({ hours: { value: 0, delta: null } }));
    expect(tile("Of target")).toBe("Of target|0|%|120.0 h behind|Target 120 h");
  });
});
