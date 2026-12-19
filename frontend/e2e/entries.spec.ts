/**
 * Add time entry on /next/time (spec next-ui-build-2, ticket 06; decision
 * 34): the row's ⋮ menu opens the entry form in the drawer, starting an hour
 * ago and ending now on the user's clock. It adds an entry with times of its
 * own, a comment and a work item, and the card's hours follow; on the Demo
 * customer, "Store to tracker" posts the comment to the Demo tracker's work
 * item. An end before the start is refused before saving, and the form fits
 * a phone.
 *
 * The specs share one seeded database: the entries added here are on
 * Solberga Energi's Admin and Demo Webshop's Checkout, whose hours the other
 * specs compare only before and after their own changes.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { noUpdateBadge, timeView } from "./global-setup";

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
function notification(page: Page, text: string) {
  return page.getByRole("listitem", { name: text });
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

/** Today on the user's clock (the zone /api/me gives), YYYY-MM-DD. */
async function today(request: APIRequestContext): Promise<string> {
  const { timezone } = (await (await request.get("/api/me")).json()) as { timezone: string };
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
      .formatToParts(new Date())
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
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
