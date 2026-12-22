/**
 * The Reports page's state and its report (spec next-ui-build-4 D1, D2 and
 * D8).
 *
 * What the page shows is a Selection: a calendar period some periods back (0
 * the current one), or a custom range. It opens on the current month, and the
 * period is not remembered. ‹ and › step one period; › stops at the current
 * one, and a custom range steps by its own length, never past today, which the
 * API gives as the user's date (`range.today`). ‹ stops before a range would
 * start before 1900, which the API refuses.
 *
 * The customer selection is remembered per browser and user, as ids under
 * localStorage `worktimer.reports.customers.<user_key>`: none means all.
 * Reading it keeps only positive integers up to 2^31−1, the ids Postgres can
 * hold, so a damaged value can never make every request fail (the API
 * refuses an id outside them, and no answer would then come to drop it). An
 * id the selector no longer offers (a customer since disabled or deleted, or
 * another user's) is dropped once a report says which are offered (its
 * enabled customers), and an answer asked for such an id is never shown: the
 * page waits for the one without it.
 *
 * useReport asks GET /api/reports for the selection and the customers,
 * keeping the last answer on screen while the next one loads, so the page
 * keeps its layout when the customers or the period change.
 */
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type { components } from "../api/schema";
import type { IsoDay } from "../time/format";
import { addDays, dayCount, dayNumber, dayOf, weekday, type PeriodKind } from "./format";

export type Report = components["schemas"]["Report"];
export type ReportCustomer = components["schemas"]["ReportCustomer"];

/** A calendar period: Day, Week, Month or Year. */
export type Period = Exclude<PeriodKind, "custom">;

/** What the page shows: a period `offset` periods back (0 the current one), or a custom range. */
export type Selection =
  | { period: Period; offset: number }
  | { period: "custom"; start: IsoDay; end: IsoDay };

/** The page opens on the current month (D8). */
export const OPENING: Selection = { period: "month", offset: 0 };

/** The first day a range may start on: the API refuses an earlier one. */
export const FIRST_DAY: IsoDay = "1900-01-01";

/** The remembered customers' key, `<this>.<user_key>`. */
export const CUSTOMERS_KEY = "worktimer.reports.customers";

/** The largest id a customer can have: Postgres' integer, 2^31−1. */
export const MAX_CUSTOMER_ID = 2 ** 31 - 1;

// ── The request ─────────────────────────────────────────────────────────────

/** GET /api/reports' query for `selection` and the customers (none: all of them). */
export function reportQuery(selection: Selection, customers: readonly number[]) {
  const customer_id = customers.length ? [...customers] : undefined;
  if (selection.period === "custom") {
    return { period: "custom" as const, start: selection.start, end: selection.end, customer_id };
  }
  return { period: selection.period, offset: selection.offset, customer_id };
}

// ── Stepping ────────────────────────────────────────────────────────────────

/** The first day of the month `months` after `day`'s. */
function monthStart(day: IsoDay, months: number): IsoDay {
  const [year, month] = day.split("-").map(Number);
  const index = year * 12 + (month - 1) + months;
  const y = Math.floor(index / 12);
  return `${String(y).padStart(4, "0")}-${String((index % 12) + 1).padStart(2, "0")}-01`;
}

/** The first day `selection` covers, `today` being the user's date. */
export function selectionStart(selection: Selection, today: IsoDay): IsoDay {
  switch (selection.period) {
    case "custom":
      return selection.start;
    case "day":
      return addDays(today, selection.offset);
    case "week": {
      const n = dayNumber(today);
      return dayOf(n - weekday(n) + 7 * selection.offset);
    }
    case "month":
      return monthStart(today, selection.offset);
    case "year":
      return monthStart(today.slice(0, 5) + "01-01", 12 * selection.offset);
  }
}

/**
 * The selection a period back (‹, `-1`) or on (›, `1`). A period moves its
 * offset, never past the current one. A custom range moves by its own length;
 * on, its end stops at `today`, and a range that ends today stays.
 */
export function stepped(selection: Selection, direction: -1 | 1, today: IsoDay): Selection {
  if (selection.period !== "custom") {
    return { period: selection.period, offset: Math.min(0, selection.offset + direction) };
  }
  if (direction > 0 && selection.end >= today) return selection;
  const length = dayCount(selection.start, selection.end);
  const end = addDays(selection.end, direction * length);
  return {
    period: "custom",
    start: addDays(selection.start, direction * length),
    end: direction > 0 && end > today ? today : end,
  };
}

/** Whether › steps on: a past period, or a custom range that ends before today. */
export function canStepForward(selection: Selection, today: IsoDay | undefined): boolean {
  if (selection.period !== "custom") return selection.offset < 0;
  return today !== undefined && selection.end < today;
}

