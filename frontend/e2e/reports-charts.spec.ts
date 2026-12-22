/**
 * The charts on /next/reports (spec next-ui-build-4, tickets 05 and 06):
 * ECharts loads with the Reports page alone, never with the Time Tracker;
 * Hours over time and Cumulative vs target draw the seeded time in the
 * customers' colours, for this month (a column per day with time) and for a
 * custom range of 100 days (a column per week); hovering a column shows its
 * tooltip with each customer's hours; at a phone's width both fit the screen.
 * Hours by project, Hours by customer and Top work items draw their top bars
 * in the customers' colours, side by side on a desktop and one under the
 * other on a phone; a click on a customer's bar shows only that customer.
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

function tile(page: Page, name: string): Locator {
  return page.getByRole("group", { name, exact: true });
}

/** Opens the month before this one, a whole month of the seed's time, and waits for its report. */
async function openLastMonth(page: Page): Promise<void> {
  await page.goto("/next/reports");
  await settled(page);
  await page.getByRole("button", { name: "Previous month" }).click();
  await expect(page.getByRole("main").locator("span[aria-live='polite']")).not.toContainText(
    "to date",
  );
  await settled(page);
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

// ── The bar charts (ticket 06) ──────────────────────────────────────────────

/** A bar as the page should draw it, worked out from the API's answer. */
interface ExpectedBar {
  label: string;
  hours: number;
  color: string;
  customer: string;
  customerId: number;
  /** The tooltip's title. */
  title: string;
}

/** "40.0 h": a bar's hours, at its end and in its tooltip. */
function hoursLabel(hours: number): string {
  return `${formatNumber(hours, 1)} h`;
}

function colorOf(answer: Report, id: number): string {
  return answer.customers.find((customer) => customer.id === id)?.color ?? NO_COLOR;
}

function nameOf(answer: Report, id: number): string {
  return (
    answer.customers.find((customer) => customer.id === id)?.name ??
    answer.breakdown.find((customer) => customer.id === id)?.name ??
    `Customer ${id}`
  );
}

/** The `count` with the most hours, most first. */
function topOf<T extends { hours: number }>(items: T[], count: number): T[] {
  return items
    .filter((item) => item.hours > 0)
    .sort((a, b) => b.hours - a.hours)
    .slice(0, count);
}

/** Hours by project: the top 12, "Project · Customer" with more than one customer shown. */
function projectBarsOf(answer: Report): ExpectedBar[] {
  const several = answer.breakdown.length > 1;
  const projects = answer.breakdown.flatMap((owner) =>
    owner.projects.map((project) => ({ owner, project, hours: project.hours })),
  );
  return topOf(projects, 12).map(({ owner, project, hours }) => ({
    label: several ? `${project.name} · ${owner.name}` : project.name,
    hours,
    color: colorOf(answer, owner.id),
    customer: owner.name,
    customerId: owner.id,
    title: project.name,
  }));
}

/** Hours by customer: the top 12. */
function customerBarsOf(answer: Report): ExpectedBar[] {
  return topOf(answer.breakdown, 12).map((owner) => ({
    label: owner.name,
    hours: owner.hours,
    color: colorOf(answer, owner.id),
    customer: owner.name,
    customerId: owner.id,
    title: owner.name,
  }));
}

/** Top work items: the top 10, "· Customer" with more than one customer shown. */
function workItemBarsOf(answer: Report): ExpectedBar[] {
  const several = answer.breakdown.length > 1;
  return topOf(answer.work_items, 10).map((item) => {
    const customer = nameOf(answer, item.customer_id);
    return {
      label: several ? `${item.label} · ${customer}` : item.label,
      hours: item.hours,
      color: colorOf(answer, item.customer_id),
      customer,
      customerId: item.customer_id,
      title: item.label,
    };
  });
}

/** A text or a shape of a chart's SVG, where it is on the page. */
interface Drawn {
  text: string;
  fill: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A chart's texts and shapes. */
async function drawnIn(region: Locator): Promise<{ texts: Drawn[]; paths: Drawn[] }> {
  return chart(region)
    .locator("svg")
    .evaluate((svg) => {
      const drawn = (element: Element) => {
        const box = element.getBoundingClientRect();
        return {
          text: element.textContent ?? "",
          fill: element.getAttribute("fill"),
          x: box.x,
          y: box.y,
          width: box.width,
          height: box.height,
        };
      };
      return {
        texts: [...svg.querySelectorAll("text")].map(drawn),
        paths: [...svg.querySelectorAll("path")].map(drawn),
      };
    });
}

/** A label as drawn: whole, or cut with "…" past its column. */
function shows(text: string, label: string): boolean {
  return text === label || (text.endsWith("…") && label.startsWith(text.slice(0, -1)));
}

const middle = (shape: Drawn) => shape.y + shape.height / 2;

/** The bar on `bar`'s row: its label, then a shape in its colour on the same row. */
function barShape(drawn: { texts: Drawn[]; paths: Drawn[] }, bar: ExpectedBar): Drawn | undefined {
  const label = drawn.texts.find((text) => shows(text.text, bar.label));
  if (!label) return undefined;
  return drawn.paths.find(
    (path) =>
      path.fill === bar.color && path.height <= 20 && Math.abs(middle(path) - middle(label)) < 6,
  );
}

/** `bar`'s shape, scrolled into the window so the pointer can reach it. */
async function barOnScreen(region: Locator, bar: ExpectedBar): Promise<Drawn> {
  await region.scrollIntoViewIfNeeded();
  const shape = barShape(await drawnIn(region), bar);
  if (!shape) throw new Error(`${bar.label} is not drawn`);
  return shape;
}

/** Where `locator` is on the page, scrolled or not. */
async function pageBox(locator: Locator) {
  return locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return { x: box.x, y: box.y + window.scrollY, width: box.width, height: box.height };
  });
}

