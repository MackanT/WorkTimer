/**
 * Disable on /next/time (spec next-ui-build-2, ticket 03; decision 33):
 * "Disable project" in a row's ⋮ menu and "Disable customer" in a card's ask
 * first in a small dialog. Confirmed, the row or the card is gone and a
 * notification says so; Cancel leaves it. While a timer runs on the project,
 * or on one of the customer's, the dialog says so and offers only Close, and
 * the server refuses too, for a timer the page did not know of.
 *
 * The specs share one seeded database. The projects disabled here are this
 * spec's own, added through the API on Tallbacka Bygg. The customer disabled
 * is Acme Analytics, which is then enabled again on the Data Input page
 * (NiceGUI's Customers dialog, Re-enable), as decision 33 says it is, so the
 * other specs find it as seeded. Every timer started here is discarded again.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { discardRunningTimers, noUpdateBadge, startTimer, timeView } from "./global-setup";

type Project = components["schemas"]["Project"];

/** Where this spec adds its projects: the customer without a colour. */
const CUSTOMER = "Tallbacka Bygg";
/** The customer this spec disables, and enables again. */
const DISABLED = "Acme Analytics";

const DISABLE_TEXT = "It disappears from the Time Tracker. The Data Input page can enable it again.";
const RESTART_TEXT = "Your tracker connection restarts.";

test.beforeEach(async ({ page, request }) => {
  await noUpdateBadge(page);
  await discardRunningTimers(request);
});

test.afterEach(async ({ request }) => {
  await discardRunningTimers(request);
});

async function openTimeTracker(page: Page) {
  await page.goto("/next/time");
  await expect(page.getByRole("region", { name: "Granvik Logistik" })).toBeVisible();
}

function card(page: Page, customer: string) {
  return page.getByRole("region", { name: customer });
}

function projectRow(page: Page, customer: string, project: string) {
  return card(page, customer)
    .getByRole("listitem")
    .filter({ has: page.getByTitle(project, { exact: true }) });
}

/** A notification (the shell's toasts are list items named by their text). */
function notification(page: Page, text: string) {
  return page.getByRole("listitem", { name: text });
}

async function customerId(request: APIRequestContext, customer: string): Promise<number> {
  const found = (await timeView(request, { span: "Day" })).customers.find(
    (c) => c.name === customer,
  );
  if (!found) throw new Error(`No customer ${customer} on the Time Tracker`);
  return found.id;
}

/** Whether the customer has a card on the Time Tracker. */
async function onTheTimeTracker(request: APIRequestContext, customer: string): Promise<boolean> {
  return (await timeView(request, { span: "Day" })).customers.some((c) => c.name === customer);
}

/** One of the customer's projects as GET /api/projects lists it. */
async function project(request: APIRequestContext, customer: string, name: string) {
  const response = await request.get("/api/projects", {
    params: { customer_id: await customerId(request, customer) },
  });
  expect(response.ok()).toBe(true);
  const { projects } = (await response.json()) as { projects: Project[] };
  return projects.find((p) => p.name === name);
}

/** A project of this spec's own on CUSTOMER, added through the API: its id. */
async function addProject(request: APIRequestContext, name: string): Promise<number> {
  const response = await request.post("/api/projects", {
    data: { customer_id: await customerId(request, CUSTOMER), name, work_item_id: null },
  });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { id: number }).id;
}

/** A project of this spec's own disabled through the API: off the other specs' cards. */
async function disableProject(request: APIRequestContext, id: number) {
  expect((await request.post(`/api/projects/${id}/disable`, { data: {} })).ok()).toBe(true);
}

async function openProjectDisable(page: Page, name: string) {
  await projectRow(page, CUSTOMER, name).getByRole("button", { name: `${name} menu` }).click();
  await page.getByRole("menuitem", { name: "Disable project" }).click();
}

async function openCustomerDisable(page: Page, customer: string) {
  await card(page, customer).getByRole("button", { name: `${customer} menu` }).click();
  await page.getByRole("menuitem", { name: "Disable customer" }).click();
}

/** Enable a disabled customer again on the Data Input page (NiceGUI's Customers dialog). */
async function enableOnDataInput(page: Page, request: APIRequestContext, customer: string) {
  await page.goto("/time?open=customer");
  const dialog = page.getByRole("dialog").filter({ hasText: "Customers" });
  await dialog.getByRole("tab", { name: "Re-enable" }).click();
  await dialog.getByRole("combobox", { name: "Name" }).filter({ visible: true }).click();
  await page.getByRole("option", { name: customer, exact: true }).click();
  await dialog.getByRole("button", { name: "Re-enable" }).click();
  await expect.poll(() => onTheTimeTracker(request, customer)).toBe(true);
}

