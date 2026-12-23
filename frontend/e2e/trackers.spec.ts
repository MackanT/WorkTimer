/**
 * The Trackers drawer on /next/time (spec next-ui-build-3, ticket 06): the
 * customer form's Tracker section opens it with "Manage trackers", in the
 * customer form's place, with a back arrow to it. A tracker added from there
 * comes back picked for a customer with no tracker (decision 49, Q20), which
 * is not saved until Add; a tracker's form tests its connection and saves its
 * expiry date (the Demo tracker: its name and expiry only); Delete asks
 * first, in the footer. At phone width the drawer covers the screen, and the
 * tracker form fills it with nothing cut off or wider than the screen
 * (ticket 15).
 *
 * The token warning (ticket 07): the seed's Company Jira, whose token expires
 * in 5 days, warns on load, at the bottom right (across the screen on a
 * phone); Update tracker opens its form, and once it or Dismiss hid it, a
 * reload that day shows nothing. The shell holds it (spec next-ui-build-4
 * D10), so /next/reports warns too and opens the form there. Every other test
 * starts from global-setup's browser state, where it is hidden today; these
 * start without it.
 *
 * The specs share one seeded database: the trackers added here are this spec's
 * own (made-up names and sites, none of them on a customer, so no connection is
 * ever made to them), deleted again through the API at the end, and the Demo
 * tracker's expiry is cleared again, as seeded.
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { noUpdateBadge } from "./global-setup";

type Tracker = components["schemas"]["Tracker"];
type CustomerSummary = components["schemas"]["CustomerSummary"];

const RESTARTS = " · your tracker connection restarts";

test.beforeEach(async ({ page }) => {
  await noUpdateBadge(page);
});

async function openTimeTracker(page: Page) {
  await page.goto("/next/time");
  await expect(page.getByRole("region", { name: "Granvik Logistik" })).toBeVisible();
}

/**
 * A notification shown while a drawer stays open: the toast is drawn above it, but
 * the modal drawer hides the rest of the page from the accessibility tree, as
 * customers.spec.ts finds it.
 */
function notificationBehind(page: Page, text: string) {
  return page.getByRole("listitem", { name: text, includeHidden: true });
}

/** The user's trackers (GET /api/trackers). */
async function trackers(request: APIRequestContext): Promise<Tracker[]> {
  const response = await request.get("/api/trackers");
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { trackers: Tracker[] }).trackers;
}

/** A tracker of this spec's own deleted again, if it is still there. */
async function deleteTracker(request: APIRequestContext, name: string) {
  if (!(await trackers(request)).some((tracker) => tracker.name === name)) return;
  const response = await request.post(`/api/trackers/${encodeURIComponent(name)}/delete`, {
    data: {},
  });
  expect(response.ok()).toBe(true);
}

/** Every customer of the user's, enabled or not (GET /api/customers). */
async function customers(request: APIRequestContext): Promise<CustomerSummary[]> {
  const response = await request.get("/api/customers");
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { customers: CustomerSummary[] }).customers;
}

/** Today in the user's zone, YYYY-MM-DD. */
async function today(request: APIRequestContext): Promise<string> {
  const { timezone } = (await (await request.get("/api/me")).json()) as { timezone: string };
  return new Intl.DateTimeFormat("sv-SE", { timeZone: timezone }).format(new Date());
}

/** Days from a `YYYY-MM-DD` day, as one. */
function addDays(day: string, days: number): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-11-05" → "5 Nov 2026", as the list shows days. */
function dayText(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  return `${date} ${MONTHS[month - 1]} ${year}`;
}

/** Add customer's drawer, open, with its Tracker section unfolded. */
async function openAddCustomer(page: Page) {
  await page.getByRole("button", { name: "Add customer", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "Add customer" });
  await drawer.getByRole("button", { name: /^Tracker/ }).click();
  return drawer;
}

async function openUpdate(page: Page, customer: string) {
  const card = page.getByRole("region", { name: customer, exact: true });
  await card.getByRole("button", { name: `${customer} menu` }).click();
  await page.getByRole("menuitem", { name: "Update customer" }).click();
  const drawer = page.getByRole("dialog", { name: "Update customer" });
  await expect(drawer.getByRole("textbox", { name: "Name" })).toHaveValue(customer);
  return drawer;
}

/** The Trackers drawer, opened from the customer form's Tracker section. */
async function manageTrackers(page: Page, form: Locator) {
  await form.getByRole("button", { name: "Manage trackers" }).click();
  const list = page.getByRole("dialog", { name: "Trackers" });
  await expect(list.getByRole("button", { name: "Demo tracker", exact: true })).toBeVisible();
  return list;
}

