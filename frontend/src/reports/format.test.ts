import { describe, expect, it } from "vitest";
import {
  addDays,
  dayCount,
  dayNumber,
  deltaText,
  formatNumber,
  hasTarget,
  hoursText,
  isoWeek,
  moneyText,
  paceText,
  periodName,
  rangeLabel,
  targetPercent,
  weekday,
  type ReportRange,
} from "./format";

/** A range as the API gives it; today is Monday 21 December 2026 unless said. */
function range(
  period: ReportRange["label"]["period"],
  start: string,
  end: string,
  current: boolean,
  today = "2026-12-21",
): ReportRange {
  return {
    start,
    end,
    prev_start: start,
    prev_end: end,
    today,
    current,
    label: { period, first_day: start },
  };
}

describe("numbers", () => {
  it("groups digits by three, with the decimals asked for", () => {
    expect(formatNumber(1234.5, 1)).toBe("1,234.5");
    expect(formatNumber(1234567.891, 2)).toBe("1,234,567.89");
    expect(formatNumber(12, 0)).toBe("12");
    expect(formatNumber(0, 2)).toBe("0.00");
  });

  it("rounds an exact half to the even digit, as Python's format", () => {
    expect(formatNumber(0.125, 2)).toBe("0.12"); // exact in binary: a true half
    expect(formatNumber(0.375, 2)).toBe("0.38");
    expect(formatNumber(2.5, 0)).toBe("2");
    expect(formatNumber(3.5, 0)).toBe("4");
    expect(formatNumber(1250.5, 0)).toBe("1,250");
    expect(formatNumber(2.675, 2)).toBe("2.67"); // 2.67499999… in binary
    expect(formatNumber(0.995, 2)).toBe("0.99");
    expect(formatNumber(999.996, 2)).toBe("1,000.00"); // carried into a new group
    expect(formatNumber(9.5, 0)).toBe("10");
    expect(formatNumber(-1234.5, 1)).toBe("-1,234.5");
  });

  it("leaves the grouping out for the CSV", () => {
    expect(formatNumber(1234.5, 2, false)).toBe("1234.50");
    expect(formatNumber(12500, 0, false)).toBe("12500");
  });

  it("shows hours with two decimals and money in whole units of its currency", () => {
    expect(hoursText(1234.5)).toBe("1,234.50");
    expect(hoursText(0.25)).toBe("0.25");
    expect(moneyText(12500.4, "SEK")).toBe("12,500 SEK");
    expect(moneyText(0, "EUR")).toBe("0 EUR");
  });
});

describe("a tile's delta", () => {
  it("rises or falls by whole percent", () => {
    expect(deltaText(12.4)).toBe("▲ 12 % vs prev");
    expect(deltaText(-3.6)).toBe("▼ 4 % vs prev");
    expect(deltaText(-100)).toBe("▼ 100 % vs prev"); // an empty range after a paid one
    expect(deltaText(0)).toBe("▲ 0 % vs prev");
  });

  it("is not there without one", () => {
    expect(deltaText(null)).toBeNull();
  });
});

describe("the target", () => {
  it("is the hours as a percent of the target", () => {
    expect(targetPercent(120, 160)).toBe(75);
    expect(targetPercent(0, 160)).toBe(0);
  });

  it("is not there when the target is 0 hours: no target", () => {
    expect(hasTarget(0)).toBe(false);
    expect(hasTarget(0.5)).toBe(true);
    expect(targetPercent(5, 0)).toBeNull();
    expect(targetPercent(0, 0)).toBeNull();
  });

  it("says how far ahead or behind the hours are", () => {
    expect(paceText(130.3, 120)).toBe("10.3 h ahead");
    expect(paceText(130.25, 120)).toBe("10.2 h ahead"); // Python's half to even
    expect(paceText(100, 120)).toBe("20.0 h behind");
    expect(paceText(120, 120)).toBe("0.0 h ahead");
  });
});

describe("days", () => {
  it("count and step over months, years and 29 February", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2028-03-01", -1)).toBe("2028-02-29");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(dayCount("2026-12-01", "2026-12-21")).toBe(21);
    expect(dayCount("2026-12-21", "2026-12-21")).toBe(1);
  });

  it("have ISO week numbers, the week's Thursday deciding the year", () => {
    expect(isoWeek("2026-12-21")).toBe(52);
    expect(isoWeek("2026-12-28")).toBe(53); // 2026 has 53 weeks
    expect(isoWeek("2027-01-04")).toBe(1);
    expect(isoWeek("2025-12-29")).toBe(1); // Monday of week 1 of 2026
    expect(isoWeek("2021-01-03")).toBe(53); // a Sunday in week 53 of 2020
  });
});