test.describe("Disable project", () => {
  test("asks first; confirmed, the row is gone and a notification says so", async ({
    page,
    request,
  }) => {
    const id = await addProject(request, "Signboards");
    await openTimeTracker(page);

    await openProjectDisable(page, "Signboards");
    const dialog = page.getByRole("alertdialog", { name: "Disable Signboards?" });
    await expect(dialog).toContainText(DISABLE_TEXT);
    await expect(dialog).not.toContainText(RESTART_TEXT);
    await dialog.getByRole("button", { name: "Disable" }).click();

    await expect(notification(page, "Signboards disabled")).toBeVisible();
    await expect(dialog).toBeHidden();
    await expect(projectRow(page, CUSTOMER, "Signboards")).toHaveCount(0);
    await expect(projectRow(page, CUSTOMER, "Website")).toBeVisible();
    expect(await project(request, CUSTOMER, "Signboards")).toMatchObject({ id, enabled: false });
  });

  test("Cancel leaves the project on the Time Tracker", async ({ page, request }) => {
    const id = await addProject(request, "Leaflets");
    try {
      await openTimeTracker(page);

      await openProjectDisable(page, "Leaflets");
      const dialog = page.getByRole("alertdialog", { name: "Disable Leaflets?" });
      await dialog.getByRole("button", { name: "Cancel" }).click();

      await expect(dialog).toBeHidden();
      await expect(projectRow(page, CUSTOMER, "Leaflets")).toBeVisible();
      expect(await project(request, CUSTOMER, "Leaflets")).toMatchObject({ enabled: true });
    } finally {
      await disableProject(request, id);
    }
  });

  test("while its timer runs, the dialog says so and offers only Close", async ({
    page,
    request,
  }) => {
    const id = await addProject(request, "Scaffolding");
    await startTimer(request, id);
    try {
      await openTimeTracker(page);

      await openProjectDisable(page, "Scaffolding");
      const dialog = page.getByRole("alertdialog", { name: "Scaffolding's timer is running" });
      await expect(dialog).toContainText("Stop its timer first, then disable the project.");
      await expect(dialog.getByRole("button")).toHaveText(["Close"]);
      await dialog.getByRole("button", { name: "Close" }).click();

      await expect(dialog).toBeHidden();
      await expect(projectRow(page, CUSTOMER, "Scaffolding")).toBeVisible();
      expect(await project(request, CUSTOMER, "Scaffolding")).toMatchObject({ enabled: true });
    } finally {
      await discardRunningTimers(request);
      await disableProject(request, id);
    }
  });

  test("the server refuses while a timer runs that the page did not know of", async ({
    page,
    request,
  }) => {
    const id = await addProject(request, "Cranes");
    // The page has not heard of the timer started below (as from another device).
    await page.route("**/api/timers", (route) => route.fulfill({ json: { timers: [] } }));
    await openTimeTracker(page);
    await expect(projectRow(page, CUSTOMER, "Cranes")).toBeVisible();
    await startTimer(request, id);
    try {
      await openProjectDisable(page, "Cranes");
      const dialog = page.getByRole("alertdialog", { name: "Disable Cranes?" });
      await dialog.getByRole("button", { name: "Disable" }).click();

      await expect(dialog).toContainText("A timer runs on Cranes. Stop it first.");
      await expect(dialog.getByRole("button")).toHaveText(["Close"]);
      await dialog.getByRole("button", { name: "Close" }).click();
      await expect(dialog).toBeHidden();
      expect(await project(request, CUSTOMER, "Cranes")).toMatchObject({ enabled: true });
    } finally {
      await discardRunningTimers(request);
      await disableProject(request, id);
    }
  });
});

test.describe("Disable customer", () => {
  test("asks first and says the tracker connection restarts; Cancel leaves the card", async ({
    page,
    request,
  }) => {
    await openTimeTracker(page);

    await openCustomerDisable(page, CUSTOMER);
    const dialog = page.getByRole("alertdialog", { name: `Disable ${CUSTOMER}?` });
    await expect(dialog).toContainText(`${DISABLE_TEXT} ${RESTART_TEXT}`);
    await dialog.getByRole("button", { name: "Cancel" }).click();

    await expect(dialog).toBeHidden();
    await expect(card(page, CUSTOMER)).toBeVisible();
    expect(await onTheTimeTracker(request, CUSTOMER)).toBe(true);
  });

  test("confirmed, the card is gone, and the Data Input page enables it again", async ({
    page,
    request,
  }) => {
    await openTimeTracker(page);

    await openCustomerDisable(page, DISABLED);
    const dialog = page.getByRole("alertdialog", { name: `Disable ${DISABLED}?` });
    await expect(dialog).toContainText(RESTART_TEXT);
    await dialog.getByRole("button", { name: "Disable" }).click();
    try {
      await expect(
        notification(page, `${DISABLED} disabled · your tracker connection restarts`),
      ).toBeVisible();
      await expect(dialog).toBeHidden();
      await expect(card(page, DISABLED)).toHaveCount(0);
      expect(await onTheTimeTracker(request, DISABLED)).toBe(false);
    } finally {
      // As seeded again for the other specs, whatever happened above.
      if (!(await onTheTimeTracker(request, DISABLED))) {
        await enableOnDataInput(page, request, DISABLED);
      }
    }

    await openTimeTracker(page);
    await expect(card(page, DISABLED)).toBeVisible();
  });

  test("while a timer runs on one of its projects, it offers only Close", async ({
    page,
    request,
  }) => {
    const id = await addProject(request, "Hoists");
    await startTimer(request, id);
    try {
      await openTimeTracker(page);

      await openCustomerDisable(page, CUSTOMER);
      const dialog = page.getByRole("alertdialog", { name: `A timer runs on ${CUSTOMER}` });
      await expect(dialog).toContainText(
        "Hoists's timer is running. Stop it first, then disable the customer.",
      );
      await expect(dialog.getByRole("button")).toHaveText(["Close"]);
      await dialog.getByRole("button", { name: "Close" }).click();

      await expect(dialog).toBeHidden();
      expect(await onTheTimeTracker(request, CUSTOMER)).toBe(true);
    } finally {
      await discardRunningTimers(request);
      await disableProject(request, id);
    }
  });

  test("the dialog fits a phone's width", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openTimeTracker(page);

    await openCustomerDisable(page, CUSTOMER);
    const dialog = page.getByRole("alertdialog", { name: `Disable ${CUSTOMER}?` });
    await expect(dialog).toBeVisible();
    const box = await dialog.boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= 390).toBe(true);
    await expect(dialog.getByRole("button", { name: "Disable" })).toBeInViewport();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
  });
});
