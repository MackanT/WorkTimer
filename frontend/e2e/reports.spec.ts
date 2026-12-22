/**
 * Reports at /next/reports (spec next-ui-build-4, ticket 04): the rail opens
 * it in place, in its own chunk; the customers chosen stay after a reload;
 * ‹ › step the period and Custom takes two dates; the breakdown sorts by its
 * headers; CSV downloads the table under its name; and at a phone's width
 * the tiles sit two by two with nothing wider than the screen.
 *
 * The seed's entries go back about three months on weekdays, and other specs
 * rename and disable customers: what the page should show is read from
 * GET /api/reports itself, the month before this one where a test needs time
 * in the whole range.
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import type { components } from "../src/api/schema";
import { discardRunningTimers, noUpdateBadge } from "./global-setup";

type Report = components["schemas"]["Report"];

test.beforeEach(async ({ page, request }) => {
  await noUpdateBadge(page);
  await discardRunningTimers(request);
});

/** GET /api/reports with these parameters (customer_id once per id). */
async function report(
  request: APIRequestContext,
  params: Record<string, string | number>,
  customers: number[] = [],
): Promise<Report> {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) search.append(key, String(value));
  for (const id of customers) search.append("customer_id", String(id));
  const response = await request.get(`/api/reports?${search}`);
  if (!response.ok()) throw new Error(`/api/reports answered ${response.status()}`);
  return (await response.json()) as Report;
}

