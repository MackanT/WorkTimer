/**
 * The time charts on /next/reports (spec next-ui-build-4, ticket 05):
 * ECharts loads with the Reports page alone, never with the Time Tracker;
 * Hours over time and Cumulative vs target draw the seeded time in the
 * customers' colours, for this month (a column per day with time) and for a
 * custom range of 100 days (a column per week); hovering a column shows its
 * tooltip with each customer's hours; at a phone's width both fit the screen.
 *
 * The seed's entries go back about three months on weekdays, and other specs
 * rename customers and change their colours: what the charts should show is
 * read from GET /api/reports itself.
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { dayNumber, formatNumber, isoWeek } from "../src/reports/format";
import { discardRunningTimers, noUpdateBadge } from "./global-setup";

type Report = components["schemas"]["Report"];
type Bucket = components["schemas"]["ReportBucket"];

/** The class the charts give their tooltip (src/reports/charts/EChart.tsx). */
const TOOLTIP = ".wt-chart-tooltip";

/** A customer without a colour of its own is drawn light grey. */
const NO_COLOR = "#cbd5e1";

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

test.beforeEach(async ({ page, request }) => {
  await noUpdateBadge(page);
  await discardRunningTimers(request);
});

/** GET /api/reports with these parameters. */
async function report(
  request: APIRequestContext,
  params: Record<string, string | number>,
): Promise<Report> {
  const response = await request.get("/api/reports", { params });
  if (!response.ok()) throw new Error(`/api/reports answered ${response.status()}`);
  return (await response.json()) as Report;
}