describe("days before 1970", () => {
  const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const name = (day: string) => DAYS[weekday(dayNumber(day))];

  it("have their weekday, Monday 0 to Sunday 6, never a negative one", () => {
    expect(name("1970-01-01")).toBe("Thu");
    expect(name("1969-12-31")).toBe("Wed");
    expect(name("1969-12-29")).toBe("Mon");
    expect(name("1969-12-28")).toBe("Sun");
    expect(name("1969-03-04")).toBe("Tue");
    expect(name("1900-01-01")).toBe("Mon");
    expect(name("1900-12-30")).toBe("Sun");
    for (let day = "1969-12-01"; day <= "1970-01-10"; day = addDays(day, 1)) {
      const n = weekday(dayNumber(day));
      expect(n).toBeGreaterThanOrEqual(0);
      expect(n).toBeLessThan(7);
    }
  });

  it("have ISO week numbers across a year's end", () => {
    expect(isoWeek("1969-03-04")).toBe(10);
    expect(isoWeek("1969-12-22")).toBe(52);
    expect(isoWeek("1969-12-28")).toBe(52); // the Sunday of week 52 of 1969
    expect(isoWeek("1969-12-29")).toBe(1); // the Monday of week 1 of 1970
    expect(isoWeek("1969-12-31")).toBe(1);
    expect(isoWeek("1968-12-29")).toBe(52); // a Sunday in week 52 of 1968
    expect(isoWeek("1968-12-30")).toBe(1); // the Monday of week 1 of 1969
    expect(isoWeek("1964-12-31")).toBe(53); // 1964 has 53 weeks
    expect(isoWeek("1965-01-03")).toBe(53);
    expect(isoWeek("1900-01-01")).toBe(1);
    expect(isoWeek("1900-12-30")).toBe(52);
    expect(isoWeek("1900-12-31")).toBe(1); // the Monday of week 1 of 1901
    expect(isoWeek("1905-01-01")).toBe(52); // a Sunday in week 52 of 1904
  });

  it("name a day, a week and a month in 1969 and 1900", () => {
    expect(rangeLabel(range("day", "1969-03-04", "1969-03-04", false))).toBe("Tue 4 Mar 1969");
    expect(rangeLabel(range("day", "1900-01-01", "1900-01-01", false))).toBe("Mon 1 Jan 1900");
    expect(rangeLabel(range("week", "1969-12-29", "1970-01-04", false))).toBe(
      "Week 1 · 29 Dec – 4 Jan 1970",
    );
    expect(rangeLabel(range("week", "1969-12-22", "1969-12-28", false))).toBe(
      "Week 52 · 22 Dec – 28 Dec 1969",
    );
    expect(rangeLabel(range("week", "1900-12-31", "1901-01-06", false))).toBe(
      "Week 1 · 31 Dec – 6 Jan 1901",
    );
    expect(rangeLabel(range("month", "1969-03-01", "1969-03-31", false))).toBe("March 1969");
    expect(rangeLabel(range("custom", "1900-01-01", "1969-03-04", false))).toBe(
      "1 Jan 1900 – 4 Mar 1969",
    );
  });
});

describe("the range's label", () => {
  it("names the current period, to date", () => {
    expect(rangeLabel(range("month", "2026-12-01", "2026-12-21", true))).toBe(
      "December 2026 · to date",
    );
    expect(rangeLabel(range("week", "2026-12-21", "2026-12-21", true))).toBe(
      "Week 52 · 21 Dec – today",
    );
    expect(rangeLabel(range("day", "2026-12-21", "2026-12-21", true))).toBe(
      "Mon 21 Dec 2026 · today",
    );
    expect(rangeLabel(range("year", "2026-01-01", "2026-12-21", true))).toBe("2026 · to date");
  });

  it("names a past period whole", () => {
    expect(rangeLabel(range("month", "2026-11-01", "2026-11-30", false))).toBe("November 2026");
    expect(rangeLabel(range("week", "2026-12-14", "2026-12-20", false))).toBe(
      "Week 51 · 14 Dec – 20 Dec 2026",
    );
    expect(rangeLabel(range("week", "2025-12-29", "2026-01-04", false))).toBe(
      "Week 1 · 29 Dec – 4 Jan 2026",
    );
    expect(rangeLabel(range("day", "2026-12-20", "2026-12-20", false))).toBe("Sun 20 Dec 2026");
    expect(rangeLabel(range("year", "2025-01-01", "2025-12-31", false))).toBe("2025");
  });

  it("names a custom range by its days", () => {
    expect(rangeLabel(range("custom", "2026-11-01", "2026-12-21", true))).toBe(
      "1 Nov 2026 – 21 Dec 2026",
    );
  });

  it("calls a custom range's step a range", () => {
    expect(periodName("custom")).toBe("range");
    expect(periodName("month")).toBe("month");
  });
});
