/**
 * The breakdown table as it shows, and its CSV (spec next-ui-build-4 D6;
 * decision 52, Q35).
 *
 * The table lists each customer with time, then its projects, with their
 * hours, amount (in the customer's currency) and share of all hours. It sorts
 * by customer / project, hours or share, never by amount, which mixes
 * currencies; projects sort within their customer. It opens on hours, most
 * first, the API's own order. breakdownRows gives the rows in the order shown,
 * which Breakdown.tsx draws and the CSV writes.
 *
 * The CSV is the table as shown, built in the browser: UTF-8 with a BOM, as
 * NiceGUI's Reports writes its CSV (Python's csv module: commas, CRLF line
 * ends, a field quoted only when it holds a comma, a quote or a line break).
 * Columns Customer, Project, Hours, Amount, Currency and Share; a customer's
 * row has no Project, its projects' rows follow it. Hours have two decimals
 * and the amount none, as the table shows them, and the share is in whole
 * percent; the numbers are bare (no grouping, no unit), so a spreadsheet
 * reads them as numbers. It is named `report_<customers or All>_<start>_<end>.csv`,
 * as NiceGUI names its CSV: the selected customers' names joined by "_".
 */
import type { components } from "../api/schema";
import { formatNumber } from "./format";

type Report = components["schemas"]["Report"];

// ── The sort ────────────────────────────────────────────────────────────────

/** The sortable columns: customer / project, hours and share (not amount). */
export type SortKey = "name" | "hours" | "share";
export type SortDirection = "ascending" | "descending";

export interface BreakdownSort {
  key: SortKey;
  direction: SortDirection;
}

/** The table opens on hours, most first. */
export const DEFAULT_SORT: BreakdownSort = { key: "hours", direction: "descending" };

/**
 * The sort after a click on `key`'s header: the sorted column turns around;
 * another column starts A to Z by name, most first by hours or share.
 */
export function nextSort(sort: BreakdownSort, key: SortKey): BreakdownSort {
  if (sort.key === key) {
    return { key, direction: sort.direction === "ascending" ? "descending" : "ascending" };
  }
  return { key, direction: key === "name" ? "ascending" : "descending" };
}

// ── The rows ────────────────────────────────────────────────────────────────

/** A row of the table: a customer's, or one of its projects'. */
export interface TableRow {
  kind: "customer" | "project";
  /** The customer's or the project's id. */
  id: number;
  /** The customer's name (on its projects' rows too). */
  customer: string;
  /** The row's own name: the customer's or the project's. */
  name: string;
  /** The customer's colour, #rrggbb; null without one. */
  color: string | null;
  hours: number;
  /** In `currency`, the customer's. */
  amount: number;
  currency: string;
  /** Percent of all hours; null when there are none. */
  share: number | null;
}

const collator = new Intl.Collator("en");

/** Sorts `items` in place as `sort` says, ties in the API's order (hours, most first). */
function sortBy<T extends { name: string; hours: number }>(items: T[], sort: BreakdownSort): T[] {
  const sign = sort.direction === "ascending" ? 1 : -1;
  return items.sort((a, b) =>
    sort.key === "name" ? sign * collator.compare(a.name, b.name) : sign * (a.hours - b.hours),
  );
}

/** The breakdown's rows in the order the table shows them under `sort`. */
export function breakdownRows(report: Report, sort: BreakdownSort): TableRow[] {
  const total = report.totals.hours.value;
  const colors = new Map(report.customers.map((customer) => [customer.id, customer.color]));
  const share = (hours: number) => (total > 0 ? (hours / total) * 100 : null);
  const rows: TableRow[] = [];
  for (const customer of sortBy([...report.breakdown], sort)) {
    const common = { customer: customer.name, currency: customer.currency };
    rows.push({
      ...common,
      kind: "customer",
      id: customer.id,
      name: customer.name,
      color: colors.get(customer.id) ?? null,
      hours: customer.hours,
      amount: customer.amount,
      share: share(customer.hours),
    });
    for (const project of sortBy([...customer.projects], sort)) {
      rows.push({
        ...common,
        kind: "project",
        id: project.id,
        name: project.name,
        color: null,
        hours: project.hours,
        amount: project.amount,
        share: share(project.hours),
      });
    }
  }
  return rows;
}

// ── The CSV ─────────────────────────────────────────────────────────────────

export const CSV_COLUMNS = ["Customer", "Project", "Hours", "Amount", "Currency", "Share"];

/** A field as Python's csv writes it: quoted, quotes doubled, only when it must be. */
function field(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** The CSV of `rows` (breakdownRows'), without the BOM: a header, then a line per row. */
export function csvText(rows: readonly TableRow[]): string {
  const lines = [CSV_COLUMNS];
  for (const row of rows) {
    lines.push([
      row.customer,
      row.kind === "project" ? row.name : "",
      formatNumber(row.hours, 2, false),
      formatNumber(row.amount, 0, false),
      row.currency,
      row.share === null ? "" : formatNumber(row.share, 0, false),
    ]);
  }
  return lines.map((line) => line.map(field).join(",") + "\r\n").join("");
}

/**
 * The CSV's name, `report_<customers>_<start>_<end>.csv`: the selected
 * customers' names in the selection's order, joined by "_", or "All".
 */
export function csvFileName(report: Report, selected: readonly number[]): string {
  const names = new Map(report.customers.map((customer) => [customer.id, customer.name]));
  const chosen = selected.flatMap((id) => names.get(id) ?? []);
  const who = chosen.length ? chosen.join("_") : "All";
  return `report_${who}_${report.range.start}_${report.range.end}.csv`;
}

/** UTF-8's byte order mark, which NiceGUI's CSV starts with (Excel reads the file as UTF-8). */
export const BOM = "﻿";

/** Downloads `text` as the CSV file `name`, with the BOM. */
export function downloadCsv(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([BOM, text], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.style.display = "none";
  document.body.append(link);
  link.click();
  link.remove();
  // Later, once the browser has taken the file: some drop a download whose
  // URL is revoked at once.
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
}

/** How long the file's URL lives after the click. */
export const REVOKE_AFTER_MS = 30_000;
