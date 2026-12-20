import { describe, expect, it } from "vitest";
import { ApiError, NETWORK_ERROR } from "../api/client";
import { SignedOutError } from "../api/session";
import {
  elapsedSince,
  formatElapsed,
  newRequestId,
  requestIdKeeper,
  wasAnswered,
  type RequestId,
} from "./useTimers";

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

  const network = () => new ApiError(NETWORK_ERROR, 0);
  const START = "POST /api/timers/start";
  /** The id a try of the start of project 11 is sent with. */
  const startId = (keeper: RequestId) => keeper.stamp(START, { project_id: 11 }).request_id;

  it("go with the request's body", () => {
    const keeper = requestIdKeeper();

    const body = keeper.stamp(START, { project_id: 11, start_time: "2026-03-01T09:00" });

    expect(body).toEqual({
      project_id: 11,
      start_time: "2026-03-01T09:00",
      request_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
  });

  it("are kept for a retry after a network error: the request may have arrived", () => {
    const keeper = requestIdKeeper();
    const first = startId(keeper);

    keeper.settle(network());
    const retry = startId(keeper);
    keeper.settle(network());

    expect(retry).toBe(first);
    expect(startId(keeper)).toBe(first);
  });

  it("are kept for the same body however its keys are ordered", () => {
    const keeper = requestIdKeeper();
    const first = keeper.stamp("PUT /api/order", {
      customers: [2, 1],
      projects: { "1": [12, 11], "2": [] },
    }).request_id;
    keeper.settle(network());

    const retry = keeper.stamp("PUT /api/order", {
      projects: { "2": [], "1": [12, 11] },
      customers: [2, 1],
    }).request_id;

    expect(retry).toBe(first);
  });

  it.each([
    ["another body", START, { project_id: 12 }],
    ["a changed value in it", START, { project_id: 11, start_time: "2026-03-01T09:00" }],
    ["another kind", "POST /api/timers/discard", { project_id: 11 }],
    ["another item's path", "POST /api/customers/3/enable", {}],
  ])("are new after a lost answer for another request: %s", (_, kind, body) => {
    const keeper = requestIdKeeper();
    const first = startId(keeper);
    keeper.settle(network());

    const other = keeper.stamp(kind, body).request_id;

    expect(other).not.toBe(first);
    keeper.settle(network());
    expect(keeper.stamp(kind, body).request_id).toBe(other); // its own retry keeps it
    expect(startId(keeper)).not.toBe(first); // the first one's is gone
  });

  it.each([
    ["a success", null],
    ["a 409", new ApiError("No timer is running on Build", 409)],
    ["a 422", new ApiError("Stop time can't be before the timer's start", 422)],
    ["a 500", new ApiError("WorkTimer had a problem (HTTP 500): try again", 500)],
    ["a signed-out tab", new SignedOutError()],
  ])("are new after an answer: %s", (_, error) => {
    const keeper = requestIdKeeper();
    const first = startId(keeper);
    keeper.settle(network());
    expect(startId(keeper)).toBe(first);

    keeper.settle(error);

    const next = startId(keeper);
    expect(next).not.toBe(first);
    expect(startId(keeper)).toBe(next); // until that one ends
  });

  it("tell a request without an answer (status 0) from one with any status", () => {
    expect(wasAnswered(network())).toBe(false);
    expect(wasAnswered(undefined)).toBe(true);
    expect(wasAnswered(new ApiError("The request was refused (HTTP 404)", 404))).toBe(true);
    expect(wasAnswered(new Error("Something went wrong"))).toBe(true);
  });

  it("are each action's own", () => {
    const save = requestIdKeeper();
    const remove = requestIdKeeper();

    expect(startId(save)).not.toBe(startId(remove));
  });
});
