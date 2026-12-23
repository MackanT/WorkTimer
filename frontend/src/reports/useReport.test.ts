import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import {
  canStepBack,
  canStepForward,
  CUSTOMERS_KEY,
  keepOffered,
  MAX_CUSTOMER_ID,
  OPENING,
  readCustomers,
  rememberCustomers,
  reportQuery,
  selectionStart,
  stepped,
  useCustomerSelection,
  useReport,
  type Selection,
} from "./useReport";

type Report = components["schemas"]["Report"];

const TODAY = "2026-12-21"; // a Monday

/** A report offering Acme (1) and Granvik (2); Norrby (4) is disabled, with time. */
function report(): Report {
  const customer = (id: number, name: string, enabled = true) => ({
    id,
    name,
    color: null,
    currency: "SEK",
    expected_work_pct: null,
    enabled,
  });
  return {
    range: {
      start: "2026-12-01",
      end: TODAY,
      prev_start: "2026-11-01",
      prev_end: "2026-11-21",
      today: TODAY,
      current: true,
      label: { period: "month", first_day: "2026-12-01" },
    },
    customers: [customer(1, "Acme"), customer(2, "Granvik"), customer(4, "Norrby", false)],
    totals: {
      hours: { value: 0, delta: null },
      entries: { value: 0, delta: null },
      active_days: { value: 0, delta: null },
      amounts: { values: [], delta: null },
      bonus: { values: [], delta: null },
    },
    target: { hours_per_day: 8, percent: 100, workdays: 15, hours: 120 },
    days: [],
    over_time: { step: "day", buckets: [] },
    breakdown: [],
    work_items: [],
  };
}

beforeEach(() => {
  window.localStorage.clear();
});

describe("the request", () => {
  it("asks for a period's offset, or a custom range's dates, and the customers", () => {
    expect(reportQuery(OPENING, [])).toEqual({
      period: "month",
      offset: 0,
      customer_id: undefined,
    });
    expect(reportQuery({ period: "week", offset: -2 }, [3, 1])).toEqual({
      period: "week",
      offset: -2,
      customer_id: [3, 1],
    });
    expect(reportQuery({ period: "custom", start: "2026-11-01", end: TODAY }, [])).toEqual({
      period: "custom",
      start: "2026-11-01",
      end: TODAY,
      customer_id: undefined,
    });
  });
});

describe("stepping", () => {
  it("moves a period's offset, never past the current one", () => {
    expect(stepped(OPENING, -1, TODAY)).toEqual({ period: "month", offset: -1 });
    expect(stepped({ period: "month", offset: -1 }, 1, TODAY)).toEqual(OPENING);
    expect(stepped(OPENING, 1, TODAY)).toEqual(OPENING);
  });

  it("moves a custom range by its own length, its end never past today", () => {
    const range: Selection = { period: "custom", start: "2026-11-01", end: "2026-11-30" };

    const back = stepped(range, -1, TODAY);
    expect(back).toEqual({ period: "custom", start: "2026-10-02", end: "2026-10-31" });
    expect(stepped(back, 1, TODAY)).toEqual(range);
    // On: 30 days from 1 Dec would end on 30 Dec, so it stops today.
    expect(stepped(range, 1, TODAY)).toEqual({
      period: "custom",
      start: "2026-12-01",
      end: TODAY,
    });
    const toToday: Selection = { period: "custom", start: "2026-12-01", end: TODAY };
    expect(stepped(toToday, 1, TODAY)).toEqual(toToday);
  });

  it("disables › at the current period and at a custom range that ends today", () => {
    expect(canStepForward(OPENING, TODAY)).toBe(false);
    expect(canStepForward({ period: "day", offset: -1 }, TODAY)).toBe(true);
    expect(canStepForward({ period: "custom", start: "2026-12-01", end: TODAY }, TODAY)).toBe(
      false,
    );
    expect(
      canStepForward({ period: "custom", start: "2026-12-01", end: "2026-12-20" }, TODAY),
    ).toBe(true);
    // Before today is known a custom range does not step on.
    expect(
      canStepForward({ period: "custom", start: "2026-12-01", end: "2026-12-20" }, undefined),
    ).toBe(false);
  });

  it("knows where each period starts in the user's calendar", () => {
    expect(selectionStart({ period: "day", offset: -1 }, TODAY)).toBe("2026-12-20");
    // On a Sunday.
    expect(selectionStart({ period: "week", offset: 0 }, "2026-12-27")).toBe("2026-12-21");
    expect(selectionStart({ period: "week", offset: -1 }, TODAY)).toBe("2026-12-14");
    expect(selectionStart({ period: "month", offset: -12 }, TODAY)).toBe("2025-12-01");
    expect(selectionStart({ period: "month", offset: -11 }, TODAY)).toBe("2026-01-01");
    expect(selectionStart({ period: "year", offset: -126 }, TODAY)).toBe("1900-01-01");
  });

  it("finds a week's Monday before 1970 too", () => {
    // Sunday 28 December 1969, Wednesday 31 December 1969, Monday 1 January 1900.
    expect(selectionStart({ period: "week", offset: 0 }, "1969-12-28")).toBe("1969-12-22");
    expect(selectionStart({ period: "week", offset: 0 }, "1969-12-31")).toBe("1969-12-29");
    expect(selectionStart({ period: "week", offset: 0 }, "1900-01-07")).toBe("1900-01-01");
    // From today: 3 120 weeks back is the week of Monday 6 March 1967.
    expect(selectionStart({ period: "week", offset: -3120 }, TODAY)).toBe("1967-03-06");
    // ‹ stops at the week of Monday 1 January 1900 (today Sunday 14 January 1900).
    expect(canStepBack({ period: "week", offset: 0 }, "1900-01-14")).toBe(true);
    expect(canStepBack({ period: "week", offset: -1 }, "1900-01-14")).toBe(false);
  });

  it("disables ‹ where the range before would start before 1900", () => {
    expect(canStepBack({ period: "year", offset: -125 }, TODAY)).toBe(true); // to 1900
    expect(canStepBack({ period: "year", offset: -126 }, TODAY)).toBe(false);
    expect(canStepBack({ period: "custom", start: "1900-01-11", end: "1900-01-20" }, TODAY)).toBe(
      true,
    );
    expect(canStepBack({ period: "custom", start: "1900-01-10", end: "1900-01-20" }, TODAY)).toBe(
      false,
    );
    expect(canStepBack({ period: "month", offset: -2000 }, undefined)).toBe(true); // not known yet
  });
});

