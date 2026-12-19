/**
 * The customer form on /next/time (spec next-ui-build-2, ticket 04; decisions
 * 31 and 32): the dashed "Add customer" card after the last card and "Update
 * customer" in a card's ⋮ menu open it in the drawer from the right. It adds
 * a customer with its colour and first rate (From: today in the user's zone),
 * refuses an enabled customer's name as you type, offers a disabled one's back
 * ("Enable <name>"), and updates a customer's colour, its tracker project and
 * its more tracker projects (chips), saying the tracker connection restarts.
 * At phone width the drawer covers the screen.
 *
 * The specs share one seeded database: the customers added here are this
 * spec's own (made-up names), and each is disabled again through the API at
 * the end, as is Norrby Media after it is enabled, so the other specs find the
 * Time Tracker as seeded (its five cards, one without a colour).
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { noUpdateBadge } from "./global-setup";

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

test("the drawer covers the screen at phone width", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openTimeTracker(page);

  await page.getByRole("button", { name: "Add customer", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "Add customer" });
  await expect(drawer).toBeVisible();

  // Once it has slid in from the right: the whole width.
  await expect.poll(async () => await drawer.boundingBox()).toMatchObject({ x: 0, width: 390 });
  await expect(drawer.getByRole("button", { name: "Cancel" })).toBeInViewport();
  await drawer.getByRole("button", { name: "Cancel" }).click();
  await expect(drawer).toBeHidden();
});
