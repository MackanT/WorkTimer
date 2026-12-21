/**
 * The customer form on /next/time (spec next-ui-build-2, ticket 04; decisions
 * 31 and 32): the dashed "Add customer" card after the last card and "Update
 * customer" in a card's ⋮ menu open it in the drawer from the right. It adds
 * a customer with its colour and first rate (From: today in the user's zone),
 * refuses an enabled customer's name as you type, offers a disabled one's back
 * ("Enable <name>"), and updates a customer's colour, its tracker project and
 * its more tracker projects (chips), saying the tracker connection restarts.
 * Expected work goes up to 999.99 %, as the column holds (ticket 11). At
 * phone width the drawer fills the screen, its Disabled customers list too,
 * with nothing cut off or wider than the screen, and opens with the focus on
 * the drawer's own ✕, in no field, so a phone's keyboard stays down (spec
 * next-ui-build-3, ticket 15; decision 49, Q19).
 *
 * Its rates (ticket 05): Change rate says what saving re-prices as you type,
 * Save asks first and re-prices the logged time, and the Time Tracker's
 * totals follow; ✕ removes a rate change after asking.
 *
 * Enable again (spec next-ui-build-3, ticket 04; decision 43): Add customer
 * lists the disabled customers under the form, each with Enable, which brings
 * one back with a notification.
 *
 * The specs share one seeded database: the customers added here are this
 * spec's own (made-up names), and each is disabled again through the API at
 * the end, as is Norrby Media after it is enabled, so the other specs find the
 * Time Tracker as seeded (its five cards, one without a colour). The customer
 * enabled from Add customer's list is this spec's own too, disabled first.
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { noUpdateBadge, startTimer, timeView } from "./global-setup";

type CustomerDetails = components["schemas"]["CustomerDetails"];
type CustomerSummary = components["schemas"]["CustomerSummary"];

const RESTARTS = " · your tracker connection restarts";

test.beforeEach(async ({ page }) => {
  await noUpdateBadge(page);
});

async function openTimeTracker(page: Page) {
  await page.goto("/next/time");
  await expect(page.getByRole("region", { name: "Granvik Logistik" })).toBeVisible();
}

function card(page: Page, customer: string) {
  return page.getByRole("region", { name: customer, exact: true });
}

/** A notification (the shell's toasts are list items named by their text). */
function notification(page: Page, text: string) {
  return page.getByRole("listitem", { name: text });
}

/**
 * A notification shown while a drawer stays open: the toast is drawn above it, but
 * the modal drawer hides the rest of the page from the accessibility tree (the
 * Toaster's live region still announces it), as entries.spec.ts finds it.
 */
function notificationBehind(page: Page, text: string) {
  return page.getByRole("listitem", { name: text, includeHidden: true });
}

/** Every customer of the user's, enabled or not (GET /api/customers). */
async function customers(request: APIRequestContext): Promise<CustomerSummary[]> {
  const response = await request.get("/api/customers");
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { customers: CustomerSummary[] }).customers;
}

async function customerId(request: APIRequestContext, name: string): Promise<number> {
  const found = (await customers(request)).find((c) => c.name === name);
  if (!found) throw new Error(`No customer ${name}`);
  return found.id;
}

async function details(request: APIRequestContext, name: string): Promise<CustomerDetails> {
  const response = await request.get(`/api/customers/${await customerId(request, name)}`);
  expect(response.ok()).toBe(true);
  return (await response.json()) as CustomerDetails;
}

/** Today in the user's zone, YYYY-MM-DD. */
async function today(request: APIRequestContext): Promise<string> {
  const { timezone } = (await (await request.get("/api/me")).json()) as { timezone: string };
  return new Intl.DateTimeFormat("sv-SE", { timeZone: timezone }).format(new Date());
}

/** A customer of this spec's own, added through the API. */
async function addCustomer(request: APIRequestContext, data: Record<string, unknown>) {
  const response = await request.post("/api/customers", {
    data: { wage: 1000, valid_from: await today(request), ...data },
  });
  expect(response.status()).toBe(201);
}

