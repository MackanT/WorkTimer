import { describe, expect, it } from "vitest";
import {
  AHEAD_MS,
  asUtc,
  clockOf,
  endInstantOf,
  HOUR_MS,
  instantOf,
  isTooFarAhead,
  MINUTE_MS,
  offsetAt,
  startInstantOf,
  todayIn,
  wallClockAt,
} from "./clock";

const STOCKHOLM = "Europe/Stockholm";
const AUCKLAND = "Pacific/Auckland";

/** Sunday 1 March 2026, 11:30 UTC: 12:30 in Stockholm, 00:30 on Monday in Auckland. */
const NOW = Date.parse("2026-03-01T11:30:00Z");

const utc = (iso: string) => Date.parse(`${iso}Z`);

describe("the clock of a zone", () => {
  it("reads the day and the time there, never the browser's", () => {
    expect(wallClockAt(NOW, STOCKHOLM)).toEqual({ date: "2026-03-01", time: "12:30" });
    expect(wallClockAt(NOW, AUCKLAND)).toEqual({ date: "2026-03-02", time: "00:30" });
    expect(wallClockAt(NOW, "UTC")).toEqual({ date: "2026-03-01", time: "11:30" });
  });

  it("writes midnight as 00, not 24", () => {
    expect(wallClockAt(utc("2026-03-01T23:00:00"), STOCKHOLM)).toEqual({
      date: "2026-03-02",
      time: "00:00",
    });
  });

  it("knows nothing while the zone is not known, or for one this browser does not know", () => {
    expect(wallClockAt(NOW, undefined)).toBeUndefined();
    expect(wallClockAt(NOW, "Not/A_Zone")).toBeUndefined();
    expect(clockOf("Not/A_Zone")).toBeNull();
    expect(clockOf(STOCKHOLM)).toBe(clockOf(STOCKHOLM)); // made once
  });

  it("gives today there", () => {
    expect(todayIn(STOCKHOLM, NOW)).toBe("2026-03-01");
    expect(todayIn(AUCKLAND, NOW)).toBe("2026-03-02");
    expect(todayIn(undefined, NOW)).toBe("");
    expect(todayIn("Not/A_Zone", NOW)).toBe("");
  });
});

describe("a zone's offset", () => {
  it("is how far its clock is ahead of UTC at an instant", () => {
    expect(offsetAt(NOW, STOCKHOLM)).toBe(HOUR_MS); // winter time
    expect(offsetAt(utc("2026-07-01T12:00:00"), STOCKHOLM)).toBe(2 * HOUR_MS); // summer time
    expect(offsetAt(NOW, AUCKLAND)).toBe(13 * HOUR_MS); // its summer
    expect(offsetAt(utc("2026-07-01T12:00:00"), AUCKLAND)).toBe(12 * HOUR_MS);
    expect(offsetAt(NOW, "Asia/Kolkata")).toBe(5.5 * HOUR_MS);
  });

  it("changes at the clock change's instant", () => {
    // Stockholm springs forward at 01:00 UTC on 29 March 2026.
    expect(offsetAt(utc("2026-03-29T00:59:00"), STOCKHOLM)).toBe(HOUR_MS);
    expect(offsetAt(utc("2026-03-29T01:00:00"), STOCKHOLM)).toBe(2 * HOUR_MS);
  });

  it("is 0 for a zone this browser does not know", () => {
    expect(offsetAt(NOW, "Not/A_Zone")).toBe(0);
  });
});

