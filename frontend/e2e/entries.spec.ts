/**
 * Add time entry on /next/time (spec next-ui-build-2, ticket 06; decision
 * 34): the row's ⋮ menu opens the entry form in the drawer, starting an hour
 * ago and ending now on the user's clock. It adds an entry with times of its
 * own, a comment and a work item, and the card's hours follow; on the Demo
 * customer, "Store to tracker" posts the comment to the Demo tracker's work
 * item. An end before the start is refused before saving, and the form fits
 * a phone.
 *
 * Start from past time (ticket 07): the row's ⋮ menu opens its form at now on
 * the user's clock; started an hour ago, the row is ticked and the rail's
 * timer shows the hour it has run; while it runs the form refuses another. A
 * time more than 2 minutes ahead is refused before sending, one a minute
 * ahead is not (ticket 13).
 *
 * Manage entries (ticket 08): the row's ⋮ menu lists the project's finished
 * entries this week (the seed's on Solberga Energi's Dashboards); an entry is
 * edited to times of its own and deleted in its row, and the list's total and
 * the card's hours follow each change. The seed's entry across midnight shows
 * both of its days (ticket 13). The list fits a phone.
 *
 * The specs share one seeded database: the entries added here are on
 * Solberga Energi's Admin and Demo Webshop's Checkout, and those edited and
 * deleted on Solberga Energi's Dashboards, whose hours the other specs compare
 * only before and after their own changes. The timers started here are
 * discarded again.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { rangeLabel } from "../src/time/format";
import {
  discardRunningTimers,
  noUpdateBadge,
  projectId,
  runningTimers,
  timeView,
} from "./global-setup";

type TimeEntry = components["schemas"]["TimeEntry"];

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

test.beforeEach(async ({ page }) => {
  await noUpdateBadge(page);
});

async function openTimeTracker(page: Page) {
  await page.goto("/next/time");
  await expect(page.getByRole("region", { name: "Granvik Logistik" })).toBeVisible();
}

function projectRow(page: Page, customer: string, project: string) {
  return page
    .getByRole("region", { name: customer })
    .getByRole("listitem")
    .filter({ has: page.getByTitle(project, { exact: true }) });
}

/** A notification (the shell's toasts are list items named by their text). */
function notification(page: Page, text: string | RegExp) {
  return page.getByRole("listitem", { name: text });
}

/**
 * A notification shown while a drawer stays open: the toast is drawn above it, but
 * the modal drawer hides the rest of the page from the accessibility tree (the
 * Toaster's live region still announces it).
 */
function notificationBehind(page: Page, text: string | RegExp) {
  return page.getByRole("listitem", { name: text, includeHidden: true });
}

function railTimers(page: Page) {
  return page.getByRole("navigation", { name: "Main" }).getByRole("list", { name: "Running timers" });
}

/** The row's ⋮ menu → Add time entry: the drawer. */
async function openEntryForm(page: Page, customer: string, project: string) {
  const row = projectRow(page, customer, project);
  await row.getByRole("button", { name: `${project} menu` }).click();
  await page.getByRole("menuitem", { name: "Add time entry" }).click();
  const drawer = page.getByRole("dialog", { name: "Add time entry" });
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText(`${project} – ${customer}`);
  return drawer;
}