function daysBefore(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

function total(hours: Record<string, number>): number {
  return Object.values(hours).reduce((sum, value) => sum + value, 0);
}

/** "21 Dec", as the day axis names a day. */
function dayLabel(day: string): string {
  return `${Number(day.slice(8))} ${MONTHS[Number(day.slice(5, 7)) - 1]}`;
}

/** "Mon 21 Dec 2026", as a day's tooltip names it. */
function dayTitle(day: string): string {
  return `${WEEKDAYS[(dayNumber(day) + 3) % 7]} ${dayLabel(day)} ${day.slice(0, 4)}`;
}

/** The columns Hours over time draws: the days with time, or every week. */
function columns(answer: Report): Bucket[] {
  const { step, buckets } = answer.over_time;
  return step === "day" ? buckets.filter((bucket) => total(bucket.hours) > 0) : buckets;
}

/** The axis label of a column. */
function columnLabel(answer: Report, bucket: Bucket): string {
  return answer.over_time.step === "day" ? dayLabel(bucket.start) : `W${isoWeek(bucket.start)}`;
}

/** The customers with time in the range: name, colour as drawn and hours. */
function customersWithTime(answer: Report) {
  const hours = new Map<number, number>();
  for (const day of answer.days) {
    for (const [id, value] of Object.entries(day.hours)) {
      hours.set(Number(id), (hours.get(Number(id)) ?? 0) + value);
    }
  }
  return answer.customers
    .filter((customer) => (hours.get(customer.id) ?? 0) > 0)
    .map((customer) => ({
      name: customer.name,
      color: customer.color ?? NO_COLOR,
      hours: hours.get(customer.id) ?? 0,
    }));
}

function card(page: Page, title: string): Locator {
  return page.getByRole("region", { name: title, exact: true });
}

/** The chart's own element (EChart.tsx): role img, named by what it shows. */
function chart(region: Locator): Locator {
  return region.locator("div[role='img']");
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Waits for the report on the page to be the one asked last. */
async function settled(page: Page): Promise<void> {
  await expect(page.getByRole("group", { name: "Total hours", exact: true })).toBeVisible();
  await expect(page.locator("[aria-busy='true']")).toHaveCount(0);
}

/**
 * Expects both charts to draw `answer`: the legend's customers (biggest
 * first), a shape in each one's colour, the first and the last column's
 * label, and the target's label at the pace line's end.
 */
async function expectDrawn(page: Page, answer: Report): Promise<void> {
  const overTime = card(page, "Hours over time");
  const cumulative = card(page, "Cumulative vs target");
  const customers = customersWithTime(answer);
  const drawn = columns(answer);
  expect(drawn.length).toBeGreaterThan(0);
  expect(customers.length).toBeLessThanOrEqual(8); // no "Other" in the seed

  for (const region of [overTime, cumulative]) {
    await expect(chart(region).locator("svg")).toBeVisible();
    const legend = region.getByRole("listitem");
    if (customers.length > 1) {
      const names = await legend.allTextContents();
      expect([...names].sort()).toEqual(customers.map((customer) => customer.name).sort());
      const hours = names.map((name) => customers.find((c) => c.name === name)?.hours ?? 0);
      for (let i = 1; i < hours.length; i++)
        expect(hours[i]).toBeLessThanOrEqual(hours[i - 1] + 1e-9);
    } else {
      await expect(legend).toHaveCount(0);
    }
    for (const { color } of customers) {
      await expect(chart(region).locator(`svg [fill="${color}"]`).first()).toBeAttached();
    }
  }

  const labels = chart(overTime).locator("svg text");
  for (const bucket of [drawn[0], drawn[drawn.length - 1]]) {
    await expect(
      labels.filter({ hasText: new RegExp(`^${columnLabel(answer, bucket)}$`) }),
    ).toHaveCount(1);
  }
  await expect(
    chart(cumulative)
      .locator("svg text")
      .filter({ hasText: `Target ${formatNumber(answer.target.hours, 0)} h` }),
  ).toHaveCount(1);
}

test("ECharts loads with the Reports page, never with the Time Tracker", async ({ page }) => {
  const chunks: string[] = [];
  page.on("request", (asked) => {
    const found = /\/(echarts|zrender)-[^/]*\.js$/.exec(new URL(asked.url()).pathname);
    if (found) chunks.push(found[1]);
  });

  await page.goto("/next/time");
  await expect(page.getByRole("heading", { level: 1, name: "Time Tracker" })).toBeVisible();
  expect(chunks).toEqual([]);

  await page.goto("/next/reports");
  await expect(card(page, "Hours over time")).toBeVisible();
  await expect.poll(() => [...new Set(chunks)].sort()).toEqual(["echarts", "zrender"]);
});

test("both charts draw this month's time, a column per day with time", async ({
  page,
  request,
}) => {
  const answer = await report(request, { period: "month", offset: 0 });
  await page.goto("/next/reports");
  await settled(page);

  if (columns(answer).length === 0) {
    // Only on a month's first days, before the seed's weekdays reach it.
    for (const title of ["Hours over time", "Cumulative vs target"]) {
      await expect(card(page, title)).toContainText("No time in this range.");
    }
    return;
  }
  expect(answer.over_time.step).toBe("day");
  await expectDrawn(page, answer);
  await expect(card(page, "Hours over time")).toContainText(/Hours per day/);
  await expect(card(page, "Cumulative vs target")).toContainText(
    /Dashed: the target, rising each workday \(.+ h × .+ %\)/,
  );
});

test("both charts draw a custom range of 100 days, a column per week", async ({
  page,
  request,
}) => {
  const today = (await report(request, { period: "month", offset: 0 })).range.today;
  const start = daysBefore(today, 99);
  const answer = await report(request, { period: "custom", start, end: today });
  expect(answer.over_time.step).toBe("week");
  await page.goto("/next/reports");
  await settled(page);

  await page.getByRole("tab", { name: "Custom" }).click();
  await page.getByLabel("From", { exact: true }).fill(start);
  await expect(page.getByLabel("To", { exact: true })).toHaveValue(today);
  await settled(page);

  await expect(
    chart(card(page, "Hours over time")).locator("svg text", { hasText: /^W\d+$/ }),
  ).not.toHaveCount(0);
  await expectDrawn(page, answer);
  await expect(card(page, "Hours over time")).toContainText(/Hours per week/);
});

test("hovering a column shows its tooltip with each customer's hours", async ({
  page,
  request,
}) => {
  const answer = await report(request, { period: "month", offset: -1 });
  await page.goto("/next/reports");
  await settled(page);
  await page.getByRole("button", { name: "Previous month" }).click();
  await expect(page.getByRole("main").locator("span[aria-live='polite']")).not.toContainText(
    "to date",
  );
  await settled(page);

  // The last column: the month's last day with time, at the chart's right.
  const drawn = columns(answer);
  const last = drawn[drawn.length - 1];
  const overTime = card(page, "Hours over time");
  const box = await chart(overTime).boundingBox();
  if (!box) throw new Error("Hours over time is not drawn");
  await chart(overTime).hover({ position: { x: box.width - 20, y: box.height / 2 } });

  const tooltip = overTime.locator(TOOLTIP);
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText(dayTitle(last.start));
  for (const customer of answer.customers) {
    const hours = last.hours[String(customer.id)];
    if (!hours) continue;
    const line = `${escape(customer.name)}\\s*${escape(formatNumber(hours, 1))} h`;
    await expect(tooltip).toContainText(new RegExp(line));
  }
  await expect(tooltip).toContainText(
    new RegExp(`Total\\s*${escape(formatNumber(total(last.hours), 1))} h`),
  );
  await expect(tooltip).toContainText("7-day avg");

  // Cumulative vs target's: the hours so far and the target by then.
  const cumulative = card(page, "Cumulative vs target");
  const area = await chart(cumulative).boundingBox();
  if (!area) throw new Error("Cumulative vs target is not drawn");
  await chart(cumulative).hover({ position: { x: area.width / 2, y: area.height / 2 } });
  const hoursSoFar = cumulative.locator(TOOLTIP);
  await expect(hoursSoFar).toBeVisible();
  await expect(hoursSoFar).toContainText("Total so far");
  await expect(hoursSoFar).toContainText("Target by then");
});

test.describe("at a phone's width", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("both charts fit the screen", async ({ page, request }) => {
    const answer = await report(request, { period: "month", offset: -1 });
    await page.goto("/next/reports");
    await settled(page);
    await page.getByRole("button", { name: "Previous month" }).click();
    await expect(page.getByRole("main").locator("span[aria-live='polite']")).not.toContainText(
      "to date",
    );
    await settled(page);
    expect(columns(answer).length).toBeGreaterThan(0);

    for (const title of ["Hours over time", "Cumulative vs target"]) {
      const region = card(page, title);
      await region.scrollIntoViewIfNeeded();
      const svg = chart(region).locator("svg");
      await expect(svg).toBeVisible();
      const box = await svg.boundingBox();
      expect(box?.width ?? 0).toBeGreaterThan(250);
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);
      expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
    }
    const widths = await page.evaluate(() => ({
      page: document.documentElement.scrollWidth,
      body: document.body.scrollWidth,
    }));
    expect(widths.page).toBeLessThanOrEqual(390);
    expect(widths.body).toBeLessThanOrEqual(390);
  });
});