/** "November 2026": a month's name, as the label shows it. */
function monthName(day: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${day}T00:00:00Z`));
}

function daysBefore(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

/** The range's label between ‹ and › (a custom range shows its two dates instead). */
function rangeLabel(page: Page): Locator {
  return page.getByRole("main").locator("span[aria-live='polite']");
}

function tile(page: Page, name: string): Locator {
  return page.getByRole("group", { name, exact: true });
}

/** Expects the Entries tile to show the API's count (its label, then the figure). */
async function expectEntries(page: Page, answer: Report): Promise<void> {
  const count = answer.totals.entries.value.toLocaleString("en-US");
  await expect(tile(page, "Entries")).toHaveText(new RegExp(`^Entries${count}(\\D|$)`));
}

function table(page: Page): Locator {
  return page.getByRole("table", { name: "Breakdown" });
}

/** The breakdown's rows: their kind and name, projects indented by two spaces. */
async function tableRows(page: Page): Promise<string[]> {
  const rows = table(page).locator("tbody tr");
  return rows.evaluateAll((all) =>
    all.map(
      (row) =>
        `${row.getAttribute("data-kind") === "project" ? "  " : ""}${
          row.querySelector("th")?.textContent?.trim() ?? ""
        }`,
    ),
  );
}

/** The API's breakdown in the table's order: by `key`, projects within their customer. */
function expectedRows(answer: Report, key: "hours" | "name", ascending: boolean): string[] {
  const collator = new Intl.Collator("en");
  const order = <T extends { name: string; hours: number }>(items: T[]) =>
    [...items].sort((a, b) => {
      const by = key === "name" ? collator.compare(a.name, b.name) : a.hours - b.hours;
      return ascending ? by : -by;
    });
  return order(answer.breakdown).flatMap((customer) => [
    customer.name,
    ...order(customer.projects).map((project) => `  ${project.name}`),
  ]);
}

/** Opens the month before this one and waits for its report. */
async function openLastMonth(page: Page): Promise<void> {
  await page.goto("/next/reports");
  await expect(tile(page, "Total hours")).toBeVisible();
  await page.getByRole("button", { name: "Previous month" }).click();
  await expect(rangeLabel(page)).not.toContainText("to date");
  await expect(page.locator("[aria-busy='true']")).toHaveCount(0);
}

test("the rail opens Reports in place, on this month, in a chunk of its own", async ({
  page,
  request,
}) => {
  const chunks: string[] = [];
  page.on("request", (asked) => {
    if (/\/ReportsPage[-.][^/]*\.js$/.test(asked.url())) chunks.push(asked.url());
  });
  await page.goto("/next/time");
  await expect(page.getByRole("heading", { level: 1, name: "Time Tracker" })).toBeVisible();
  expect(chunks).toEqual([]);
  const loaded = await page.evaluate(() => performance.timeOrigin);

  const nav = page.getByRole("navigation", { name: "Main" });
  await nav.getByRole("link", { name: "Reports", exact: true }).click();

  await expect(page).toHaveURL(/\/next\/reports$/);
  await expect(page.getByRole("heading", { level: 1, name: "Reports" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Reports", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(loaded);
  expect(chunks).toHaveLength(1);

  const current = await report(request, { period: "month", offset: 0 });
  await expect(rangeLabel(page)).toHaveText(`${monthName(current.range.start)} · to date`);
  await expect(page.getByRole("tab", { name: "Month" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("button", { name: "Customers: All customers" })).toBeEnabled();
  await expectEntries(page, current);
  await expect(
    page.getByRole("button", { name: "No later month: this one runs to today" }),
  ).toBeDisabled();

  // Export opens its drawer (exports.spec.ts).
  await expect(page.getByRole("button", { name: "Export" })).toBeEnabled();
});

test("the customers chosen stay after a reload", async ({ page, request }) => {
  const offered = (await report(request, { period: "month", offset: -1 })).customers.filter(
    (customer) => customer.enabled,
  );
  expect(offered.length).toBeGreaterThanOrEqual(2);
  const [first, second] = offered;
  await openLastMonth(page);

  await page.getByRole("button", { name: "Customers: All customers" }).click();
  const list = page.getByRole("group", { name: "Customers" });
  await list.getByRole("checkbox", { name: second.name, exact: true }).check();
  await list.getByRole("checkbox", { name: first.name, exact: true }).check();
  await page.getByRole("button", { name: "Done" }).click();
  await expect(list).toBeHidden();

  const picker = page.getByRole("button", { name: `Customers: ${first.name}, ${second.name}` });
  await expect(picker).toBeVisible();
  const chosen = await report(request, { period: "month", offset: -1 }, [first.id, second.id]);
  await expect(page.locator("[aria-busy='true']")).toHaveCount(0);
  await expect.poll(() => tableRows(page)).toEqual(expectedRows(chosen, "hours", false));

  await page.reload();

  await expect(picker).toBeVisible();
  // The page opens on this month again; the customers are the ones chosen.
  const thisMonth = await report(request, { period: "month", offset: 0 }, [first.id, second.id]);
  await expectEntries(page, thisMonth);
  await picker.click();
  await expect(list.getByRole("checkbox", { name: first.name, exact: true })).toBeChecked();
  await expect(list.getByRole("checkbox", { name: second.name, exact: true })).toBeChecked();
  await page.getByRole("button", { name: "All customers", exact: true }).click();
  await expect(page.getByRole("button", { name: "Customers: All customers" })).toBeVisible();
});

test("‹ and › step the period back and forward, to today and no further", async ({
  page,
  request,
}) => {
  const months = await Promise.all(
    [0, -1, -2].map((offset) => report(request, { period: "month", offset })),
  );
  await page.goto("/next/reports");
  const label = rangeLabel(page);
  await expect(label).toHaveText(`${monthName(months[0].range.start)} · to date`);

  await page.getByRole("button", { name: "Previous month" }).click();
  await expect(label).toHaveText(monthName(months[1].range.start));
  await page.getByRole("button", { name: "Previous month" }).click();
  await expect(label).toHaveText(monthName(months[2].range.start));
  await expectEntries(page, months[2]);

  await page.getByRole("button", { name: "Next month" }).click();
  await expect(label).toHaveText(monthName(months[1].range.start));
  await page.getByRole("button", { name: "Next month" }).click();
  await expect(label).toHaveText(`${monthName(months[0].range.start)} · to date`);
  await expect(
    page.getByRole("button", { name: "No later month: this one runs to today" }),
  ).toBeDisabled();

  // A week: this one runs to today, the one before ends on its Sunday.
  await page.getByRole("tab", { name: "Week" }).click();
  await expect(label).toHaveText(/^Week \d{1,2} · \d{1,2} [A-Z][a-z]{2} – today$/);
  await page.getByRole("button", { name: "Previous week" }).click();
  await expect(label).toHaveText(
    /^Week \d{1,2} · \d{1,2} [A-Z][a-z]{2} – \d{1,2} [A-Z][a-z]{2} \d{4}$/,
  );
});

test("Custom takes two dates, never past today", async ({ page, request }) => {
  const today = (await report(request, { period: "month", offset: 0 })).range.today;
  const start = daysBefore(today, 27);
  await page.goto("/next/reports");
  await expect(tile(page, "Total hours")).toBeVisible();

  await page.getByRole("tab", { name: "Custom" }).click();
  const from = page.getByLabel("From", { exact: true });
  const to = page.getByLabel("To", { exact: true });
  await expect(to).toHaveValue(today);
  await expect(to).toHaveAttribute("max", today);
  await expect(from).toHaveAttribute("max", today);

  const asked = page.waitForRequest(
    (sent) =>
      sent.url().includes("/api/reports?") &&
      new URL(sent.url()).searchParams.get("start") === start,
  );
  await from.fill(start);
  const url = new URL((await asked).url());
  expect(url.searchParams.get("period")).toBe("custom");
  expect(url.searchParams.get("end")).toBe(today);

  await expect(from).toHaveValue(start);
  await expect(rangeLabel(page)).toHaveCount(0); // the two dates are the label
  const custom = await report(request, { period: "custom", start, end: today });
  await expect(page.locator("[aria-busy='true']")).toHaveCount(0);
  await expectEntries(page, custom);
  await expect(
    page.getByRole("button", { name: "No later range: this one runs to today" }),
  ).toBeDisabled();

  // ‹ steps a custom range by its own length.
  await page.getByRole("button", { name: "Previous range" }).click();
  await expect(from).toHaveValue(daysBefore(start, 28));
  await expect(to).toHaveValue(daysBefore(start, 1));
});

test("the breakdown sorts by its headers", async ({ page, request }) => {
  const lastMonth = await report(request, { period: "month", offset: -1 });
  expect(lastMonth.breakdown.length).toBeGreaterThan(1);
  await openLastMonth(page);
  const header = (name: string) =>
    table(page).getByRole("columnheader", { name: new RegExp(`^${name}`) });

  await expect(header("Hours")).toHaveAttribute("aria-sort", "descending");
  await expect.poll(() => tableRows(page)).toEqual(expectedRows(lastMonth, "hours", false));

  await header("Customer / Project").getByRole("button").click();
  await expect(header("Customer / Project")).toHaveAttribute("aria-sort", "ascending");
  await expect(header("Hours")).toHaveAttribute("aria-sort", "none");
  await expect.poll(() => tableRows(page)).toEqual(expectedRows(lastMonth, "name", true));

  await header("Customer / Project").getByRole("button").click();
  await expect(header("Customer / Project")).toHaveAttribute("aria-sort", "descending");
  await expect.poll(() => tableRows(page)).toEqual(expectedRows(lastMonth, "name", false));

  await header("Hours").getByRole("button").click();
  await expect(header("Hours")).toHaveAttribute("aria-sort", "descending");
  await header("Hours").getByRole("button").click();
  await expect(header("Hours")).toHaveAttribute("aria-sort", "ascending");
  await expect.poll(() => tableRows(page)).toEqual(expectedRows(lastMonth, "hours", true));
  await expect(header("Amount")).not.toHaveAttribute("aria-sort", /.*/);
});

test("CSV downloads the table as sorted, under the report's name", async ({ page, request }) => {
  const lastMonth = await report(request, { period: "month", offset: -1 });
  await openLastMonth(page);
  await table(page)
    .getByRole("columnheader", { name: /^Customer \/ Project/ })
    .getByRole("button")
    .click();

  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "CSV" }).click();
  const download = await downloading;

  const { start, end } = lastMonth.range;
  expect(download.suggestedFilename()).toBe(`report_All_${start}_${end}.csv`);
  const text = readFileSync(await download.path(), "utf8");
  expect(text.startsWith("﻿Customer,Project,Hours,Amount,Currency,Share\r\n")).toBe(true);
  const lines = text.slice(1).split("\r\n");
  expect(lines.at(-1)).toBe(""); // every line ends with CRLF
  const names = lines.slice(1, -1).map((line) => {
    const [customer, project] = line.split(",");
    return project ? `  ${project}` : customer;
  });
  expect(names).toEqual(expectedRows(lastMonth, "name", true));
});

test.describe("at a phone's width", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the tiles sit two by two, and nothing is wider than the screen", async ({ page }) => {
    await page.goto("/next/reports");
    await expect(tile(page, "Total hours")).toBeVisible();
    // The breakdown's empty state: the time charts say the same (ticket 05).
    const noTime = page
      .getByRole("region", { name: "Breakdown" })
      .getByText("No time in this range.");
    await expect(table(page).or(noTime)).toBeVisible();

    const names = ["Total hours", "Amount", "Bonus", "Entries", "Active days", "Of target"];
    const boxes = await Promise.all(names.map((name) => tile(page, name).boundingBox()));
    const lefts = [...new Set(boxes.map((box) => Math.round(box?.x ?? -1)))];
    expect(lefts).toHaveLength(2);
    const tops = [...new Set(boxes.map((box) => Math.round(box?.y ?? -1)))];
    expect(tops).toHaveLength(3);
    for (const box of boxes) expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);

    const widths = await page.evaluate(() => ({
      page: document.documentElement.scrollWidth,
      body: document.body.scrollWidth,
    }));
    expect(widths.page).toBeLessThanOrEqual(390);
    expect(widths.body).toBeLessThanOrEqual(390);
    await expect(page.getByRole("button", { name: "CSV" })).toBeInViewport();
  });
});