/** A moment on the user's clock (the zone /api/me gives): its day and HH:MM. */
async function userClock(request: APIRequestContext, instant: Date) {
  const { timezone } = (await (await request.get("/api/me")).json()) as { timezone: string };
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
      .formatToParts(instant)
      .map((part) => [part.type, part.value]),
  );
  return { day: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/** Today on the user's clock, YYYY-MM-DD. */
async function today(request: APIRequestContext): Promise<string> {
  return (await userClock(request, new Date())).day;
}

/** A project's hours today, as GET /api/time answers them. */
async function hoursToday(
  request: APIRequestContext,
  customer: string,
  project: string,
): Promise<number> {
  const view = await timeView(request, { span: "Day" });
  return view.customers.find((c) => c.name === customer)!.projects.find((p) => p.name === project)!
    .hours;
}

test("Add time entry adds an entry of its own times, and the card's hours follow", async ({
  page,
  request,
}) => {
  const day = await today(request);
  const before = await hoursToday(request, "Solberga Energi", "Admin");
  await openTimeTracker(page);

  const drawer = await openEntryForm(page, "Solberga Energi", "Admin");
  // An hour ago until now, on the user's clock.
  await expect(drawer.getByRole("status")).toHaveText(/^1\.00 h/);
  await expect(drawer.getByRole("button", { name: "Add", exact: true })).toBeEnabled();
  // Today 00:05 – 00:35: within today whenever the test runs.
  await drawer.getByLabel("Start date").fill(day);
  await drawer.getByLabel("Start time").fill("00:05");
  await drawer.getByLabel("End date").fill(day);
  await drawer.getByLabel("End time").fill("00:35");
  await expect(drawer.getByRole("status")).toHaveText("0.50 h");
  await drawer.getByRole("textbox", { name: "Comment" }).fill("Sorted the invoices");
  // Solberga Energi has no tracker: a plain work item field.
  await expect(drawer.getByRole("region", { name: "Tracker" })).toHaveCount(0);
  await drawer.getByRole("textbox", { name: "Work item" }).fill("4711");

  const sent = page.waitForRequest("**/api/entries");
  await drawer.getByRole("button", { name: "Add", exact: true }).click();

  expect((await sent).postDataJSON()).toMatchObject({
    start: `${day}T00:05`,
    end: `${day}T00:35`,
    comment: "Sorted the invoices",
    work_item_id: 4711,
    store_to_tracker: false,
  });
  await expect(notification(page, "Entry added")).toBeVisible();
  await expect(drawer).toBeHidden();
  const after = await hoursToday(request, "Solberga Energi", "Admin");
  expect(after).toBeCloseTo(before + 0.5, 2);
  await expect(projectRow(page, "Solberga Energi", "Admin")).toContainText(
    `${after.toFixed(2)} h`,
  );
});

test("Store to tracker posts the comment to the Demo tracker's work item", async ({
  page,
  request,
}) => {
  const before = await hoursToday(request, "Demo Webshop", "Checkout");
  await openTimeTracker(page);

  const drawer = await openEntryForm(page, "Demo Webshop", "Checkout");
  const tracker = drawer.getByRole("region", { name: "Tracker" });
  // The customer covers both of the Demo tracker's projects; the project's
  // default item (story 103) is chosen once the first sync has listed it.
  await expect(tracker.getByLabel("Tracker project")).toHaveValue("Webshop");
  await expect(tracker.getByRole("combobox", { name: "Tracker-ID" })).toHaveValue(
    "User Story: 103 - Show the order summary beside the payment form",
    { timeout: 30_000 },
  );
  const store = tracker.getByRole("switch", { name: "Store to tracker" });
  await expect(store).toBeChecked();
  await expect(tracker).toContainText("Posts the comment to the work item when you save.");
  await drawer.getByRole("textbox", { name: "Comment" }).fill("Reviewed the order summary");

  const sent = page.waitForRequest("**/api/entries");
  const answered = page.waitForResponse("**/api/entries");
  await drawer.getByRole("button", { name: "Add", exact: true }).click();

  expect((await sent).postDataJSON()).toMatchObject({
    comment: "Reviewed the order summary",
    work_item_id: 103,
    store_to_tracker: true,
  });
  const entry = await (await answered).json();
  expect(entry.tracker).toEqual({ stored: true, message: "Comment added successfully." });
  await expect(notification(page, "Entry added")).toBeVisible();
  await expect(notification(page, "Comment added successfully.")).toBeVisible();
  await expect(drawer).toBeHidden();
  // An hour ago until now: today's hours grow, unless that hour began yesterday.
  const day = await today(request);
  const added = entry.start_local.startsWith(day) ? entry.hours : 0;
  expect(await hoursToday(request, "Demo Webshop", "Checkout")).toBeCloseTo(before + added, 2);
});

test("an end before the start is refused before saving", async ({ page }) => {
  await openTimeTracker(page);

  const drawer = await openEntryForm(page, "Solberga Energi", "Admin");
  await expect(drawer.getByRole("status")).toHaveText(/^1\.00 h/);
  await drawer.getByLabel("Start date").fill("2026-03-02");
  await drawer.getByLabel("Start time").fill("10:00");
  await drawer.getByLabel("End date").fill("2026-03-02");
  await drawer.getByLabel("End time").fill("09:59");

  await expect(drawer.getByRole("status")).toHaveText("The end is before the start.");
  await expect(drawer.getByRole("button", { name: "Add", exact: true })).toBeDisabled();
  await drawer.getByRole("button", { name: "Close" }).click();
  await drawer.getByRole("button", { name: "Discard" }).click();
  await expect(drawer).toBeHidden();
});

test("the entry form fits a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openTimeTracker(page);

  const drawer = await openEntryForm(page, "Solberga Energi", "Admin");
  await expect.poll(async () => await drawer.boundingBox()).toMatchObject({ x: 0, width: 390 });
  for (const label of ["Start date", "Start time", "End date", "End time"]) {
    await expect(drawer.getByLabel(label)).toBeInViewport();
  }
  await expect(drawer.getByRole("textbox", { name: "Work item" })).toBeInViewport();
  await expect(drawer.getByRole("button", { name: "Add", exact: true })).toBeInViewport();
  await drawer.getByRole("button", { name: "Cancel" }).click();
  await expect(drawer).toBeHidden();
});

