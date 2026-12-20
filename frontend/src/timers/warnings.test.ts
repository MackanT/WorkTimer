import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setNotifier, type Notification } from "../shell/notify";
import type { RunningTimer } from "./useTimers";
import {
  checkWarnings,
  forgetOldWarned,
  readWarned,
  resetWarned,
  useTimerWarnings,
  warnedKey,
  WARNED_KEY,
} from "./warnings";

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

/** The signed-in user (/api/me's user_key). */
const USER = 3;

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
    const { rerender } = renderHook(({ timers }) => useTimerWarnings(timers, USER), {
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
    const first = renderHook(() => useTimerWarnings(longOnly(), USER));
    first.unmount();

    renderHook(() => useTimerWarnings(longOnly(), USER));

    expect(shown).toHaveLength(1);
    expect(JSON.parse(window.localStorage.getItem(`${WARNED_KEY}.3`) ?? "[]")).toEqual([
      "long:7",
    ]);
  });

  it("are kept per user: two people on one browser are each warned once", () => {
    const first = renderHook(({ user }) => useTimerWarnings(longOnly(), user), {
      initialProps: { user: 3 },
    });
    first.rerender({ user: 4 }); // another person signed in on this browser
    first.unmount();
    renderHook(() => useTimerWarnings(longOnly(), 3)); // the first one again
    renderHook(() => useTimerWarnings(longOnly(), 4));

    expect(shown.map((n) => n.text)).toEqual([LONG, LONG]);
    expect(warnedKey(4)).toBe(`${WARNED_KEY}.4`);
    expect(readWarned(3)).toEqual(["long:7"]);
    expect(readWarned(4)).toEqual(["long:7"]);
    expect(window.localStorage.getItem(WARNED_KEY)).toBeNull();
  });

  it("are neither shown nor stored until /api/me has said who the user is", () => {
    const { rerender } = renderHook(({ user }) => useTimerWarnings(longOnly(), user), {
      initialProps: { user: undefined as number | undefined },
    });

    expect(shown).toEqual([]);
    expect(window.localStorage.length).toBe(0);

    rerender({ user: USER });
    expect(shown.map((n) => n.text)).toEqual([LONG]);
    expect(readWarned(USER)).toEqual(["long:7"]);
  });

  it("forget a stopped timer's warnings, but not while the timers are unknown", () => {
    const { rerender } = renderHook(({ timers }) => useTimerWarnings(timers, USER), {
      initialProps: { timers: longOnly() as RunningTimer[] | undefined },
    });

    rerender({ timers: undefined }); // a failed request
    expect(readWarned(USER)).toEqual(["long:7"]);

    rerender({ timers: [] }); // stopped
    expect(readWarned(USER)).toEqual([]);
  });

  it("delete 6.5.0's key for every user on load, and leave the per-user keys", () => {
    window.localStorage.setItem(WARNED_KEY, JSON.stringify(["long:7", "long:3"]));
    window.localStorage.setItem(warnedKey(3), JSON.stringify(["long:9"]));
    window.localStorage.setItem(warnedKey(4), JSON.stringify(["yesterday:5"]));
    window.localStorage.setItem("worktimer.other", "kept");

    // Before /api/me or the timers have answered.
    const { rerender } = renderHook(({ timers, user }) => useTimerWarnings(timers, user), {
      initialProps: {
        timers: undefined as RunningTimer[] | undefined,
        user: undefined as number | undefined,
      },
    });

    expect(window.localStorage.getItem(WARNED_KEY)).toBeNull();
    expect(window.localStorage.getItem(warnedKey(3))).toBe('["long:9"]');
    expect(window.localStorage.getItem(warnedKey(4))).toBe('["yesterday:5"]');
    expect(window.localStorage.getItem("worktimer.other")).toBe("kept");

    // The old list counted for no one: user 3 has not been shown long:7.
    rerender({ timers: [timer(7, [{ id: "long:7", message: LONG }]), timer(9)], user: 3 });
    expect(shown.map((n) => n.text)).toEqual([LONG]);
    expect(readWarned(3)).toEqual(["long:7", "long:9"]); // timer 9 still runs
    expect(window.localStorage.getItem(WARNED_KEY)).toBeNull();
  });

  it("leave the old key alone when the browser's storage is blocked", () => {
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });

    expect(() => forgetOldWarned()).not.toThrow();
    expect(() => renderHook(() => useTimerWarnings(longOnly(), USER))).not.toThrow();
    expect(shown).toHaveLength(1);
  });

  it("are shown once on this page when the browser's storage is blocked", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    const { rerender } = renderHook(({ timers, user }) => useTimerWarnings(timers, user), {
      initialProps: { timers: longOnly(), user: USER },
    });

    rerender({ timers: longOnly(), user: USER });
    expect(shown).toHaveLength(1);

    rerender({ timers: longOnly(), user: 4 }); // another user, on this page too
    expect(shown).toHaveLength(2);
  });
});