test("a tracker added from Add customer with no tracker comes back picked, the customer not added yet", async ({
  page,
  request,
}) => {
  const name = "Kestrel Jira";
  const customer = "Brightwater Analytics";
  await openTimeTracker(page);
  try {
    const form = await openAddCustomer(page);
    await form.getByRole("textbox", { name: "Name" }).fill(customer);
    await expect(form.getByRole("combobox", { name: "Tracker", exact: true })).toHaveValue("");
    const list = await manageTrackers(page, form);
    await expect(list.getByRole("button", { name: "Back to Add customer" })).toBeVisible();
    await list.getByRole("button", { name: "Add tracker", exact: true }).click();

    const add = page.getByRole("dialog", { name: "Add tracker" });
    await add.getByRole("textbox", { name: "Name" }).fill(name);
    await add.getByRole("button", { name: "Jira", exact: true }).click();
    await add.getByRole("textbox", { name: "Site" }).fill("kestrel.invalid");
    await add.getByRole("textbox", { name: "Account email" }).fill("you@example.invalid");
    await add.getByLabel("API token").fill("made-up-token");
    await add.getByRole("button", { name: "Add", exact: true }).click();

    await expect(
      notificationBehind(page, `${name} added and picked for this customer${RESTARTS}`),
    ).toBeVisible();
    // Back on the list it was added from, which shows it, then back to the customer.
    await expect(list.getByRole("button", { name, exact: true })).toContainText(
      "Jira · kestrel.invalid · no customers",
    );
    await list.getByRole("button", { name: "Back to Add customer" }).click();
    await expect(form.getByRole("textbox", { name: "Name" })).toHaveValue(customer);
    await expect(form.getByRole("combobox", { name: "Tracker", exact: true })).toHaveValue(name);
    expect((await trackers(request)).find((tracker) => tracker.name === name)).toMatchObject({
      type: "jira",
      address: "kestrel.invalid",
      email: "you@example.invalid",
      has_token: true,
      customers: [],
    });

    // The customer was never added: closing the form asks, and discarding leaves it so.
    await form.getByRole("button", { name: "Close" }).click();
    await form.getByRole("button", { name: "Discard" }).click();
    await expect(form).toBeHidden();
    expect((await customers(request)).map((c) => c.name)).not.toContain(customer);
  } finally {
    await deleteTracker(request, name);
  }
});

test("the Demo tracker's form tests its connection and saves its expiry date", async ({
  page,
  request,
}) => {
  const day = addDays(await today(request), 20);
  await openTimeTracker(page);
  try {
    const form = await openUpdate(page, "Demo Webshop");
    const list = await manageTrackers(page, form);
    await list.getByRole("button", { name: "Demo tracker", exact: true }).click();

    const update = page.getByRole("dialog", { name: "Update tracker" });
    await expect(update.getByRole("textbox", { name: "Name" })).toHaveValue("Demo tracker");
    await expect(update.getByRole("group", { name: "Type" })).toContainText("Demo");
    // The Demo tracker has only its name and expiry date to change (C7).
    await expect(update.getByLabel("Organisation")).toHaveCount(0);
    await expect(update.getByLabel("Site")).toHaveCount(0);
    await expect(update.getByRole("group", { name: "Used by" })).toContainText("Demo Webshop");

    await update.getByRole("button", { name: "Test connection" }).click();
    await expect(update.getByRole("status")).toHaveText(
      "Connected — projects: Webshop, Data Platform",
    );
    await update.getByLabel("Token expires", { exact: true }).fill(day);
    await update.getByRole("button", { name: "Save", exact: true }).click();

    await expect(notificationBehind(page, `Demo tracker updated${RESTARTS}`)).toBeVisible();
    await expect(list.getByRole("button", { name: "Demo tracker", exact: true })).toContainText(
      `Token expires in 20 days (${dayText(day)})`,
    );
    expect((await trackers(request)).find((t) => t.name === "Demo tracker")).toMatchObject({
      type: "demo",
      token_expires: day,
    });

    await list.getByRole("button", { name: "Back to Update customer" }).click();
    await expect(form.getByRole("combobox", { name: "Tracker", exact: true })).toHaveValue(
      "Demo tracker",
    );
    await form.getByRole("button", { name: "Cancel" }).click();
    await expect(form).toBeHidden();
  } finally {
    const response = await request.put(`/api/trackers/${encodeURIComponent("Demo tracker")}`, {
      data: { name: "Demo tracker", token_expires: null },
    });
    expect(response.ok()).toBe(true);
  }
});

