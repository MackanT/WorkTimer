import { describe, expect, it } from "vitest";
import { todayIn } from "./clock";
import { CRITICAL_DAYS, dayText, daysFrom, expiryLevel, WARN_DAYS } from "./tokenLevel";

const TODAY = "2026-12-21";

/** `day` (YYYY-MM-DD) moved by `days`. */
function addDays(day: string, days: number): string {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, date + days)).toISOString().slice(0, 10);
}

/** The level of a token expiring on `expires`, counted from `today`, as both callers count it. */
function levelOn(expires: string, today: string = TODAY) {
  return expiryLevel(daysFrom(today, expires));
}

describe("a token's level", () => {
  it("is NiceGUI's: within 30 days a warning, within 7 critical", () => {
    expect(WARN_DAYS).toBe(30);
    expect(CRITICAL_DAYS).toBe(7);
  });

  it.each([
    ["in 31 days", "ok", 31],
    ["in 30 days", "warning", 30],
    ["in 8 days", "warning", 8],
    ["in 7 days", "critical", 7],
    ["in 1 day", "critical", 1],
    ["today", "critical", 0],
    ["yesterday", "expired", -1],
    ["over a year ago", "expired", -400],
  ] as const)("expiring %s is %s", (_, level, days) => {
    const expires = addDays(TODAY, days);
    expect(daysFrom(TODAY, expires)).toBe(days);
    expect(levelOn(expires)).toBe(level);
  });

  it("counts whole days across months, years and a clock change", () => {
    expect(daysFrom("2026-12-21", "2027-01-20")).toBe(30);
    expect(daysFrom("2027-03-27", "2027-03-29")).toBe(2); // Europe's spring change on the 28th
    expect(daysFrom("2027-10-30", "2027-11-01")).toBe(2); // its autumn change on the 31st
    expect(daysFrom("2028-02-28", "2028-03-01")).toBe(2); // a leap day
  });

  it("counts from today on the user's calendar, not this browser's or UTC's", () => {
    // Monday 21 Dec 2026, 23:30 UTC: Tuesday 22 Dec already in Stockholm, still Monday in UTC.
    const now = Date.parse("2026-12-21T23:30:00Z");
    const stockholm = todayIn("Europe/Stockholm", now);
    const utc = todayIn("UTC", now);
    expect(stockholm).toBe("2026-12-22");
    expect(utc).toBe("2026-12-21");

    // Expiring on the 22nd: today in Stockholm, tomorrow in UTC.
    expect(daysFrom(stockholm, "2026-12-22")).toBe(0);
    expect(daysFrom(utc, "2026-12-22")).toBe(1);
    // Expiring on the 21st: expired in Stockholm, today in UTC.
    expect(levelOn("2026-12-21", stockholm)).toBe("expired");
    expect(levelOn("2026-12-21", utc)).toBe("critical");
    // 30 days off in UTC is 29 in Stockholm; 31 in UTC is 30 in Stockholm: a warning there.
    expect(levelOn(addDays(utc, 31), utc)).toBe("ok");
    expect(levelOn(addDays(utc, 31), stockholm)).toBe("warning");
  });
});

describe("a day as shown", () => {
  it("reads as the Trackers list and the warning write it", () => {
    expect(dayText("2026-11-05")).toBe("5 Nov 2026");
    expect(dayText("2027-01-31")).toBe("31 Jan 2027");
    expect(dayText("2026-12-01")).toBe("1 Dec 2026");
  });
});