/** The customer off the Time Tracker again, if it is on it: as seeded for the other specs. */
async function disableAgain(request: APIRequestContext, name: string) {
  const found = (await customers(request)).find((c) => c.name === name);
  if (!found?.enabled) return;
  const response = await request.post(`/api/customers/${found.id}/disable`, { data: {} });
  expect(response.ok()).toBe(true);
}

/** Days from a `YYYY-MM-DD` day, as one. */
function addDays(day: string, days: number): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-11-05" → "5 Nov 2026", as the form shows days. */
function dayText(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  return `${date} ${MONTHS[month - 1]} ${year}`;
}

/**
 * A customer of this spec's own at 1 000 SEK/h from 20 days ago, with a
 * project and one entry of two hours, logged through a timer started ten days
 * ago and stopped two hours later. Its id and the entry's day.
 */
async function customerWithEntry(
  request: APIRequestContext,
  name: string,
): Promise<{ id: number; project: number; day: string }> {
  await addCustomer(request, { name, valid_from: addDays(await today(request), -20) });
  const id = await customerId(request, name);
  const added = await request.post("/api/projects", {
    data: { customer_id: id, name: "Analysis", work_item_id: null },
  });
  expect(added.status()).toBe(201);
  const project = ((await added.json()) as { id: number }).id;
  const started = new Date(Date.now() - 10 * 24 * 3_600_000);
  const timer = await startTimer(request, project, started);
  const stopped = await request.post("/api/timers/stop", {
    data: {
      project_id: project,
      device_time: new Date(started.getTime() + 2 * 3_600_000).toISOString(),
    },
  });
  expect(stopped.ok()).toBe(true);
  return { id, project, day: timer.start_local.slice(0, 10) };
}

/** The project's bonus on `day`, as the Time Tracker shows it (GET /api/time). */
async function bonusOn(request: APIRequestContext, customer: string, day: string) {
  const view = await timeView(request, { start: day, end: day });
  return view.customers.find((c) => c.name === customer)?.projects[0]?.bonus;
}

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

async function openUpdate(page: Page, customer: string) {
  await card(page, customer).getByRole("button", { name: `${customer} menu` }).click();
  await page.getByRole("menuitem", { name: "Update customer" }).click();
  const drawer = page.getByRole("dialog", { name: "Update customer" });
  await expect(drawer.getByRole("textbox", { name: "Name" })).toHaveValue(customer);
  return drawer;
}