/** The row's ⋮ menu → Start from past time: the drawer. */
async function openPastStartForm(page: Page, customer: string, project: string) {
  const row = projectRow(page, customer, project);
  await row.getByRole("button", { name: `${project} menu` }).click();
  await page.getByRole("menuitem", { name: "Start from past time" }).click();
  const drawer = page.getByRole("dialog", { name: "Start from past time" });
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText(`${project} – ${customer}`);
  return drawer;
}

test("Start from past time starts the timer an hour ago, and the rail shows its time", async ({
  page,
  request,
}) => {
  await discardRunningTimers(request);
  try {
    await openTimeTracker(page);
    const row = projectRow(page, "Solberga Energi", "Admin");
    await expect(row.getByRole("checkbox", { name: "Start timer: Admin" })).not.toBeChecked();

    const drawer = await openPastStartForm(page, "Solberga Energi", "Admin");
    // At first now, on the user's clock.
    const now = await userClock(request, new Date());
    await expect(drawer.getByLabel("Date", { exact: true })).toHaveValue(now.day);
    const hourAgo = await userClock(request, new Date(Date.now() - HOUR_MS));
    await drawer.getByLabel("Date", { exact: true }).fill(hourAgo.day);
    await drawer.getByLabel("Time", { exact: true }).fill(hourAgo.time);

    const sent = page.waitForRequest("**/api/timers/start");
    await drawer.getByRole("button", { name: "Start", exact: true }).click();

    expect((await sent).postDataJSON()).toMatchObject({
      start_time: `${hourAgo.day}T${hourAgo.time}`,
    });
    await expect(notification(page, /^Timer started on Admin from \d\d:\d\d/)).toBeVisible();
    await expect(drawer).toBeHidden();
    await expect(row.getByRole("checkbox", { name: "Timer running: Admin" })).toBeChecked();
    // It ticks from its real start: an hour (and the seconds of that minute) ago.
    const inRail = railTimers(page)
      .getByRole("listitem")
      .filter({ hasText: "Solberga Energi / Admin" })
      .getByRole("timer");
    await expect(inRail).toHaveText(/^1:0[01]:\d\d$/);
    await expect(row.getByRole("timer")).toHaveText(/^1:0[01]:\d\d$/);

    // While it runs, the form refuses another start.
    const again = await openPastStartForm(page, "Solberga Energi", "Admin");
    await expect(again.getByRole("alert")).toHaveText(
      "A timer already runs on Admin. Stop it first.",
    );
    await expect(again.getByRole("button", { name: "Start", exact: true })).toBeDisabled();
    await again.getByRole("button", { name: "Cancel" }).click();
    await expect(again).toBeHidden();
  } finally {
    await discardRunningTimers(request);
  }
});

