/**
 * Timers on /next/time (spec next-ui-build-1, decision 19 (c) and (g)):
 * ticking a project starts its timer, which then ticks in its row and in the
 * rail; the stop dialog moves the entry to another project, stops it at a
 * date and time of its own (yesterday's) with a comment, stores the comment
 * to the Demo tracker's work item, deletes it, or, on Cancel, leaves it
 * running; a timer past the user's limit (9 h by default) is red, and each
 * of its warnings shows once.
 *
 * Every test starts with no timer running; a timer that has to be old already
 * is started through the API at a device time in the past (spec B6).
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import {
  discardRunningTimers,
  noUpdateBadge,
  projectId,
  runningTimers,
  startTimer,
  timeView,
} from "./global-setup";

const HOUR_MS = 3_600_000;

test.beforeEach(async ({ page, request }) => {
  await noUpdateBadge(page);
  await discardRunningTimers(request);
});

test.afterEach(async ({ request }) => {
  await discardRunningTimers(request);
});

function projectRow(page: Page, customer: string, project: string) {
  return page
    .getByRole("region", { name: customer })
    .getByRole("listitem")
    .filter({ has: page.getByTitle(project, { exact: true }) });
}

function railTimers(page: Page) {
  return page.getByRole("navigation", { name: "Main" }).getByRole("list", { name: "Running timers" });
}

/**
 * A notification (the shell's toasts are list items named by their text);
 * Fluent's live region, which says it to screen readers, is left out.
 */
function notification(page: Page, text: string | RegExp) {
  return page.getByRole("listitem", { name: text });
}

async function openTimeTracker(page: Page) {
  await page.goto("/next/time");
  await expect(page.getByRole("region", { name: "Granvik Logistik" })).toBeVisible();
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

/** The day before `day` (YYYY-MM-DD), counted in calendar days. */
function dayBefore(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, date - 1)).toISOString().slice(0, 10);
}

/** A project's hours over some days, as GET /api/time answers them. */
async function hours(
  request: APIRequestContext,
  range: { start: string; end: string },
  customer: string,
  project: string,
): Promise<number> {
  const view = await timeView(request, range);
  return view.customers.find((c) => c.name === customer)!.projects.find((p) => p.name === project)!
    .hours;
}

test("ticking a project starts its timer, ticking in its row and in the rail", async ({ page }) => {
  await openTimeTracker(page);
  const row = projectRow(page, "Granvik Logistik", "Support");

  // A click, not check(): the box ticks once the start is on its way.
  await row.getByRole("checkbox", { name: "Start timer: Support" }).click();

  await expect(row.getByRole("checkbox", { name: "Timer running: Support" })).toBeChecked();
  const inRow = row.getByRole("timer");
  await expect(inRow).toHaveText(/^0:00:\d\d$/);
  const inRail = railTimers(page)
    .getByRole("listitem")
    .filter({ hasText: "Granvik Logistik / Support" })
    .getByRole("timer");
  await expect(inRail).toBeVisible();
  const first = await inRow.textContent();
  await expect(inRow).not.toHaveText(first ?? "");
  // One clock: the row and the rail show the same second.
  await expect.poll(async () => (await inRow.textContent()) === (await inRail.textContent())).toBe(
    true,
  );
});

test("the stop dialog moves the entry, stops it yesterday at noon, with a comment", async ({
  page,
  request,
}) => {
  const from = await projectId(request, "Granvik Logistik", "Route planning");
  const to = await projectId(request, "Granvik Logistik", "Warehouse reports");
  // Started two days ago, forgotten: stopped yesterday at noon on the user's clock.
  const started = new Date(Date.now() - 48 * HOUR_MS);
  await startTimer(request, from, started);
  const now = await userClock(request, new Date());
  const yesterday = dayBefore(now.day);
  const stop = "12:00";
  const days = { start: (await userClock(request, started)).day, end: now.day };
  const before = await hours(request, days, "Granvik Logistik", "Warehouse reports");

  await openTimeTracker(page);
  await projectRow(page, "Granvik Logistik", "Route planning")
    .getByRole("checkbox", { name: "Timer running: Route planning" })
    .click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Route planning – Granvik Logistik");
  await dialog.getByRole("button", { name: "Log under a different project" }).click();
  await dialog.getByLabel("Project", { exact: true }).selectOption({ label: "Warehouse reports" });
  await expect(dialog).toContainText("Warehouse reports – Granvik Logistik");
  await dialog.getByRole("button", { name: "Set a custom stop time" }).click();
  // It starts at now on the user's clock.
  await expect(dialog.getByLabel("Stop date", { exact: true })).toHaveValue(now.day);
  await dialog.getByLabel("Stop date", { exact: true }).fill(yesterday);
  await dialog.getByLabel("Stop time", { exact: true }).fill(stop);
  await expect(dialog).toContainText(`Stop: ${yesterday} ${stop}`);
  await dialog.getByPlaceholder("What work was done?").fill("Planned the routes for the new depot");

  const sent = page.waitForRequest("**/api/timers/stop");
  const answered = page.waitForResponse("**/api/timers/stop");
  await dialog.getByRole("button", { name: "Save" }).click();

  expect((await sent).postDataJSON()).toMatchObject({
    project_id: from,
    new_project_id: to,
    end_time: `${yesterday}T${stop}`,
    comment: "Planned the routes for the new depot",
  });
  const entry = await (await answered).json();
  expect(entry).toMatchObject({ project_id: to, end_local: `${yesterday} ${stop}:00` });
  await expect(notification(page, "Entry saved")).toBeVisible();
  await expect(dialog).toBeHidden();
  await expect(
    projectRow(page, "Granvik Logistik", "Route planning").getByRole("checkbox"),
  ).not.toBeChecked();
  // The time is the project's it moved to.
  const after = await hours(request, days, "Granvik Logistik", "Warehouse reports");
  expect(after - before).toBeCloseTo(entry.hours, 1);
  expect(await runningTimers(request)).toEqual([]);
});

