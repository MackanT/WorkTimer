/**
 * The Time Tracker's view at /next/time (spec next-ui-build-1, decision 19
 * (a) and (b)): for each time span, a custom range and with Bonus, every
 * card's total and every project row's value are the numbers GET /api/time
 * answers for the same range, the hours or the bonus in the customer's own
 * currency, as the page formats them (src/time/format.ts, ticket 05). No timer
 * runs, so the numbers hold still while the test compares them. Each card's dot
 * has its customer's colour, and a card without one has no dot (spec
 * next-ui-build-2 decision 29).
 */
import { expect, test, type Page } from "@playwright/test";
import { customerTotal, formatValue, rangeLabel } from "../src/time/format";
import { discardRunningTimers, noUpdateBadge, timeView, type TimeView } from "./global-setup";

const SPANS = ["Day", "Week", "Month", "Year", "All-Time"] as const;

test.beforeEach(async ({ page, request }) => {
  await noUpdateBadge(page);
  await discardRunningTimers(request);
  await page.goto("/next/time");
  await expect(page.getByRole("region", { name: "Granvik Logistik" })).toBeVisible();
});

function dateRange(page: Page) {
  return page.getByRole("button", { name: /^Date range:/ });
}

/** The cards show `view`: its range, its customers in order, each card's total and rows. */
async function expectView(page: Page, view: TimeView, showBonus: boolean) {
  await expect(dateRange(page)).toHaveAccessibleName(`Date range: ${rangeLabel(view)}`);
  const cards = page.getByRole("region");
  await expect(cards).toHaveCount(view.customers.length);
  for (const [i, customer] of view.customers.entries()) {
    const card = cards.nth(i);
    await expect(card.getByRole("heading", { level: 2 })).toHaveText(customer.name);
    const total = formatValue(customerTotal(customer.projects), showBonus, customer.currency);
    await expect(card.locator(":scope > div > span").last()).toHaveText(total);
    const rows = card.getByRole("listitem");
    await expect(rows).toHaveCount(customer.projects.length);
    for (const [j, project] of customer.projects.entries()) {
      await expect(rows.nth(j).getByTitle(project.name, { exact: true })).toBeVisible();
      await expect(rows.nth(j).locator(":scope > span").last()).toHaveText(
        formatValue(project, showBonus, customer.currency),
      );
    }
  }
}

/** #rrggbb as the browser's computed style gives it: rgb(r, g, b). */
function rgb(hex: string): string {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return `rgb(${r}, ${g}, ${b})`;
}

/** A day `days` after an ISO day. */
function addDays(day: string, days: number): string {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, date + days)).toISOString().slice(0, 10);
}

test("each span shows the API's totals and project values", async ({ page, request }) => {
  await expect(page.getByRole("tab", { name: "Day" })).toHaveAttribute("aria-selected", "true");
  for (const span of SPANS) {
    await page.getByRole("tab", { name: span }).click();
    await expect(page.getByRole("tab", { name: span })).toHaveAttribute("aria-selected", "true");
    await expectView(page, await timeView(request, { span }), false);
  }
});

test("dates picked make a custom range with the API's numbers for it", async ({
  page,
  request,
}) => {
  // The four weeks before this one: entries on every weekday of them.
  const week = await timeView(request, { span: "Week" });
  const range = { start: addDays(week.start, -28), end: addDays(week.start, -1) };

  await dateRange(page).click();
  await page.getByLabel("From").fill(range.start);
  await page.getByLabel("To").fill(range.end);
  await page.keyboard.press("Escape");

  await expect(page.getByRole("tab", { name: "Custom" })).toHaveAttribute("aria-selected", "true");
  const view = await timeView(request, range);
  expect(view.customers.some((c) => c.projects.some((p) => p.hours > 0))).toBe(true);
  await expectView(page, view, false);
});

test("Bonus shows each customer's bonus in its own currency", async ({ page, request }) => {
  await page.getByRole("tab", { name: "All-Time" }).click();
  await page.getByRole("switch", { name: "Bonus" }).check();

  const view = await timeView(request, { span: "All-Time" });
  await expectView(page, view, true);
  const total = (name: string) =>
    page.getByRole("region", { name }).locator(":scope > div > span").last();
  await expect(total("Acme Analytics")).toHaveText(/^[\d,]+ EUR$/);
  await expect(total("Granvik Logistik")).toHaveText(/^[\d,]+ SEK$/);

  await page.getByRole("switch", { name: "Bonus" }).uncheck();
  await expect(total("Acme Analytics")).toHaveText(/^\d+\.\d\d h$/);
});

test("each card's dot has its customer's colour, and one without a colour has none", async ({
  page,
  request,
}) => {
  const view = await timeView(request, { span: "Day" });
  // The seed colours every customer but one (scripts/seed_demo.py).
  expect(view.customers.filter((c) => !c.color).map((c) => c.name)).toEqual(["Tallbacka Bygg"]);

  for (const customer of view.customers) {
    const card = page.getByRole("region", { name: customer.name, exact: true });
    const dot = card.locator("[data-dot]");
    if (customer.color) await expect(dot).toHaveCSS("background-color", rgb(customer.color));
    else await expect(dot).toHaveCount(0);
  }
});