test("Delete asks in the footer, then the tracker is gone", async ({ page, request }) => {
  const name = "Osprey DevOps";
  const added = await request.post("/api/trackers", {
    data: { name, type: "devops", address: "osprey-made-up", token: "made-up-token" },
  });
  expect(added.status()).toBe(201);
  await openTimeTracker(page);
  try {
    const form = await openAddCustomer(page);
    const list = await manageTrackers(page, form);
    const row = list.getByRole("button", { name, exact: true });
    await expect(row).toContainText("Azure DevOps · osprey-made-up · no customers");
    await expect(row).toContainText("No expiry date");
    await row.click();

    const update = page.getByRole("dialog", { name: "Update tracker" });
    await expect(update.getByRole("group", { name: "Used by" })).toContainText(
      "No customer uses it yet.",
    );
    await update.getByRole("button", { name: "Delete", exact: true }).click();
    const question = update.getByRole("alertdialog", { name: `Delete ${name}?` });
    await expect(question).toContainText("No customer uses it.");
    await expect(question.getByRole("button", { name: "Keep it" })).toBeVisible();
    await question.getByRole("button", { name: "Delete", exact: true }).click();

    await expect(notificationBehind(page, `${name} deleted${RESTARTS}`)).toBeVisible();
    await expect(update).toBeHidden();
    await expect(list.getByRole("button", { name: "Demo tracker", exact: true })).toBeVisible();
    await expect(row).toHaveCount(0);
    expect((await trackers(request)).map((tracker) => tracker.name)).not.toContain(name);

    // Nothing changed in the customer form behind: ✕ closes everything at once.
    await list.getByRole("button", { name: "Close" }).click();
    await expect(list).toBeHidden();
    await expect(form).toBeHidden();
  } finally {
    await deleteTracker(request, name);
  }
});

test("at phone width the Trackers drawer covers the screen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openTimeTracker(page);

  const form = await openAddCustomer(page);
  const list = await manageTrackers(page, form);
  await expect.poll(async () => await list.boundingBox()).toMatchObject({ x: 0, width: 390 });
  await expect(list.getByRole("button", { name: "Add tracker", exact: true })).toBeInViewport();
  await list.getByRole("button", { name: "Back to Add customer" }).click();
  await form.getByRole("button", { name: "Cancel" }).click();
  await expect(form).toBeHidden();
});

/**
 * At 390 px by 844: the drawer fills the screen, and nothing in it is cut off
 * or wider than the screen (no element past its left or right edge, nothing
 * that scrolls sideways or clips its content).
 */
async function fillsThePhone(drawer: Locator) {
  // Once it has slid in from the right.
  await expect
    .poll(async () => await drawer.boundingBox())
    .toMatchObject({ x: 0, y: 0, width: 390, height: 844 });
  const problems = await drawer.evaluate((root) => {
    const screenWidth = root.ownerDocument.documentElement.clientWidth;
    const found: string[] = [];
    for (const element of [root, ...root.querySelectorAll("*")]) {
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      const name = `<${element.tagName.toLowerCase()}> "${(element.textContent ?? "").trim().slice(0, 40)}"`;
      if (box.left < -0.5 || box.right > screenWidth + 0.5) found.push(`${name} past the screen`);
      const clips = getComputedStyle(element).overflowX !== "visible";
      if (clips && element.scrollWidth > element.clientWidth + 1) found.push(`${name} cut off`);
    }
    return found;
  });
  expect(problems).toEqual([]);
}

test("at phone width the tracker form fills the screen, nothing cut off", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openTimeTracker(page);
  const form = await openAddCustomer(page);
  const list = await manageTrackers(page, form);

  // Add tracker, as Jira: the type with the most fields.
  await list.getByRole("button", { name: "Add tracker", exact: true }).click();
  const add = page.getByRole("dialog", { name: "Add tracker" });
  await add.getByRole("button", { name: "Jira", exact: true }).click();
  await expect(add.getByLabel("API token")).toBeVisible();
  await fillsThePhone(add);
  await add.getByRole("button", { name: "Cancel" }).click(); // back to the list at once
  await expect(add).toBeHidden();

  // Update tracker: the seed's Company Jira, with who uses it.
  await list.getByRole("button", { name: "Company Jira", exact: true }).click();
  const update = page.getByRole("dialog", { name: "Update tracker" });
  await expect(update.getByRole("textbox", { name: "Name" })).toHaveValue("Company Jira");
  await expect(update.getByRole("group", { name: "Used by" })).toBeVisible();
  await fillsThePhone(update);
  await update.getByRole("button", { name: "Cancel" }).click();
  await list.getByRole("button", { name: "Back to Add customer" }).click();
  await form.getByRole("button", { name: "Cancel" }).click();
  await expect(form).toBeHidden();
});