test("the dashed Add customer card adds a customer with its colour and first rate", async ({
  page,
  request,
}) => {
  const name = "Brightwater Logistics";
  await openTimeTracker(page);
  try {
    await page.getByRole("button", { name: "Add customer", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Add customer" });
    await expect(drawer).toContainText("A new customer is in SEK, as today.");
    await expect(drawer.getByLabel("From")).toHaveValue(await today(request));
    const add = drawer.getByRole("button", { name: "Add", exact: true });
    await expect(add).toBeDisabled();

    await drawer.getByRole("textbox", { name: "Name" }).fill(name);
    await drawer.getByRole("button", { name: "Violet" }).click();
    await expect(drawer).toContainText("Colour · Violet");
    await drawer.getByRole("spinbutton", { name: "Expected work" }).fill("30");
    await drawer.getByRole("spinbutton", { name: "Rate (SEK/h)" }).fill("1150");
    await add.click();

    await expect(notification(page, `${name} added`)).toBeVisible();
    await expect(drawer).toBeHidden();
    await expect(card(page, name).locator("[data-dot]")).toHaveCSS(
      "background-color",
      "rgb(167, 139, 250)",
    );
    expect(await details(request, name)).toMatchObject({
      enabled: true,
      color: "#a78bfa",
      expected_work_pct: 30,
      currency: "SEK",
      tracker: null,
      rates: [{ valid_from: await today(request), valid_to: null, wage: 1150 }],
    });
  } finally {
    await disableAgain(request, name);
  }
});

test("an enabled customer's name is refused as you type", async ({ page, request }) => {
  await openTimeTracker(page);

  await page.getByRole("button", { name: "Add customer", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "Add customer" });
  await drawer.getByRole("spinbutton", { name: "Rate (SEK/h)" }).fill("900");
  await drawer.getByRole("textbox", { name: "Name" }).fill("Granvik Logistik");

  await expect(drawer).toContainText(
    "Granvik Logistik already exists. To change its rate, use Update customer in its menu.",
  );
  await expect(drawer.getByRole("button", { name: "Add", exact: true })).toBeDisabled();
  await drawer.getByRole("button", { name: "Cancel" }).click();
  await expect(drawer).toBeHidden();
  expect((await customers(request)).filter((c) => c.name === "Granvik Logistik")).toHaveLength(1);
});

test("a disabled customer's name offers Enable instead, which brings it back", async ({
  page,
  request,
}) => {
  const name = "Norrby Media";
  expect((await customers(request)).find((c) => c.name === name)).toMatchObject({
    enabled: false,
  });
  await openTimeTracker(page);
  try {
    await page.getByRole("button", { name: "Add customer", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Add customer" });
    await drawer.getByRole("textbox", { name: "Name" }).fill(name);

    await expect(drawer).toContainText(`${name} is disabled. Enable it again?`);
    await expect(drawer).toContainText(
      "It comes back with its projects, settings and hourly rates as they were. No rate changes.",
    );
    await expect(drawer.getByRole("button", { name: "Add", exact: true })).toHaveCount(0);
    await drawer.getByRole("button", { name: `Enable ${name}` }).click();

    await expect(notification(page, `${name} enabled again${RESTARTS}`)).toBeVisible();
    await expect(drawer).toBeHidden();
    await expect(card(page, name)).toBeVisible();
    expect((await details(request, name)).rates).toHaveLength(1); // no rate change
  } finally {
    await disableAgain(request, name);
  }
});

test("Add customer lists the disabled customers, and Enable brings one back", async ({
  page,
  request,
}) => {
  const name = "Lindholm Tryck";
  await addCustomer(request, { name });
  await disableAgain(request, name); // this spec's own, disabled first
  await openTimeTracker(page);
  await expect(card(page, name)).toHaveCount(0);
  try {
    await page.getByRole("button", { name: "Add customer", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Add customer" });
    const list = drawer.getByRole("group", { name: "Disabled customers" });
    await expect(list).toContainText(
      "Enable one to bring it back with its projects, settings and rates.",
    );
    // The seed's disabled customers are listed too.
    await expect(list.getByRole("listitem").filter({ hasText: "Kvarnby Tryck" })).toHaveCount(1);
    await list.getByRole("button", { name: `Enable ${name}`, exact: true }).click();

    await expect(notification(page, `${name} enabled again${RESTARTS}`)).toBeVisible();
    await expect(drawer).toBeHidden();
    await expect(card(page, name)).toBeVisible();
    expect((await customers(request)).find((c) => c.name === name)).toMatchObject({
      enabled: true,
    });
    expect((await details(request, name)).rates).toHaveLength(1); // no rate change
  } finally {
    await disableAgain(request, name);
  }
});

test("Update customer changes the colour", async ({ page, request }) => {
  const name = "Kestrel Analytics";
  await addCustomer(request, { name, color: "#38bdf8" });
  try {
    await openTimeTracker(page);

    const drawer = await openUpdate(page, name);
    await expect(drawer.getByRole("button", { name: "Sky" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(drawer).toContainText("SEK/h");
    const save = drawer.getByRole("button", { name: "Save" });
    await expect(save).toBeDisabled();
    await drawer.getByRole("button", { name: "Teal" }).click();
    await save.click();

    await expect(notification(page, `${name} updated`)).toBeVisible();
    await expect(drawer).toBeHidden();
    await expect(card(page, name).locator("[data-dot]")).toHaveCSS(
      "background-color",
      "rgb(45, 212, 191)",
    );
    expect(await details(request, name)).toMatchObject({ color: "#2dd4bf", currency: "SEK" });
  } finally {
    await disableAgain(request, name);
  }
});

test("Update customer saves an expected work above 100", async ({ page, request }) => {
  const name = "Lindqvist Bygg";
  await addCustomer(request, { name, color: "#fb7185", expected_work_pct: 120 });
  try {
    await openTimeTracker(page);

    const drawer = await openUpdate(page, name);
    const expected = drawer.getByRole("spinbutton", { name: "Expected work" });
    await expect(expected).toHaveValue("120");
    await expect(drawer).not.toContainText("Expected work is a percentage");
    await drawer.getByRole("textbox", { name: "Name" }).fill(`${name} AB`);
    await expected.fill("150.5");
    await drawer.getByRole("button", { name: "Save" }).click();

    await expect(notification(page, `${name} AB updated`)).toBeVisible();
    await expect(drawer).toBeHidden();
    expect(await details(request, `${name} AB`)).toMatchObject({
      expected_work_pct: 150.5,
      color: "#fb7185",
    });
  } finally {
    await disableAgain(request, `${name} AB`);
    await disableAgain(request, name);
  }
});

test("Update customer changes the tracker project and the more tracker projects", async ({
  page,
  request,
}) => {
  const name = "Halden Retail";
  await addCustomer(request, { name, tracker: "Demo tracker", tracker_project: "Webshop" });
  try {
    await openTimeTracker(page);

    const drawer = await openUpdate(page, name);
    await expect(drawer.getByRole("button", { name: /^Tracker/ })).toContainText(
      "Demo · Demo tracker · Webshop",
    );
    const project = drawer.getByRole("combobox", { name: "Tracker project", exact: true });
    await expect(project).toHaveValue("Webshop");
    await project.click();
    await page.getByRole("option", { name: "Data Platform" }).click();
    await expect(project).toHaveValue("Data Platform");

    // The chips: one added with Add, one with Enter and removed again.
    const more = drawer.getByRole("group", { name: "More tracker projects" });
    const adding = more.getByLabel("Add a tracker project");
    await adding.fill("Webshop");
    await more.getByRole("button", { name: "Add", exact: true }).click();
    await adding.fill("Ops board");
    await adding.press("Enter");
    await expect(more.getByRole("listitem")).toHaveText(["Webshop", "Ops board"]);
    await more.getByRole("button", { name: "Remove Ops board" }).click();
    await expect(more.getByRole("listitem")).toHaveText(["Webshop"]);
    await drawer.getByRole("button", { name: "Save" }).click();

    await expect(notification(page, `${name} updated${RESTARTS}`)).toBeVisible();
    await expect(drawer).toBeHidden();
    expect(await details(request, name)).toMatchObject({
      tracker: "Demo tracker",
      tracker_project: "Data Platform",
      extra_tracker_projects: ["Webshop"],
    });

    const again = await openUpdate(page, name);
    await expect(again.getByRole("button", { name: /^Tracker/ })).toContainText(
      "Demo · Demo tracker · Data Platform · +1",
    );
  } finally {
    await disableAgain(request, name);
  }
});

test("Change rate says what saving re-prices, asks, and the totals follow", async ({
  page,
  request,
}) => {
  const name = "Fjordvik Konsult";
  const { id, day } = await customerWithEntry(request, name);
  try {
    // Two hours at 1 000 SEK/h, the seed's 10 % bonus on it.
    expect(await bonusOn(request, name, day)).toBe(200);
    await openTimeTracker(page);

    const drawer = await openUpdate(page, name);
    await expect(drawer).toContainText("1 000 SEK/h");
    await expect(drawer).toContainText(`since ${dayText(addDays(await today(request), -20))}`);
    await expect(drawer.getByRole("table", { name: "Rate history" })).toBeVisible();
    await drawer.getByRole("button", { name: "Change rate" }).click();
    await expect(drawer.getByRole("status")).toHaveText(
      "That is already the rate from then: nothing changes.",
    );
    await drawer.getByRole("spinbutton", { name: "New rate" }).fill("1300");
    await drawer.getByLabel("From").fill(day);

    await expect(drawer.getByRole("status")).toHaveText(
      `Saving re-prices 1 entry (${dayText(day)}): +600 SEK.`,
    );
    const after = drawer.getByRole("table", { name: "Rate history after saving" });
    await expect(after.getByRole("row")).toHaveCount(3); // the header, then two periods
    await expect(after.getByRole("row").last()).toContainText(`${dayText(day)}NEWongoing1 300 SEK/h`);

    await drawer.getByRole("button", { name: "Save" }).click();
    const question = drawer.getByRole("alertdialog", { name: `Change the hourly rate of ${name}?` });
    await expect(question).toContainText("Re-priced1 entry");
    await expect(question).toContainText("Change+600 SEK");
    await expect(question).toContainText(
      "Reports and the Time Tracker show the new amounts, also for time already invoiced.",
    );
    await question.getByRole("button", { name: "Change rate" }).click();

    await expect(notification(page, `${name} updated · 1 entry re-priced`)).toBeVisible();
    await expect(drawer).toBeHidden();
    expect((await details(request, name)).rates).toEqual([
      { valid_from: addDays(await today(request), -20), valid_to: addDays(day, -1), wage: 1000 },
      { valid_from: day, valid_to: null, wage: 1300 },
    ]);
    // The Time Tracker's totals follow: 10 % of two hours at 1 300.
    expect(await bonusOn(request, name, day)).toBe(260);
    expect(id).toBeGreaterThan(0);
  } finally {
    await disableAgain(request, name);
  }
});

test("✕ removes a rate change after asking, and the form stays open", async ({
  page,
  request,
}) => {
  const name = "Ekholm Studio";
  const { id, day } = await customerWithEntry(request, name);
  const raised = await request.put(`/api/customers/${id}`, {
    data: {
      name,
      color: null,
      expected_work_pct: null,
      tracker: null,
      tracker_project: null,
      extra_tracker_projects: [],
      rate: { wage: 1300, valid_from: day },
    },
  });
  expect(raised.ok()).toBe(true);
  try {
    expect(await bonusOn(request, name, day)).toBe(260);
    await openTimeTracker(page);

    const drawer = await openUpdate(page, name);
    await expect(drawer).toContainText(`1 300 SEK/h since ${dayText(day)}`);
    await drawer.getByRole("button", { name: `Remove the rate change on ${dayText(day)}` }).click();

    const question = drawer.getByRole("alertdialog", {
      name: `Remove the rate change on ${dayText(day)}?`,
    });
    await expect(question).toContainText(`From ${dayText(day)}1 000 SEK/h, the earlier rate`);
    await expect(question).toContainText(`Re-priced1 entry, ${dayText(day)}`);
    await expect(question).toContainText("Change−600 SEK");
    await question.getByRole("button", { name: "Remove" }).click();

    await expect(
      notificationBehind(page, `Rate change on ${dayText(day)} removed · 1 entry re-priced`),
    ).toBeVisible();
    await expect(drawer).toBeVisible(); // saved at once; the form stays open
    await expect(drawer.getByRole("table", { name: "Rate history" }).getByRole("row")).toHaveCount(2);
    await expect(drawer).toContainText("1 000 SEK/h since");
    expect((await details(request, name)).rates).toEqual([
      { valid_from: addDays(await today(request), -20), valid_to: null, wage: 1000 },
    ]);
    expect(await bonusOn(request, name, day)).toBe(200);
    await drawer.getByRole("button", { name: "Cancel" }).click();
    await expect(drawer).toBeHidden();
  } finally {
    await disableAgain(request, name);
  }
});

test("at phone width Add customer fills the screen with its Disabled customers, keyboard down", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openTimeTracker(page);

  await page.getByRole("button", { name: "Add customer", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "Add customer" });
  await expect(drawer).toBeVisible();

  // The drawer's own ✕ has the focus, no field: a phone's keyboard stays down.
  await expect(drawer.getByRole("button", { name: "Close" })).toBeFocused();
  await expect(page.locator("input:focus, textarea:focus, select:focus")).toHaveCount(0);

  // The seed's disabled customers, listed in full; the drawer fills the screen.
  const list = drawer.getByRole("group", { name: "Disabled customers" });
  const kvarnby = list.getByRole("listitem").filter({ hasText: "Kvarnby Tryck" });
  await kvarnby.scrollIntoViewIfNeeded();
  await expect(kvarnby.getByRole("button", { name: "Enable Kvarnby Tryck" })).toBeInViewport();
  await fillsThePhone(drawer);
  await expect(drawer.getByRole("button", { name: "Cancel" })).toBeInViewport();
  await drawer.getByRole("button", { name: "Cancel" }).click();
  await expect(drawer).toBeHidden();
});
