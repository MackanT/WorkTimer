import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setNotifier, type Notification } from "../shell/notify";
import type { RunningTimer } from "./useTimers";
import { checkWarnings, readWarned, resetWarned, useTimerWarnings, WARNED_KEY } from "./warnings";

const LONG = "Timer Acme / Build has run for more than 9 h (since 02:00) — stop it if you're done.";
const YESTERDAY =
  "Timer Acme / Build has been running since yesterday 23:45 — did you forget to stop it?";

function timer(id: number, warnings: RunningTimer["warnings"] = []): RunningTimer {
  return {
    id,
    customer_id: 1,
    customer_name: "Acme",
    project_id: 10 + id,
    project_name: "Build",
    start_epoch: 1_772_326_800,
    start_local: "2026-03-01 02:00:00",
    long: warnings.some((w) => w.id.startsWith("long:")),
    since_yesterday: warnings.some((w) => w.id.startsWith("yesterday:")),
    warnings,
  };
}

const longOnly = () => [timer(7, [{ id: "long:7", message: LONG }])];

let shown: Notification[] = [];
let stopListening: () => void = () => {};

beforeEach(() => {
  resetWarned();
  shown = [];
  stopListening = setNotifier((notification) => shown.push(notification));
});

afterEach(() => stopListening());

describe("which warnings are due", () => {
  it("are those not shown before; the ids kept are those of timers still running", () => {
    const timers = [
      timer(7, [
        { id: "long:7", message: LONG },
        { id: "yesterday:7", message: YESTERDAY },
      ]),
      timer(8),
    ];

    const check = checkWarnings(timers, ["long:7", "long:3", "yesterday:8"]);

    expect(check.due).toEqual([{ id: "yesterday:7", message: YESTERDAY }]);
    expect(check.warned).toEqual(["long:7", "yesterday:7", "yesterday:8"]); // long:3 stopped
  });
});

describe("the running timers' warnings", () => {
  it("are shown once each, as sticky warnings", () => {
    const { rerender } = renderHook(({ timers }) => useTimerWarnings(timers), {
      initialProps: { timers: longOnly() },
    });

    expect(shown).toEqual([{ text: LONG, intent: "warning", sticky: true }]);

    rerender({ timers: longOnly() }); // the next minute's answer: the same warning
    expect(shown).toHaveLength(1);

    rerender({
      timers: [
        timer(7, [
          { id: "long:7", message: LONG },
          { id: "yesterday:7", message: YESTERDAY },
        ]),
      ],
    });
    expect(shown.map((n) => n.text)).toEqual([LONG, YESTERDAY]); // only the new one
  });

  it("are remembered in this browser: a reload shows none of them again", () => {
    const first = renderHook(() => useTimerWarnings(longOnly()));
    first.unmount();

    renderHook(() => useTimerWarnings(longOnly()));

    expect(shown).toHaveLength(1);
    expect(JSON.parse(window.localStorage.getItem(WARNED_KEY) ?? "[]")).toEqual(["long:7"]);
  });

  it("forget a stopped timer's warnings, but not while the timers are unknown", () => {
    const { rerender } = renderHook(({ timers }) => useTimerWarnings(timers), {
      initialProps: { timers: longOnly() as RunningTimer[] | undefined },
    });

    rerender({ timers: undefined }); // a failed request
    expect(readWarned()).toEqual(["long:7"]);

    rerender({ timers: [] }); // stopped
    expect(readWarned()).toEqual([]);
  });

  it("are shown once on this page when the browser's storage is blocked", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    const { rerender } = renderHook(({ timers }) => useTimerWarnings(timers), {
      initialProps: { timers: longOnly() },
    });

    rerender({ timers: longOnly() });

    expect(shown).toHaveLength(1);
  });
});