test.describe("the token warning", () => {
  // Without global-setup's mark: this browser has not hidden it today.
  test.use({ storageState: { cookies: [], origins: [] } });

  const WARNING = "Company Jira: the token expires in 5 days";

  /** The seed's Company Jira (C12) expires in 5 days, on the user's calendar. */
  async function companyJiraExpires(request: APIRequestContext): Promise<string> {
    const day = addDays(await today(request), 5);
    const jira = (await trackers(request)).find((tracker) => tracker.name === "Company Jira");
    expect(jira).toMatchObject({ type: "jira", token_expires: day });
    return day;
  }

  /**
   * A reload, once the page knows the user: no warning, and the trackers not
   * asked for. `loaded` is what the page shows once it is there (the Time
   * Tracker's card by default).
   */
  async function reloadShowsNothing(
    page: Page,
    loaded: Locator = page.getByRole("region", { name: "Granvik Logistik" }),
  ) {
    const asked: string[] = [];
    page.on("request", (sent) => asked.push(new URL(sent.url()).pathname));
    const me = page.waitForResponse((answer) => new URL(answer.url()).pathname === "/api/me");
    await page.reload();
    await me;
    await expect(loaded).toBeVisible();
    await expect(page.getByRole("alert", { name: /: the token / })).toHaveCount(0);
    expect(asked).not.toContain("/api/trackers");
  }

  test("the seed's Jira tracker warns, and Update tracker opens its form", async ({
    page,
    request,
  }) => {
    const day = await companyJiraExpires(request);
    await openTimeTracker(page);

    const warning = page.getByRole("alert", { name: WARNING });
    await expect(warning).toContainText(
      `It expires on ${dayText(day)}. ` +
        "Renew it in Jira, then paste the new token into the tracker.",
    );
    // Red within 7 days; at the bottom right.
    await expect(warning).toHaveAttribute("data-level", "critical");
    const viewport = page.viewportSize() ?? { width: 0, height: 0 };
    await expect
      .poll(async () => await warning.boundingBox())
      .toMatchObject({ x: viewport.width - 16 - 420, width: 420 });

    await warning.getByRole("button", { name: "Update tracker" }).click();
    const form = page.getByRole("dialog", { name: "Update tracker" });
    await expect(form.getByRole("textbox", { name: "Name" })).toHaveValue("Company Jira");
    await expect(form.getByRole("textbox", { name: "Site" })).toHaveValue(
      "worktimer-made-up.atlassian.invalid",
    );
    await expect(warning).toBeHidden();
    await form.getByRole("button", { name: "Cancel" }).click();
    await expect(form).toBeHidden();

    await reloadShowsNothing(page);
  });

  test("on Reports the seed's Jira tracker warns too, and Update tracker opens its form there", async ({
    page,
    request,
  }) => {
    const day = await companyJiraExpires(request);
    await page.goto("/next/reports");
    await expect(page.getByRole("heading", { level: 1, name: "Reports" })).toBeVisible();
    const report = page.getByRole("group", { name: "Total hours", exact: true });
    await expect(report).toBeVisible();

    const warning = page.getByRole("alert", { name: WARNING });
    await expect(warning).toContainText(
      `It expires on ${dayText(day)}. ` +
        "Renew it in Jira, then paste the new token into the tracker.",
    );
    await expect(warning).toHaveAttribute("data-level", "critical");

    await warning.getByRole("button", { name: "Update tracker" }).click();
    const form = page.getByRole("dialog", { name: "Update tracker" });
    await expect(form.getByRole("textbox", { name: "Name" })).toHaveValue("Company Jira");
    await expect(form.getByRole("textbox", { name: "Site" })).toHaveValue(
      "worktimer-made-up.atlassian.invalid",
    );
    await expect(warning).toBeHidden();
    // The form opened on Reports, which stays the page behind it.
    expect(new URL(page.url()).pathname).toBe("/next/reports");
    await form.getByRole("button", { name: "Cancel" }).click();
    await expect(form).toBeHidden();
    await expect(page.getByRole("heading", { level: 1, name: "Reports" })).toBeVisible();

    await reloadShowsNothing(page, report);
  });

  test("after Dismiss a reload shows nothing; on a phone it spans the screen", async ({
    page,
    request,
  }) => {
    await companyJiraExpires(request);
    await page.setViewportSize({ width: 390, height: 844 });
    await openTimeTracker(page);

    const warning = page.getByRole("alert", { name: WARNING });
    await expect.poll(async () => await warning.boundingBox()).toMatchObject({ x: 12, width: 366 });
    const dismiss = warning.getByRole("button", { name: "Dismiss" });
    await expect(dismiss).toBeInViewport();
    await dismiss.click();
    await expect(warning).toBeHidden();

    await reloadShowsNothing(page);
  });
});