describe("the instant a day and a time stand for", () => {
  it("reads them on the zone's clock", () => {
    expect(instantOf({ date: "2026-03-01", time: "12:30" }, STOCKHOLM)).toBe(NOW);
    expect(instantOf({ date: "2026-03-02", time: "00:30" }, AUCKLAND)).toBe(NOW);
    expect(instantOf({ date: "2026-07-01", time: "14:00" }, STOCKHOLM)).toBe(
      utc("2026-07-01T12:00:00"),
    );
  });

  it("reads a time in the spring-forward gap with the offset before the change", () => {
    // 02:00–03:00 does not exist in Stockholm on 29 March 2026. As Python's
    // zoneinfo reads 02:30 (fold 0): 02:30+01:00, 01:30 UTC (03:30 summer time).
    expect(instantOf({ date: "2026-03-29", time: "02:30" }, STOCKHOLM)).toBe(
      utc("2026-03-29T01:30:00"),
    );
    // The times around the gap are what they say.
    expect(instantOf({ date: "2026-03-29", time: "01:59" }, STOCKHOLM)).toBe(
      utc("2026-03-29T00:59:00"),
    );
    expect(instantOf({ date: "2026-03-29", time: "03:00" }, STOCKHOLM)).toBe(
      utc("2026-03-29T01:00:00"),
    );
  });

  it("reads a time in the hour the autumn change repeats as its first", () => {
    // 02:00–03:00 comes twice on 25 October 2026: first in summer time.
    expect(instantOf({ date: "2026-10-25", time: "02:30" }, STOCKHOLM)).toBe(
      utc("2026-10-25T00:30:00"),
    );
  });

  it("is NaN for a day or a time not complete", () => {
    expect(instantOf({ date: "", time: "12:30" }, STOCKHOLM)).toBeNaN();
    expect(instantOf({ date: "2026-03-01", time: "" }, STOCKHOLM)).toBeNaN();
    expect(instantOf({ date: "0002-03", time: "12:30" }, STOCKHOLM)).toBeNaN();
    expect(asUtc({ date: "2026-03-01", time: "1:5" })).toBeNaN();
  });

  it("reads a day and a time as if on UTC's clock", () => {
    expect(asUtc({ date: "2026-03-01", time: "11:30" })).toBe(NOW);
  });
});

// Sunday 25 October 2026 in Stockholm: 02:00–02:59 happens twice, first in
// summer time (+02:00, 00:00–00:59 UTC), then in winter time (+01:00, 01:00–01:59 UTC).
describe("a typed end time, read after its start (decision 45)", () => {
  const autumn = (time: string) => ({ date: "2026-10-25", time });

  it("is the second pass of the repeated hour when the first is before a first-pass start", () => {
    const start = utc("2026-10-25T00:45:00"); // 02:45 summer time
    const end = endInstantOf(autumn("02:30"), STOCKHOLM, start);
    expect(end).toBe(utc("2026-10-25T01:30:00"));
    expect(end - start).toBe(45 * MINUTE_MS);
  });

  it("is the second pass after a second-pass start too", () => {
    const start = utc("2026-10-25T01:45:00"); // 02:45 winter time
    const end = endInstantOf(autumn("02:50"), STOCKHOLM, start);
    expect(end).toBe(utc("2026-10-25T01:50:00"));
    expect(end - start).toBe(5 * MINUTE_MS);
  });

  it("is the first pass when that is not before the start: the first pass wins", () => {
    const start = utc("2026-10-25T00:15:00"); // 02:15 summer time
    const end = endInstantOf(autumn("02:30"), STOCKHOLM, start);
    expect(end).toBe(utc("2026-10-25T00:30:00"));
    expect(end - start).toBe(15 * MINUTE_MS);
  });

  it("stays before a start that both passes are before, for the caller to refuse", () => {
    const start = utc("2026-10-25T02:10:00"); // 03:10 winter time
    const end = endInstantOf(autumn("02:30"), STOCKHOLM, start);
    expect(end).toBe(utc("2026-10-25T00:30:00"));
    expect(end).toBeLessThan(start);
  });

  it("is instantOf's on any other day, also before its start and in the skipped hour", () => {
    const ordinary = { date: "2026-03-01", time: "12:30" };
    expect(endInstantOf(ordinary, STOCKHOLM, NOW - HOUR_MS)).toBe(NOW);
    expect(endInstantOf(ordinary, STOCKHOLM, NOW + HOUR_MS)).toBe(NOW); // before: refused
    expect(endInstantOf(ordinary, AUCKLAND, NOW)).toBe(instantOf(ordinary, AUCKLAND));
    const skipped = { date: "2026-03-29", time: "02:30" };
    expect(endInstantOf(skipped, STOCKHOLM, utc("2026-03-29T01:40:00"))).toBe(
      instantOf(skipped, STOCKHOLM),
    );
  });

  it("is NaN for a day or a time not complete", () => {
    expect(endInstantOf({ date: "2026-10-25", time: "" }, STOCKHOLM, NOW)).toBeNaN();
    expect(endInstantOf({ date: "", time: "02:30" }, STOCKHOLM, NOW)).toBeNaN();
  });
});