describe("the remembered customers", () => {
  it("are kept per user, as ids", () => {
    rememberCustomers(3, [2, 1]);

    expect(window.localStorage.getItem(`${CUSTOMERS_KEY}.3`)).toBe("[2,1]");
    expect(readCustomers(3)).toEqual([2, 1]);
    expect(readCustomers(4)).toEqual([]); // another user: all customers
  });

  it("are all customers when nothing usable is stored", () => {
    window.localStorage.setItem(`${CUSTOMERS_KEY}.3`, "not json");
    expect(readCustomers(3)).toEqual([]);
    window.localStorage.setItem(`${CUSTOMERS_KEY}.3`, '{"ids": [1]}');
    expect(readCustomers(3)).toEqual([]);
    window.localStorage.setItem(`${CUSTOMERS_KEY}.3`, '[1, "2", 2.5, 4]');
    expect(readCustomers(3)).toEqual([1, 4]);
  });

  it("keep only positive integers up to 2^31−1, so a damaged value cannot get stuck", () => {
    expect(MAX_CUSTOMER_ID).toBe(2147483647);
    window.localStorage.setItem(
      `${CUSTOMERS_KEY}.3`,
      JSON.stringify([0, -1, 1, 2147483647, 2147483648, 1e20, null, true, [2], { id: 3 }, 5]),
    );
    expect(readCustomers(3)).toEqual([1, 2147483647, 5]);
    window.localStorage.setItem(`${CUSTOMERS_KEY}.3`, "[1e400, -0, 7]");
    expect(readCustomers(3)).toEqual([7]);
  });

  it("drop the ids the report does not offer: a disabled customer's, an unknown one", () => {
    expect(keepOffered([2, 4, 9, 1], report())).toEqual([2, 1]);
    expect(keepOffered([], report())).toEqual([]);
  });

  it("are read once the user is known, and a choice is remembered", () => {
    rememberCustomers(3, [1]);
    const { result, rerender } = renderHook(({ user }) => useCustomerSelection(user), {
      initialProps: { user: undefined as number | undefined },
    });
    expect(result.current[0]).toBeUndefined();

    rerender({ user: 3 });
    expect(result.current[0]).toEqual([1]);

    act(() => result.current[1]([2]));
    expect(result.current[0]).toEqual([2]);
    expect(readCustomers(3)).toEqual([2]);
  });
});

describe("the report", () => {
  /** The API: /api/me as user 3, /api/reports with `report()`; the report requests' URLs. */
  function mockApi() {
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        const body = url.startsWith("/api/me")
          ? { user_key: 3, is_owner: false, timezone: "Europe/Stockholm", long_timer_hours: 9 }
          : report();
        if (url.startsWith("/api/reports")) asked.push(url);
        return new Response(JSON.stringify(body), {
          headers: { "content-type": "application/json" },
        });
      }),
    );
    return asked;
  }

  function wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: createQueryClient() }, children);
  }

  it("asks for the remembered customers once the user is known", async () => {
    rememberCustomers(3, [2, 1]);
    const asked = mockApi();

    const { result } = renderHook(() => useReport(OPENING), { wrapper });

    expect(result.current.pending).toBe(true);
    await waitFor(() => expect(result.current.report).toBeDefined());
    expect(asked).toEqual(["/api/reports?period=month&offset=0&customer_id=2&customer_id=1"]);
    expect(result.current.customers).toEqual([2, 1]);
  });

  it("drops remembered ids no longer offered, and never shows the answer asked with them", async () => {
    rememberCustomers(3, [4, 2, 9]);
    const asked = mockApi();
    // How many reports had been asked for at each render that showed one.
    const shownAfter: number[] = [];

    const { result } = renderHook(
      () => {
        const state = useReport(OPENING);
        if (state.report) shownAfter.push(asked.length);
        return state;
      },
      { wrapper },
    );

    await waitFor(() => expect(result.current.report).toBeDefined());
    expect(asked).toEqual([
      "/api/reports?period=month&offset=0&customer_id=4&customer_id=2&customer_id=9",
      "/api/reports?period=month&offset=0&customer_id=2",
    ]);
    expect(result.current.customers).toEqual([2]);
    expect(readCustomers(3)).toEqual([2]);
    // Only the second answer was ever shown: the first was pending meanwhile.
    expect(shownAfter.length).toBeGreaterThan(0);
    expect(shownAfter.every((count) => count === 2)).toBe(true);
    expect(result.current.pending).toBe(false);
  });

  it("never asks for a damaged id: the first request is the one without it", async () => {
    window.localStorage.setItem(`${CUSTOMERS_KEY}.3`, JSON.stringify([2, 2 ** 31, -4]));
    const asked = mockApi();

    const { result } = renderHook(() => useReport(OPENING), { wrapper });

    await waitFor(() => expect(result.current.report).toBeDefined());
    expect(asked).toEqual(["/api/reports?period=month&offset=0&customer_id=2"]);
    expect(result.current.customers).toEqual([2]);
  });
});