test("Start from past time refuses a start over 2 minutes ahead, not a minute ahead", async ({
  page,
  request,
}) => {
  await discardRunningTimers(request);
  try {
    await openTimeTracker(page);
    const drawer = await openPastStartForm(page, "Solberga Energi", "Admin");
    const date = drawer.getByLabel("Date", { exact: true });
    const time = drawer.getByLabel("Time", { exact: true });
    const start = drawer.getByRole("button", { name: "Start", exact: true });
    // The user's zone is known once the form shows now there.
    await expect(date).toHaveValue((await userClock(request, new Date())).day);

    // Five minutes ahead, in whole minutes over four: refused, and why.
    const ahead = await userClock(request, new Date(Date.now() + 5 * MINUTE_MS));
    await date.fill(ahead.day);
    await time.fill(ahead.time);
    await expect(drawer.getByRole("alert")).toHaveText(
      "That is in the future. Pick a time up to now.",
    );
    await expect(start).toBeDisabled();

    // A minute ahead, in whole minutes under one: within the 2 minutes, here and on the server.
    const soon = await userClock(request, new Date(Date.now() + MINUTE_MS));
    await date.fill(soon.day);
    await time.fill(soon.time);
    await expect(drawer.getByRole("alert")).toHaveCount(0);
    await expect(start).toBeEnabled();
    const sent = page.waitForRequest("**/api/timers/start");
    await start.click();

    expect((await sent).postDataJSON()).toMatchObject({ start_time: `${soon.day}T${soon.time}` });
    await expect(notification(page, `Timer started on Admin from ${soon.time}`)).toBeVisible();
    await expect(drawer).toBeHidden();
    await expect(
      projectRow(page, "Solberga Energi", "Admin").getByRole("checkbox", {
        name: "Timer running: Admin",
      }),
    ).toBeChecked();
  } finally {
    await discardRunningTimers(request);
  }
  // None left running for the other tests.
  expect(await runningTimers(request)).toEqual([]);
});

/**
 * A project's row on the card behind an open drawer: the drawer is modal, so
 * the page behind it is hidden from the accessibility tree meanwhile.
 */
function rowBehind(page: Page, customer: string, project: string) {
  return page
    .getByRole("region", { name: customer, includeHidden: true })
    .getByRole("listitem", { includeHidden: true })
    .filter({ has: page.getByTitle(project, { exact: true }) });
}

/** The row's ⋮ menu → Manage entries: the drawer. */
async function openEntriesList(page: Page, customer: string, project: string) {
  const row = projectRow(page, customer, project);
  await row.getByRole("button", { name: `${project} menu` }).click();
  await page.getByRole("menuitem", { name: "Manage entries" }).click();
  const drawer = page.getByRole("dialog", { name: "Entries" });
  await expect(drawer).toBeVisible();
  return drawer;
}

/** A project's hours this week, as GET /api/time answers them. */
async function hoursThisWeek(
  request: APIRequestContext,
  customer: string,
  project: string,
): Promise<number> {
  const view = await timeView(request, { span: "Week" });
  return view.customers.find((c) => c.name === customer)!.projects.find((p) => p.name === project)!
    .hours;
}

/** The project's finished entries this week, newest first (GET /api/projects/{id}/entries). */
async function entriesThisWeek(request: APIRequestContext, project: number): Promise<TimeEntry[]> {
  const { start, end } = await timeView(request, { span: "Week" });
  const response = await request.get(`/api/projects/${project}/entries`, {
    params: { start, end },
  });
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { entries: TimeEntry[] }).entries;
}

/** The list's footer: "3 entries · 4.25 h", the hours summed as the list sums them. */
function totalText(entries: TimeEntry[]): string {
  const hours = entries.reduce((sum, entry) => sum + entry.hours, 0);
  return `${entries.length} ${entries.length === 1 ? "entry" : "entries"} · ${hours.toFixed(2)} h`;
}