// The same night: a typed start is the later of its two times up to 2 minutes ahead of now.
describe("a typed start, read at now (decision 47)", () => {
  const start = { date: "2026-10-25", time: "02:30" };

  it("is the second pass of the repeated hour when that is in the past", () => {
    const now = utc("2026-10-25T01:40:00"); // 02:40 winter time
    const read = startInstantOf(start, STOCKHOLM, now);
    expect(read).toBe(utc("2026-10-25T01:30:00"));
    expect(now - read).toBe(10 * MINUTE_MS);
  });

  it("is the second pass when that is a minute ahead, within the limit", () => {
    const now = utc("2026-10-25T01:29:00"); // 02:29 winter time
    const read = startInstantOf(start, STOCKHOLM, now);
    expect(read).toBe(utc("2026-10-25T01:30:00"));
    expect(read - now).toBe(MINUTE_MS);
  });

  it("is the first pass when the second would be ahead", () => {
    const now = utc("2026-10-25T00:50:00"); // 02:50 summer time
    const read = startInstantOf(start, STOCKHOLM, now);
    expect(read).toBe(utc("2026-10-25T00:30:00"));
    expect(now - read).toBe(20 * MINUTE_MS);
  });

  it("is the first pass when both are ahead, for the caller to refuse", () => {
    const now = utc("2026-10-24T23:50:00"); // 01:50 summer time, before the change
    const read = startInstantOf(start, STOCKHOLM, now);
    expect(read).toBe(utc("2026-10-25T00:30:00"));
    expect(isTooFarAhead(read, now)).toBe(true);
  });

  it("is instantOf's on any other day, also ahead of now and in the skipped hour", () => {
    const ordinary = { date: "2026-03-01", time: "12:30" };
    expect(startInstantOf(ordinary, STOCKHOLM, NOW + HOUR_MS)).toBe(NOW);
    expect(startInstantOf(ordinary, STOCKHOLM, NOW - HOUR_MS)).toBe(NOW); // ahead: refused
    expect(startInstantOf(ordinary, AUCKLAND, NOW)).toBe(instantOf(ordinary, AUCKLAND));
    const skipped = { date: "2026-03-29", time: "02:30" };
    expect(startInstantOf(skipped, STOCKHOLM, utc("2026-03-29T03:00:00"))).toBe(
      instantOf(skipped, STOCKHOLM),
    );
  });

  it("is NaN for a day or a time not complete", () => {
    expect(startInstantOf({ date: "2026-10-25", time: "" }, STOCKHOLM, NOW)).toBeNaN();
    expect(startInstantOf({ date: "", time: "02:30" }, STOCKHOLM, NOW)).toBeNaN();
  });
});

describe("the 2-minute check", () => {
  it("lets a time up to 2 minutes ahead of now pass", () => {
    expect(AHEAD_MS).toBe(2 * MINUTE_MS);
    expect(isTooFarAhead(NOW - HOUR_MS, NOW)).toBe(false);
    expect(isTooFarAhead(NOW, NOW)).toBe(false);
    expect(isTooFarAhead(NOW + 2 * MINUTE_MS, NOW)).toBe(false);
  });

  it("refuses one further ahead", () => {
    expect(isTooFarAhead(NOW + 2 * MINUTE_MS + 1, NOW)).toBe(true);
    expect(isTooFarAhead(NOW + 3 * HOUR_MS, NOW)).toBe(true);
  });
});
