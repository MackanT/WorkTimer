import { describe, expect, it } from "vitest";
import {
  customerTotal,
  formatBonus,
  formatHours,
  formatValue,
  isPickedDay,
  msUntilNextMidnight,
  nextMidnight,
  pickDay,
  rangeLabel,
  roundHalfEven,
} from "./format";

const HOUR = 3_600_000;

describe("hours", () => {
  it.each([
    [3.75, "3.75 h"],
    [0, "0.00 h"],
    [2.5, "2.50 h"],
    [1234.5, "1234.50 h"], // no grouping, as NiceGUI's f"{v:.2f} h"
    [0.1 + 0.2, "0.30 h"],
  ])("%s reads %s", (hours, text) => {
    expect(formatHours(hours)).toBe(text);
  });
});

describe("bonus, in the customer's currency", () => {
  it.each([
    [1250, "SEK", "1,250 SEK"],
    [1234567.51, "EUR", "1,234,568 EUR"],
    [999.49, "USD", "999 USD"],
    [0, "NOK", "0 NOK"],
    [18, "EUR", "18 EUR"],
  ])("%s %s reads %s", (bonus, currency, text) => {
    expect(formatBonus(bonus, currency)).toBe(text);
  });

  // Python's f"{v:,.0f}": an exact half goes to the even number.
  it.each([
    [1250.5, "1,250 SEK"],
    [1251.5, "1,252 SEK"],
    [0.5, "0 SEK"],
    [1.5, "2 SEK"],
    [1250.51, "1,251 SEK"],
  ])("rounds %s half to even like Python: %s", (bonus, text) => {
    expect(formatBonus(bonus, "SEK")).toBe(text);
  });

  it("rounds whole numbers half to even", () => {
    expect([0.5, 1.5, 2.5, 3.5, 2.4, 2.6].map(roundHalfEven)).toEqual([0, 2, 2, 4, 2, 3]);
  });
});

describe("a project's or customer's value", () => {
  const value = { hours: 3.75, bonus: 1250 };

  it("is its hours, or with Bonus its bonus", () => {
    expect(formatValue(value, false, "SEK")).toBe("3.75 h");
    expect(formatValue(value, true, "SEK")).toBe("1,250 SEK");
    expect(formatValue(value, true, "EUR")).toBe("1,250 EUR");
  });

  it("totals a customer's projects", () => {
    expect(
      customerTotal([
        { hours: 1.25, bonus: 125 },
        { hours: 2.5, bonus: 250.5 },
      ]),
    ).toEqual({ hours: 3.75, bonus: 375.5 });
    expect(customerTotal([])).toEqual({ hours: 0, bonus: 0 });
  });
});

describe("the range shown for a span", () => {
  it.each([
    ["Day", "2026-03-01", "2026-03-01", "1 Mar 2026"],
    ["Week", "2026-02-23", "2026-03-01", "23 Feb – 1 Mar 2026"],
    ["Week", "2026-12-14", "2026-12-20", "14 Dec – 20 Dec 2026"],
    ["Month", "2026-03-01", "2026-03-31", "1 – 31 Mar 2026"],
    ["Month", "2028-02-01", "2028-02-29", "1 – 29 Feb 2028"],
    ["Year", "2026-01-01", "2026-12-31", "2026"],
    ["All-Time", "2025-06-02", "2026-03-01", "2 Jun 2025 – 1 Mar 2026"],
    ["All-Time", "2000-01-01", "2026-03-01", "1 Jan 2000 – 1 Mar 2026"],
    ["Custom", "2026-03-02", "2026-03-30", "2 Mar – 30 Mar 2026"],
  ])("%s %s – %s reads %s", (_, start, end, label) => {
    expect(rangeLabel({ start, end })).toBe(label);
  });
});

describe("picking a day of a custom range", () => {
  const range = { start: "2026-02-23", end: "2026-03-01" };

  it("moves the end picked", () => {
    expect(pickDay(range, "start", "2026-02-20")).toEqual({
      start: "2026-02-20",
      end: "2026-03-01",
    });
    expect(pickDay(range, "end", "2026-03-04")).toEqual({ start: "2026-02-23", end: "2026-03-04" });
  });

  it("takes the other end along when the pick passes it", () => {
    expect(pickDay(range, "start", "2026-03-05")).toEqual({
      start: "2026-03-05",
      end: "2026-03-05",
    });
    expect(pickDay(range, "end", "2026-02-01")).toEqual({ start: "2026-02-01", end: "2026-02-01" });
  });

  it("is that one day without a range yet", () => {
    expect(pickDay(undefined, "end", "2026-03-05")).toEqual({
      start: "2026-03-05",
      end: "2026-03-05",
    });
  });

  it("counts only a real day in a sensible year", () => {
    expect(isPickedDay("2026-02-28")).toBe(true);
    expect(isPickedDay("2028-02-29")).toBe(true);
    for (const text of ["", "0002-03-01", "0202-03-01", "2026-02-30", "2026-13-01", "2026-3-1"]) {
      expect(isPickedDay(text)).toBe(false);
    }
  });
});

describe("the next midnight in the user's zone", () => {
  it.each([
    // now (UTC), zone, the next midnight (UTC), hours until it
    ["2026-03-01T11:30:00Z", "Europe/Stockholm", "2026-03-01T23:00:00.000Z", 11.5],
    ["2026-03-01T11:30:00Z", "America/New_York", "2026-03-02T05:00:00.000Z", 17.5],
    // Already Monday 00:30 in Auckland: its next midnight is Tuesday's.
    ["2026-03-01T11:30:00Z", "Pacific/Auckland", "2026-03-02T11:00:00.000Z", 23.5],
    ["2026-03-01T11:30:00Z", "Asia/Kolkata", "2026-03-01T18:30:00.000Z", 7],
    ["2026-12-16T23:59:59Z", "UTC", "2026-12-17T00:00:00.000Z", 1 / 3600],
    // Clocks go forward on 29 March (a 23-hour day) and back on 25 October (25 hours).
    ["2026-03-28T23:30:00Z", "Europe/Stockholm", "2026-03-29T22:00:00.000Z", 22.5],
    ["2026-10-24T23:30:00Z", "Europe/Stockholm", "2026-10-25T23:00:00.000Z", 23.5],
    // Santiago skips its midnight on 6 September: the new day starts at 01:00.
    ["2026-09-05T12:00:00Z", "America/Santiago", "2026-09-06T04:00:00.000Z", 16],
  ])("from %s in %s is %s", (now, zone, midnight, hours) => {
    expect(nextMidnight(new Date(now), zone).toISOString()).toBe(midnight);
    expect(msUntilNextMidnight(new Date(now), zone)).toBeCloseTo(hours * HOUR, 0);
  });

  it("is the next one when it is midnight already", () => {
    const midnight = new Date("2026-03-01T23:00:00Z"); // 00:00 on 2 March in Stockholm
    expect(nextMidnight(midnight, "Europe/Stockholm").toISOString()).toBe(
      "2026-03-02T23:00:00.000Z",
    );
  });

  it("refuses a zone the browser does not know", () => {
    expect(() => nextMidnight(new Date(), "Mars/Olympus")).toThrow(RangeError);
  });
});