/**
 * What of `bars` the chart in `region` does not draw: each bar's label, a
 * bar in its customer's colour on its row and its hours at the end of it.
 */
async function missingBars(region: Locator, bars: ExpectedBar[]): Promise<string[]> {
  const drawn = await drawnIn(region);
  return bars.flatMap((bar) => {
    const shape = barShape(drawn, bar);
    if (!shape) return [`${bar.label}: no bar in ${bar.color}`];
    const value = drawn.texts.find(
      (text) => text.text === hoursLabel(bar.hours) && Math.abs(middle(text) - middle(shape)) < 6,
    );
    return value ? [] : [`${bar.label}: no ${hoursLabel(bar.hours)}`];
  });
}

/** Expects the bar chart in `region` to draw `bars`, or to say `empty` without any. */
async function expectBars(region: Locator, bars: ExpectedBar[], empty: string): Promise<void> {
  if (bars.length === 0) {
    await expect(region).toContainText(empty);
    return;
  }
  await expect(chart(region).locator("svg")).toBeVisible();
  await expect.poll(() => missingBars(region, bars)).toEqual([]);
}

test("the three bar charts draw the seeded time in the customers' colours", async ({
  page,
  request,
}) => {
  const answer = await report(request, { period: "month", offset: -1 });
  await openLastMonth(page);

  const byProject = card(page, "Hours by project");
  const byCustomer = card(page, "Hours by customer");
  const workItems = card(page, "Top work items");
  const projects = projectBarsOf(answer);
  expect(answer.breakdown.length).toBeGreaterThan(1);
  expect(projects.length).toBeGreaterThan(0);
  expect(projects.every((bar) => bar.label.includes(" · "))).toBe(true);

  await expectBars(byProject, projects, "No projects.");
  await expectBars(byCustomer, customerBarsOf(answer), "No data.");
  await expectBars(workItems, workItemBarsOf(answer), "No linked work items.");
  await expect(byCustomer).toContainText("Click a customer to show only theirs");

  // Side by side on a desktop, Top work items under them.
  const left = await pageBox(byProject);
  const right = await pageBox(byCustomer);
  const below = await pageBox(workItems);
  expect(Math.abs(left.y - right.y)).toBeLessThan(2);
  expect(right.x).toBeGreaterThan(left.x + left.width);
  expect(below.y).toBeGreaterThan(Math.max(left.y + left.height, right.y + right.height));

  // The top project's tooltip names it, its customer and its hours.
  const [first] = projects;
  const shape = await barOnScreen(byProject, first);
  await page.mouse.move(shape.x + shape.width / 2, middle(shape));
  const tooltip = byProject.locator(TOOLTIP);
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText(
    new RegExp(
      `^${escape(first.title)}${escape(first.customer)}\\s*${escape(hoursLabel(first.hours))}$`,
    ),
  );
});

test("a click on a customer's bar shows only that customer", async ({ page, request }) => {
  const answer = await report(request, { period: "month", offset: -1 });
  const offered = new Set(answer.customers.filter((c) => c.enabled).map((c) => c.id));
  const target = customerBarsOf(answer).find((bar) => offered.has(bar.customerId));
  if (!target) throw new Error("no customer the toolbar offers has time last month");
  const narrowed = await report(request, {
    period: "month",
    offset: -1,
    customer_id: target.customerId,
  });
  expect(narrowed.totals.hours.value).toBeLessThan(answer.totals.hours.value);
  await openLastMonth(page);
  const hours = tile(page, "Total hours");
  await expect(hours).toContainText(formatNumber(answer.totals.hours.value, 1));

  const byCustomer = card(page, "Hours by customer");
  await expectBars(byCustomer, customerBarsOf(answer), "No data.");
  const shape = await barOnScreen(byCustomer, target);
  await page.mouse.click(shape.x + shape.width / 2, middle(shape));

  await expect(page.getByRole("button", { name: `Customers: ${target.customer}` })).toBeVisible();
  await settled(page);
  await expect(hours).toContainText(formatNumber(narrowed.totals.hours.value, 1));
  await expect(byCustomer).toHaveCount(0);
  // One customer shown: the projects are named without it, and take the row alone.
  await expectBars(card(page, "Hours by project"), projectBarsOf(narrowed), "No projects.");
  const alone = await pageBox(card(page, "Hours by project"));
  const workItems = await pageBox(card(page, "Top work items"));
  expect(Math.abs(alone.width - workItems.width)).toBeLessThan(2);
});

test.describe("the bar charts at a phone's width", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("stack in one column, each inside the screen", async ({ page, request }) => {
    const answer = await report(request, { period: "month", offset: -1 });
    await openLastMonth(page);

    const titles = ["Hours by project", "Hours by customer", "Top work items"];
    const boxes = [];
    for (const title of titles) {
      const box = await pageBox(card(page, title));
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      boxes.push(box);
    }
    // One under the other, as wide as each other.
    for (let i = 1; i < boxes.length; i++) {
      expect(Math.abs(boxes[i].x - boxes[0].x)).toBeLessThan(2);
      expect(Math.abs(boxes[i].width - boxes[0].width)).toBeLessThan(2);
      expect(boxes[i].y).toBeGreaterThanOrEqual(boxes[i - 1].y + boxes[i - 1].height);
    }

    const byProject = card(page, "Hours by project");
    await expectBars(byProject, projectBarsOf(answer), "No projects.");
    const svg = await pageBox(chart(byProject).locator("svg"));
    expect(svg.width).toBeGreaterThan(250);
    expect(svg.x + svg.width).toBeLessThanOrEqual(390);
    const widths = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(widths).toBeLessThanOrEqual(390);
  });
});
