import { afterEach, describe, expect, it, vi } from "vitest";
import type { components } from "../api/schema";
import {
  BOM,
  breakdownRows,
  csvFileName,
  csvText,
  DEFAULT_SORT,
  downloadCsv,
  nextSort,
  REVOKE_AFTER_MS,
  type BreakdownSort,
} from "./csv";

type Report = components["schemas"]["Report"];

/**
 * A December 2026 report: Granvik Logistik (SEK) most, then Acme Analytics
 * (EUR), then the disabled Norrby Media (SEK), 50 hours in all.
 */
function report(): Report {
  const customer = (id: number, name: string, currency: string, color: string | null) => ({
    id,
    name,
    color,
    currency,
    expected_work_pct: null,
    enabled: id !== 4,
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
      customer(4, "Norrby Media", "SEK", null),
    ],
    totals: {
      hours: { value: 50, delta: null },
      entries: { value: 20, delta: null },
      active_days: { value: 15, delta: null },
      amounts: {
        values: [
          { currency: "EUR", amount: 1187.5 },
          { currency: "SEK", amount: 37500 },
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
        hours: 30,
        amount: 31500,
        projects: [
          { id: 21, name: "Route planning", hours: 20, amount: 21000 },
          { id: 22, name: "Support", hours: 10, amount: 10500 },
        ],
      },
      {
        id: 1,
        name: "Acme Analytics",
        currency: "EUR",
        hours: 12.5,
        amount: 1187.5,
        projects: [
          { id: 12, name: "Workshops", hours: 8.125, amount: 771.88 },
          { id: 11, name: "Data pipeline", hours: 4.375, amount: 415.62 },
        ],
      },
      {
        id: 4,
        name: "Norrby Media",
        currency: "SEK",
        hours: 7.5,
        amount: 6000,
        projects: [{ id: 41, name: "Video edits", hours: 7.5, amount: 6000 }],
      },
    ],
    work_items: [],
  };
}

function names(sort: BreakdownSort): string[] {
  return breakdownRows(report(), sort).map(
    (row) => `${row.kind === "project" ? "  " : ""}${row.name}`,
  );
}

describe("the sort", () => {
  it("opens on hours, most first: the API's order", () => {
    expect(names(DEFAULT_SORT)).toEqual([
      "Granvik Logistik",
      "  Route planning",
      "  Support",
      "Acme Analytics",
      "  Workshops",
      "  Data pipeline",
      "Norrby Media",
      "  Video edits",
    ]);
  });

  it("sorts customers by name, and projects within their customer", () => {
    expect(names({ key: "name", direction: "ascending" })).toEqual([
      "Acme Analytics",
      "  Data pipeline",
      "  Workshops",
      "Granvik Logistik",
      "  Route planning",
      "  Support",
      "Norrby Media",
      "  Video edits",
    ]);
    expect(names({ key: "name", direction: "descending" })).toEqual([
      "Norrby Media",
      "  Video edits",
      "Granvik Logistik",
      "  Support",
      "  Route planning",
      "Acme Analytics",
      "  Workshops",
      "  Data pipeline",
    ]);
  });

  it("sorts by hours or share, least first", () => {
    const least = [
      "Norrby Media",
      "  Video edits",
      "Acme Analytics",
      "  Data pipeline",
      "  Workshops",
      "Granvik Logistik",
      "  Support",
      "  Route planning",
    ];
    expect(names({ key: "hours", direction: "ascending" })).toEqual(least);
    expect(names({ key: "share", direction: "ascending" })).toEqual(least);
  });

  it("turns the sorted column around; another starts A to Z by name, most first by number", () => {
    expect(nextSort(DEFAULT_SORT, "hours")).toEqual({ key: "hours", direction: "ascending" });
    expect(nextSort({ key: "hours", direction: "ascending" }, "hours")).toEqual(DEFAULT_SORT);
    expect(nextSort(DEFAULT_SORT, "name")).toEqual({ key: "name", direction: "ascending" });
    expect(nextSort({ key: "name", direction: "ascending" }, "name")).toEqual({
      key: "name",
      direction: "descending",
    });
    expect(nextSort({ key: "name", direction: "ascending" }, "share")).toEqual({
      key: "share",
      direction: "descending",
    });
  });
});

describe("the rows", () => {
  it("carry the customer's colour, currency and each row's share of all hours", () => {
    const rows = breakdownRows(report(), DEFAULT_SORT);

    expect(rows[0]).toEqual({
      kind: "customer",
      id: 2,
      customer: "Granvik Logistik",
      name: "Granvik Logistik",
      color: "#38bdf8",
      hours: 30,
      amount: 31500,
      currency: "SEK",
      share: 60,
    });
    expect(rows[1]).toMatchObject({ kind: "project", customer: "Granvik Logistik", share: 40 });
    expect(rows[3]).toMatchObject({ name: "Acme Analytics", currency: "EUR", share: 25 });
    expect(rows[6]).toMatchObject({ name: "Norrby Media", color: null });
  });

  it("have no share without hours, and there are none without time", () => {
    const empty = { ...report(), breakdown: [] };
    empty.totals.hours.value = 0;
    expect(breakdownRows(empty, DEFAULT_SORT)).toEqual([]);

    const zero = report();
    zero.totals.hours.value = 0;
    expect(breakdownRows(zero, DEFAULT_SORT)[0].share).toBeNull();
  });
});

describe("the CSV", () => {
  it("is the table as shown: a customer's row, then its projects'", () => {
    const text = csvText(breakdownRows(report(), DEFAULT_SORT));

    expect(text.split("\r\n")).toEqual([
      "Customer,Project,Hours,Amount,Currency,Share",
      "Granvik Logistik,,30.00,31500,SEK,60",
      "Granvik Logistik,Route planning,20.00,21000,SEK,40",
      "Granvik Logistik,Support,10.00,10500,SEK,20",
      "Acme Analytics,,12.50,1188,EUR,25",
      // 8.125 h: an exact half, to the even digit as Python's format
      "Acme Analytics,Workshops,8.12,772,EUR,16",
      "Acme Analytics,Data pipeline,4.38,416,EUR,9",
      "Norrby Media,,7.50,6000,SEK,15",
      "Norrby Media,Video edits,7.50,6000,SEK,15",
      "", // every line ends in CRLF, the last one too
    ]);
  });

  it("follows the table's sort", () => {
    const text = csvText(breakdownRows(report(), { key: "name", direction: "ascending" }));

    expect(text.split("\r\n").slice(1, 4)).toEqual([
      "Acme Analytics,,12.50,1188,EUR,25",
      "Acme Analytics,Data pipeline,4.38,416,EUR,9",
      "Acme Analytics,Workshops,8.12,772,EUR,16",
    ]);
  });

  it("quotes a name with a comma, a quote or a line break, as Python's csv", () => {
    const quoted = report();
    quoted.breakdown = [quoted.breakdown[2]];
    quoted.breakdown[0].name = 'Norrby "Media", AB';
    quoted.breakdown[0].projects[0].name = "Video\nedits";

    expect(csvText(breakdownRows(quoted, DEFAULT_SORT)).split("\r\n").slice(1, 3)).toEqual([
      '"Norrby ""Media"", AB",,7.50,6000,SEK,15',
      '"Norrby ""Media"", AB","Video\nedits",7.50,6000,SEK,15',
    ]);
  });

  it("is named after the customers and the range, as NiceGUI names it", () => {
    expect(csvFileName(report(), [])).toBe("report_All_2026-12-01_2026-12-21.csv");
    expect(csvFileName(report(), [2, 1])).toBe(
      "report_Granvik Logistik_Acme Analytics_2026-12-01_2026-12-21.csv",
    );
  });
});

describe("the download", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("hands the browser the file under its name, UTF-8 with a BOM", async () => {
    vi.useFakeTimers();
    const blobs: Blob[] = [];
    const createObjectURL = vi.fn((blob: Blob) => {
      blobs.push(blob);
      return "blob:report";
    });
    const revokeObjectURL = vi.fn();
    // jsdom has no object URLs.
    vi.stubGlobal(
      "URL",
      class extends URL {
        static createObjectURL = createObjectURL;
        static revokeObjectURL = revokeObjectURL;
      },
    );
    const clicked: { href: string; download: string; inPage: boolean }[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push({ href: this.href, download: this.download, inPage: this.isConnected });
    });

    downloadCsv("report_All_2026-12-01_2026-12-21.csv", "Customer\r\n");

    expect(clicked).toEqual([
      { href: "blob:report", download: "report_All_2026-12-01_2026-12-21.csv", inPage: true },
    ]);
    expect(document.querySelector("a")).toBeNull(); // the link is gone again
    const bytes = new Uint8Array(await blobs[0].arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(bytes.slice(3))).toBe("Customer\r\n");
    expect(blobs[0].type).toBe("text/csv;charset=utf-8");
    expect(BOM).toBe("﻿");

    expect(revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(REVOKE_AFTER_MS);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:report");
  });
});
