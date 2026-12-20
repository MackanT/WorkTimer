/**
 * Disable on /next/time (spec next-ui-build-2, ticket 03; decision 33):
 * "Disable project" in a row's ⋮ menu and "Disable customer" in a card's ask
 * first in a small dialog. Confirmed, the row or the card is gone and a
 * notification says so; Cancel leaves it. While a timer runs on the project,
 * or on one of the customer's, the dialog says so and offers only Close, and
 * the server refuses too, for a timer the page did not know of. The
 * confirmations say where it comes back: "Add project can enable it again." /
 * "Add customer can enable it again." (spec next-ui-build-3, decision 43).
 *
 * Enable again from the card's ⋮ (spec next-ui-build-3, ticket 04): "Enable a
 * project (N)" unfolds the customer's disabled projects inside the menu, on a
 * desktop and at phone width, and a click enables one at once.
 *
 * The specs share one seeded database. The projects disabled here are this
 * spec's own, added through the API on Tallbacka Bygg, and so is the customer
 * disabled (POST /api/customers, ticket 04), so the other specs find the
 * Time Tracker as seeded; a project the ⋮ enables is disabled first, and again
 * at the end. Every timer started here is discarded again.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { discardRunningTimers, noUpdateBadge, startTimer, timeView } from "./global-setup";

type Project = components["schemas"]["Project"];

/** Where this spec adds its projects: the customer without a colour. */
const CUSTOMER = "Tallbacka Bygg";
/** The customer this spec adds and disables (a made-up name). */
const DISABLED = "Vinterhamn Bygg";

const DISABLE_PROJECT_TEXT = "It disappears from the Time Tracker. Add project can enable it again.";
const DISABLE_CUSTOMER_TEXT =
  "It disappears from the Time Tracker. Add customer can enable it again.";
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

/** A customer of this spec's own, added through the API (POST /api/customers): its id. */
async function addCustomer(request: APIRequestContext, name: string): Promise<number> {
  const response = await request.post("/api/customers", {
    data: { name, wage: 1000, valid_from: "2026-01-01" },
  });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { id: number }).id;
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
    await expect(dialog).toContainText(DISABLE_PROJECT_TEXT);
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
    await expect(dialog).toContainText(`${DISABLE_CUSTOMER_TEXT} ${RESTART_TEXT}`);
    await dialog.getByRole("button", { name: "Cancel" }).click();

    await expect(dialog).toBeHidden();
    await expect(card(page, CUSTOMER)).toBeVisible();
    expect(await onTheTimeTracker(request, CUSTOMER)).toBe(true);
  });

  test("confirmed, the card is gone and a notification says so", async ({ page, request }) => {
    const id = await addCustomer(request, DISABLED);
    try {
      await openTimeTracker(page);

      await openCustomerDisable(page, DISABLED);
      const dialog = page.getByRole("alertdialog", { name: `Disable ${DISABLED}?` });
      await expect(dialog).toContainText(RESTART_TEXT);
      await dialog.getByRole("button", { name: "Disable" }).click();

      await expect(
        notification(page, `${DISABLED} disabled · your tracker connection restarts`),
      ).toBeVisible();
      await expect(dialog).toBeHidden();
      await expect(card(page, DISABLED)).toHaveCount(0);
      expect(await onTheTimeTracker(request, DISABLED)).toBe(false);
    } finally {
      // Off the Time Tracker for the other specs, whatever happened above.
      if (await onTheTimeTracker(request, DISABLED)) {
        expect((await request.post(`/api/customers/${id}/disable`, { data: {} })).ok()).toBe(true);
      }
    }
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

/** The customer's disabled projects, as the card's ⋮ counts them (GET /api/time). */
async function disabledProjects(request: APIRequestContext, customer: string) {
  const found = (await timeView(request, { span: "Day" })).customers.find(
    (c) => c.name === customer,
  );
  return found?.disabled_projects ?? [];
}

test.describe("Enable a project in the card's ⋮", () => {
  const sizes = [
    { where: "on a desktop", name: "Chimneys", viewport: null },
    { where: "at phone width", name: "Gutters", viewport: { width: 390, height: 844 } },
  ];
  for (const { where, name, viewport } of sizes) {
    test(`unfolds the disabled projects in the menu and enables one at once, ${where}`, async ({
      page,
      request,
    }) => {
      if (viewport) await page.setViewportSize(viewport);
      const id = await addProject(request, name);
      await disableProject(request, id); // this spec's own, disabled first
      const count = (await disabledProjects(request, CUSTOMER)).length;
      try {
        await openTimeTracker(page);
        await expect(projectRow(page, CUSTOMER, name)).toHaveCount(0);

        await card(page, CUSTOMER).getByRole("button", { name: `${CUSTOMER} menu` }).click();
        const unfold = page.getByRole("menuitem", { name: `Enable a project (${count})` });
        await expect(unfold).toHaveAttribute("aria-expanded", "false");
        await unfold.click();
        // Unfolded inside the menu, which stays open.
        await expect(unfold).toHaveAttribute("aria-expanded", "true");
        const item = page.getByRole("menuitem", { name: `Enable ${name}`, exact: true });
        await expect(item).toBeVisible();
        if (viewport) {
          const box = await page.getByRole("menu").boundingBox();
          expect(box && box.x >= 0 && box.x + box.width <= viewport.width).toBe(true);
        }
        await item.click();

        await expect(notification(page, `${name} enabled again`)).toBeVisible();
        await expect(page.getByRole("menu")).toHaveCount(0);
        await expect(page.getByRole("alertdialog")).toHaveCount(0); // no question asked
        await expect(projectRow(page, CUSTOMER, name)).toBeVisible();
        expect(await project(request, CUSTOMER, name)).toMatchObject({ id, enabled: true });
        expect(await disabledProjects(request, CUSTOMER)).toHaveLength(count - 1);
      } finally {
        // Off the Time Tracker again for the other specs, whatever happened above.
        if ((await project(request, CUSTOMER, name))?.enabled) await disableProject(request, id);
      }
    });
  }
});
