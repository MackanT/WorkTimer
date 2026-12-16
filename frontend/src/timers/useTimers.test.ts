import { describe, expect, it } from "vitest";
import { elapsedSince, formatElapsed, newRequestId } from "./useTimers";

describe("the ticking time", () => {
  it.each([
    [0, "0:00:00"],
    [59, "0:00:59"],
    [249, "0:04:09"],
    [3_600, "1:00:00"],
    [43_200, "12:00:00"],
    [97_385, "27:03:05"], // past a day, the hours go on
    [12.9, "0:00:12"], // a second is whole once it has passed
  ])("reads %s seconds as %s", (seconds, text) => {
    expect(formatElapsed(seconds)).toBe(text);
  });

  it("reads a start a little ahead of this device's clock as 0:00:00", () => {
    expect(formatElapsed(-5)).toBe("0:00:00");
    expect(formatElapsed(Number.NaN)).toBe("0:00:00");
  });

  it("counts from the start to now, both in epoch seconds", () => {
    expect(elapsedSince(1_772_364_600, 1_772_364_600 + 3_725.5)).toBe("1:02:05");
  });
});

describe("request ids", () => {
  it("are new for each click", () => {
    const ids = new Set(Array.from({ length: 20 }, newRequestId));

    expect(ids.size).toBe(20);
    for (const id of ids)
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