test("Store to tracker posts the comment to the Demo tracker's work item", async ({
  page,
  request,
}) => {
  await startTimer(request, await projectId(request, "Demo Webshop", "Checkout"));
  await openTimeTracker(page);

  await railTimers(page).getByRole("button", { name: "Stop Demo Webshop / Checkout" }).click();
  const dialog = page.getByRole("dialog");
  const tracker = dialog.getByRole("region", { name: "Tracker" });
  // The customer covers both of the Demo tracker's projects; the project's
  // default item (story 103) is chosen once the first sync has listed it.
  await expect(tracker.getByLabel("Tracker project")).toHaveValue("Webshop");
  await expect(tracker.getByRole("combobox", { name: "Tracker-ID" })).toHaveValue(
    "User Story: 103 - Show the order summary beside the payment form",
    { timeout: 30_000 },
  );
  await expect(tracker.getByRole("switch", { name: "Store to tracker" })).toBeChecked();
  await dialog.getByPlaceholder("What work was done?").fill("Built the order summary");

  const sent = page.waitForRequest("**/api/timers/stop");
  const answered = page.waitForResponse("**/api/timers/stop");
  await dialog.getByRole("button", { name: "Save" }).click();

  expect((await sent).postDataJSON()).toMatchObject({
    work_item_id: 103,
    store_to_tracker: true,
    comment: "Built the order summary",
  });
  expect((await (await answered).json()).tracker).toEqual({
    stored: true,
    message: "Comment added successfully.",
  });
  await expect(notification(page, "Entry saved")).toBeVisible();
  await expect(notification(page, "Comment added successfully.")).toBeVisible();
  await expect(dialog).toBeHidden();
});

test("Delete discards the running timer", async ({ page, request }) => {
  const project = await projectId(request, "Solberga Energi", "Meetings");
  const before = await timeView(request, { span: "Week" });
  await startTimer(request, project);
  await openTimeTracker(page);

  const row = projectRow(page, "Solberga Energi", "Meetings");
  await row.getByRole("checkbox", { name: "Timer running: Meetings" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();

  await expect(notification(page, "Entry deleted")).toBeVisible();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(row.getByRole("checkbox", { name: "Start timer: Meetings" })).not.toBeChecked();
  await expect(railTimers(page)).toHaveCount(0);
  expect(await runningTimers(request)).toEqual([]);
  expect(await timeView(request, { span: "Week" })).toEqual(before);
});

test("Cancel leaves the timer running", async ({ page, request }) => {
  await openTimeTracker(page);
  const row = projectRow(page, "Tallbacka Bygg", "Intranet");
  await row.getByRole("checkbox", { name: "Start timer: Intranet" }).click();
  const running = row.getByRole("checkbox", { name: "Timer running: Intranet" });
  await expect(running).toBeChecked();

  await running.click();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();

  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(running).toBeChecked();
  await expect(railTimers(page).getByText("Tallbacka Bygg / Intranet")).toBeVisible();
  expect((await runningTimers(request)).map((t) => t.project_name)).toEqual(["Intranet"]);
});

test("a timer past the limit is red, and each of its warnings shows once", async ({
  page,
  request,
}) => {
  // Thirty hours ago: past the limit, and started before today.
  await startTimer(
    request,
    await projectId(request, "Tallbacka Bygg", "Website"),
    new Date(Date.now() - 30 * HOUR_MS),
  );
  await openTimeTracker(page);

  const tooLong = notification(page, /Timer Tallbacka Bygg \/ Website has run for more than \d+ h/);
  const sinceYesterday = notification(
    page,
    /Timer Tallbacka Bygg \/ Website has been running since .* did you forget to stop it\?/,
  );
  await expect(tooLong).toHaveCount(1);
  await expect(sinceYesterday).toHaveCount(1);
  // Red, with a warning icon and in words: in the rail and in the row.
  await expect(railTimers(page).getByRole("timer", { name: /running too long$/ })).toBeVisible();
  await expect(
    projectRow(page, "Tallbacka Bygg", "Website").getByRole("timer", { name: /running too long$/ }),
  ).toBeVisible();

  // This browser has shown them: a reload shows neither again.
  await page.reload();
  await expect(railTimers(page).getByRole("timer")).toBeVisible();
  await page.waitForTimeout(1_000);
  await expect(tooLong).toHaveCount(0);
  await expect(sinceYesterday).toHaveCount(0);

  // The collapsed rail's count says it, red.
  await page.getByRole("button", { name: "Collapse menu" }).click();
  await expect(page.getByRole("button", { name: "1 running timer, 1 running too long" })).toBeVisible();
});