/** Whether ‹ steps back: the range before starts in 1900 or later. Yes until today is known. */
export function canStepBack(selection: Selection, today: IsoDay | undefined): boolean {
  if (today === undefined) return true;
  return selectionStart(stepped(selection, -1, today), today) >= FIRST_DAY;
}

// ── The remembered customers ────────────────────────────────────────────────

function customersKey(userKey: number): string {
  return `${CUSTOMERS_KEY}.${userKey}`;
}

/** Whether `id` can be a customer's id: a positive integer up to MAX_CUSTOMER_ID. */
function isCustomerId(id: unknown): id is number {
  return Number.isInteger(id) && (id as number) >= 1 && (id as number) <= MAX_CUSTOMER_ID;
}

/**
 * The user's remembered customer ids, without anything that cannot be an id;
 * none (all customers) when nothing usable is stored.
 */
export function readCustomers(userKey: number): number[] {
  let stored: unknown;
  try {
    stored = JSON.parse(window.localStorage.getItem(customersKey(userKey)) ?? "[]");
  } catch {
    return []; // storage blocked, or not JSON
  }
  if (!Array.isArray(stored)) return [];
  return stored.filter(isCustomerId);
}

/** Remembers the user's customer ids in this browser. */
export function rememberCustomers(userKey: number, ids: readonly number[]): void {
  try {
    window.localStorage.setItem(customersKey(userKey), JSON.stringify(ids));
  } catch {
    // storage blocked: this page keeps them
  }
}

/** The customers the selector offers: the report's enabled ones (D2). */
export function offeredCustomers(report: Report): ReportCustomer[] {
  return report.customers.filter((customer) => customer.enabled);
}

/** `ids` without those `report` does not offer, in their order. */
export function keepOffered(ids: readonly number[], report: Report): number[] {
  const offered = new Set(offeredCustomers(report).map((customer) => customer.id));
  return ids.filter((id) => offered.has(id));
}

/**
 * The user's customer selection and its setter, which remembers it; undefined
 * until the user is known (`userKey`).
 */
export function useCustomerSelection(
  userKey: number | undefined,
): [number[] | undefined, (ids: number[]) => void] {
  const stored = useMemo(
    () => (userKey === undefined ? undefined : readCustomers(userKey)),
    [userKey],
  );
  const [chosen, setChosen] = useState<{ userKey: number; ids: number[] } | null>(null);
  const ids = userKey !== undefined && chosen?.userKey === userKey ? chosen.ids : stored;
  const choose = useCallback(
    (next: number[]) => {
      if (userKey === undefined) return;
      setChosen({ userKey, ids: next });
      rememberCustomers(userKey, next);
    },
    [userKey],
  );
  return [ids, choose];
}

// ── The report ──────────────────────────────────────────────────────────────

/** An answer and the customer ids it was asked for. */
interface Answer {
  report: Report;
  customers: number[];
}

export interface ReportState {
  /** The report to show: the selection's, or the last one while that loads; none before. */
  report: Report | undefined;
  /** The selection's report is loading and there is none to show yet. */
  pending: boolean;
  /** The report shown is an earlier selection's, while the selection's loads. */
  stale: boolean;
  /** Why the report could not be loaded (also once one is shown: a failed refresh). */
  error: unknown;
  /** The customers shown (none: all), remembered; the ones the selector offers. */
  customers: number[];
  /** Shows these customers instead (none: all), and remembers them. */
  setCustomers: (ids: number[]) => void;
}

/** The report for `selection` and the user's remembered customers. */
export function useReport(selection: Selection): ReportState {
  const me = useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => api.get("/api/me", { signal }),
  });
  const [customers, setCustomers] = useCustomerSelection(me.data?.user_key);
  const query = useQuery({
    queryKey: ["report", selection, customers],
    queryFn: async ({ signal }): Promise<Answer> => {
      const asked = customers ?? [];
      const report = await api.get("/api/reports", {
        query: reportQuery(selection, asked),
        signal,
      });
      return { report, customers: asked };
    },
    enabled: customers !== undefined,
    placeholderData: keepPreviousData,
  });

  const answer = query.data;
  // The selection without the ids no report offers; known once one answered.
  const kept = useMemo(
    () => (customers && answer ? keepOffered(customers, answer.report) : customers),
    [customers, answer],
  );
  const dropping = customers !== undefined && kept !== undefined && kept.length < customers.length;
  useEffect(() => {
    if (dropping && kept) setCustomers(kept);
  }, [dropping, kept, setCustomers]);

  // Never an answer asked for a customer the selector does not offer.
  const shown =
    answer && keepOffered(answer.customers, answer.report).length === answer.customers.length
      ? answer.report
      : undefined;
  const error = query.error ?? me.error;
  return {
    report: shown,
    pending: shown === undefined && !error,
    stale: shown !== undefined && query.isPlaceholderData,
    error,
    customers: kept ?? [],
    setCustomers,
  };
}