test("Manage entries edits an entry and deletes one, and the card's hours follow", async ({
  page,
  request,
}) => {
  const dashboards = await projectId(request, "Solberga Energi", "Dashboards");
  const listed = await entriesThisWeek(request, dashboards);
  // One of the seed's three entries this week (scripts/seed_demo.py, WEEK_PROJECT).
  const target = listed.find((entry) => entry.comment === "Built the load chart")!;
  expect(target).toBeDefined();
  const day = target.start_local.slice(0, 10);
  const before = await hoursThisWeek(request, "Solberga Energi", "Dashboards");
  await openTimeTracker(page);
  await page.getByRole("tab", { name: "Week" }).click();
  const card = projectRow(page, "Solberga Energi", "Dashboards");
  await expect(card).toContainText(`${before.toFixed(2)} h`);

  const drawer = await openEntriesList(page, "Solberga Energi", "Dashboards");
  await expect(drawer).toContainText("Dashboards – Solberga Energi · this week");
  await expect(drawer.getByRole("listitem")).toHaveCount(listed.length);
  await expect(drawer).toContainText(totalText(listed));

  // Edit: the entry form filled in, with a back arrow to the list. The times
  // are new ones (the seed's start at 06:00 or from Monday 00:00), so both are sent as picked.
  await drawer
    .getByRole("listitem")
    .filter({ hasText: "Built the load chart" })
    .getByRole("button", { name: /^Edit the entry of / })
    .click();
  const form = page.getByRole("dialog", { name: "Edit entry" });
  await expect(form).toBeVisible();
  await expect(form.getByRole("button", { name: "Back to the entries" })).toBeVisible();
  await expect(form.getByLabel("Start date")).toHaveValue(day);
  await expect(form.getByRole("textbox", { name: "Comment" })).toHaveValue("Built the load chart");
  await form.getByLabel("Start time").fill("05:15");
  await form.getByLabel("End date").fill(day);
  await form.getByLabel("End time").fill("05:45");
  await expect(form.getByRole("status")).toHaveText("0.50 h");
  await form.getByRole("textbox", { name: "Comment" }).fill("Rebuilt the load chart");

  const sent = page.waitForRequest(
    (r) => r.method() === "PUT" && r.url().includes("/api/entries/"),
  );
  await form.getByRole("button", { name: "Save", exact: true }).click();

  expect((await sent).postDataJSON()).toMatchObject({
    start: `${day}T05:15`,
    end: `${day}T05:45`,
    comment: "Rebuilt the load chart",
  });
  await expect(notificationBehind(page, "Entry saved: 0.50 h")).toBeVisible();
  // Saving returns to the list, with the entry as saved.
  const list = page.getByRole("dialog", { name: "Entries" });
  await expect(list).toBeVisible();
  const edited = list.getByRole("listitem").filter({ hasText: "Rebuilt the load chart" });
  await expect(edited).toContainText("05:15 → 05:45");
  await expect(edited).toContainText("0.50 h");
  const afterEdit = await hoursThisWeek(request, "Solberga Energi", "Dashboards");
  expect(afterEdit).toBeCloseTo(before - target.hours + 0.5, 2);
  await expect(list).toContainText(totalText(await entriesThisWeek(request, dashboards)));
  // The card behind the drawer has loaded again.
  const behind = rowBehind(page, "Solberga Energi", "Dashboards");
  await expect(behind).toContainText(`${afterEdit.toFixed(2)} h`);

  // Delete: the row turns into its question.
  await edited.getByRole("button", { name: /^Delete the entry of / }).click();
  const question = list
    .getByRole("listitem")
    // A day in another year than today's carries its year ("Thu 31 Dec 2026" in a week that
    // spans New Year).
    .getByRole("alertdialog", {
      name: /^Delete this entry\? 0\.50 h on \w{3} \d{1,2} \w{3}( \d{4})?$/,
    });
  await expect(question).toBeVisible();
  await expect(list.getByRole("alertdialog")).toHaveCount(1);
  await question.getByRole("button", { name: "Delete", exact: true }).click();

  await expect(notificationBehind(page, "Entry deleted")).toBeVisible();
  await expect(list.getByRole("listitem")).toHaveCount(listed.length - 1);
  await expect(list.getByText("Rebuilt the load chart")).toHaveCount(0);
  const afterDelete = await hoursThisWeek(request, "Solberga Energi", "Dashboards");
  expect(afterDelete).toBeCloseTo(before - target.hours, 2);
  await expect(list).toContainText(totalText(await entriesThisWeek(request, dashboards)));
  await expect(behind).toContainText(`${afterDelete.toFixed(2)} h`);
  await list.getByRole("button", { name: "Close" }).click();
  await expect(list).toBeHidden();
  await expect(card).toContainText(`${afterDelete.toFixed(2)} h`);
});

/** Days from a `YYYY-MM-DD` day, as one. */
function addDays(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** A day as the list shows it: "Wed 16 Dec", with its year when that is not `thisYear`. */
function dayShown(day: string, thisYear: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC",
      weekday: "short",
      day: "numeric",
      month: "short",
    })
      .formatToParts(new Date(`${day}T00:00:00Z`))
      .map((part) => [part.type, part.value]),
  );
  const shown = `${parts.weekday} ${parts.day} ${parts.month}`;
  return day.startsWith(thisYear) ? shown : `${shown} ${day.slice(0, 4)}`;
}

test("Manage entries shows the entry across midnight with both its days", async ({
  page,
  request,
}) => {
  // The seed's (scripts/seed_demo.py, MIDNIGHT): from 22:30 on a weekday at
  // least two days ago to 00:45 the next day, on the day it starts.
  const dashboards = await projectId(request, "Solberga Energi", "Dashboards");
  const thisDay = await today(request);
  const response = await request.get(`/api/projects/${dashboards}/entries`, {
    params: { start: addDays(thisDay, -10), end: thisDay },
  });
  expect(response.ok()).toBe(true);
  const { entries } = (await response.json()) as { entries: TimeEntry[] };
  const entry = entries.find((e) => e.comment === "Evening release")!;
  expect(entry).toBeDefined();
  const day = entry.start_local.slice(0, 10);
  const nextDay = addDays(day, 1);
  expect(entry.start_local.slice(11, 16)).toBe("22:30");
  expect(entry.end_local.slice(0, 16)).toBe(`${nextDay} 00:45`);

  // A custom range of that one day.
  const range = { start: day, end: day };
  await openTimeTracker(page);
  const dateRange = page.getByRole("button", { name: /^Date range:/ });
  await dateRange.click();
  await page.getByLabel("From").fill(day);
  await page.getByLabel("To").fill(day);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tab", { name: "Custom" })).toHaveAttribute("aria-selected", "true");
  await expect(dateRange).toHaveAccessibleName(`Date range: ${rangeLabel(range)}`);

  const drawer = await openEntriesList(page, "Solberga Energi", "Dashboards");
  await expect(drawer).toContainText(`Dashboards – Solberga Energi · ${rangeLabel(range)}`);
  const row = drawer.getByRole("listitem").filter({ hasText: "Evening release" });
  await expect(row).toHaveCount(1);
  // Its start's day, then the end with its own day.
  const thisYear = thisDay.slice(0, 4);
  await expect(row).toContainText(dayShown(day, thisYear));
  await expect(row).toContainText(`22:30 → ${dayShown(nextDay, thisYear)} 00:45`);
  await expect(row).toContainText("2.25 h");
  await drawer.getByRole("button", { name: "Close" }).click();
  await expect(drawer).toBeHidden();
});

test("Manage entries fits a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openTimeTracker(page);
  await page.getByRole("tab", { name: "Week" }).click();

  const drawer = await openEntriesList(page, "Solberga Energi", "Dashboards");
  await expect.poll(async () => await drawer.boundingBox()).toMatchObject({ x: 0, width: 390 });
  const row = drawer.getByRole("listitem").first();
  await expect(row.getByRole("button", { name: /^Edit the entry of / })).toBeInViewport();
  await expect(row.getByRole("button", { name: /^Delete the entry of / })).toBeInViewport();
  await expect(drawer.getByRole("button", { name: "Add time entry" })).toBeInViewport();
  await drawer.getByRole("button", { name: "Close" }).click();
  await expect(drawer).toBeHidden();
});
