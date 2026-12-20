/**
 * The project form on /next/time (spec next-ui-build-2, ticket 02; decisions
 * 29, 30 and 32): "Add project" at the bottom of a card and in its ⋮ menu,
 * "Update project" in a row's ⋮ menu, each opening the form in the drawer
 * from the right. It adds a project with its default work item, renames one,
 * clears its work item, and refuses a name the customer has before saving.
 * Adding the name of a disabled project enables it again (ticket 13). At phone
 * width the drawer covers the screen.
 *
 * Closing the drawer (decision 30, C15): with nothing changed, Esc and a click
 * beside it close it at once; with a change, both ask "Discard your changes?"
 * in the footer first. A drawer opens with the cursor in its first field
 * (decision 44): a name is typed at once.
 *
 * Enable again (spec next-ui-build-3, ticket 04; decision 43): Add project
 * lists the customer's disabled projects under the form, each with Enable,
 * which brings one back on its card with a notification.
 *
 * The specs share one seeded database: these add projects of their own (on
 * Tallbacka Bygg, the customer without a colour) and change only those, so
 * the seeded ones stay as the other specs expect them. The one seeded project
 * enabled here, Acme Analytics' Training, is disabled again through the API,
 * and so is the project of this spec's own that Add project's list enables
 * (disabled first).
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { noUpdateBadge, timeView } from "./global-setup";

type Project = components["schemas"]["Project"];

const CUSTOMER = "Tallbacka Bygg";

test.beforeEach(async ({ page }) => {
  await noUpdateBadge(page);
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
  if (!found) throw new Error(`No customer ${customer} in the seeded data`);
  return found.id;
}

/** The customer's projects as GET /api/projects lists them, by name. */
async function projects(request: APIRequestContext, customer: string) {
  const response = await request.get("/api/projects", {
    params: { customer_id: await customerId(request, customer) },
  });
  expect(response.ok()).toBe(true);
  const { projects: listed } = (await response.json()) as { projects: Project[] };
  return new Map(listed.map((project) => [project.name, project]));
}

/** A project of the customer's, added through the API. */
async function addProject(
  request: APIRequestContext,
  customer: string,
  name: string,
  workItemId: number | null,
) {
  const response = await request.post("/api/projects", {
    data: {
      customer_id: await customerId(request, customer),
      name,
      work_item_id: workItemId,
    },
  });
  expect(response.status()).toBe(201);
}

test("Add project at the bottom of a card adds the project with its work item", async ({
  page,
  request,
}) => {
  await openTimeTracker(page);

  await card(page, CUSTOMER).getByRole("button", { name: "Add project" }).click();
  const drawer = page.getByRole("dialog", { name: "Add project" });
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText(CUSTOMER);
  await expect(drawer.getByRole("button", { name: "Add", exact: true })).toBeDisabled();
  await drawer.getByLabel("Default work item (Git ID)").fill("4100");
  // Enter in the name saves, as the Add button does.
  await drawer.getByRole("textbox", { name: "Name" }).fill("Mobile app");
  await drawer.getByRole("textbox", { name: "Name" }).press("Enter");

  await expect(notification(page, "Mobile app added")).toBeVisible();
  await expect(drawer).toBeHidden();
  await expect(projectRow(page, CUSTOMER, "Mobile app")).toBeVisible();
  const added = (await projects(request, CUSTOMER)).get("Mobile app");
  expect(added).toMatchObject({ enabled: true, work_item_id: 4100 });
});

test("the card's menu adds one too", async ({ page }) => {
  await openTimeTracker(page);

  await card(page, CUSTOMER).getByRole("button", { name: `${CUSTOMER} menu` }).click();
  await page.getByRole("menuitem", { name: "Add project" }).click();
  const drawer = page.getByRole("dialog", { name: "Add project" });
  await drawer.getByRole("textbox", { name: "Name" }).fill("Brochure");
  await drawer.getByRole("button", { name: "Add", exact: true }).click();

  await expect(notification(page, "Brochure added")).toBeVisible();
  await expect(projectRow(page, CUSTOMER, "Brochure")).toBeVisible();
});

test("Update project renames the project and keeps its work item", async ({ page, request }) => {
  await addProject(request, CUSTOMER, "Signage", 5150);
  await openTimeTracker(page);

  await projectRow(page, CUSTOMER, "Signage").getByRole("button", { name: "Signage menu" }).click();
  await page.getByRole("menuitem", { name: "Update project" }).click();
  const drawer = page.getByRole("dialog", { name: "Update project" });
  const name = drawer.getByRole("textbox", { name: "Name" });
  await expect(name).toHaveValue("Signage");
  await expect(drawer.getByLabel("Default work item (Git ID)")).toHaveValue("5150");
  await expect(drawer.getByRole("button", { name: "Save" })).toBeDisabled();
  await name.fill("Wayfinding");
  await drawer.getByRole("button", { name: "Save" }).click();

  await expect(notification(page, "Wayfinding updated")).toBeVisible();
  await expect(projectRow(page, CUSTOMER, "Wayfinding")).toBeVisible();
  await expect(projectRow(page, CUSTOMER, "Signage")).toHaveCount(0);
  const listed = await projects(request, CUSTOMER);
  expect(listed.get("Wayfinding")).toMatchObject({ work_item_id: 5150 });
  expect(listed.has("Signage")).toBe(false);
});

test("Update project clears the work item", async ({ page, request }) => {
  await addProject(request, CUSTOMER, "Permits", 6200);
  await openTimeTracker(page);

  await projectRow(page, CUSTOMER, "Permits").getByRole("button", { name: "Permits menu" }).click();
  await page.getByRole("menuitem", { name: "Update project" }).click();
  const drawer = page.getByRole("dialog", { name: "Update project" });
  const workItem = drawer.getByLabel("Default work item (Git ID)");
  await expect(workItem).toHaveValue("6200");
  await drawer.getByRole("button", { name: "Clear" }).click();
  await expect(workItem).toHaveValue("");
  await drawer.getByRole("button", { name: "Save" }).click();

  await expect(notification(page, "Permits updated")).toBeVisible();
  await expect(drawer).toBeHidden();
  expect((await projects(request, CUSTOMER)).get("Permits")).toMatchObject({ work_item_id: null });
});

test("a name the customer has is refused before saving", async ({ page, request }) => {
  await openTimeTracker(page);

  await card(page, CUSTOMER).getByRole("button", { name: "Add project" }).click();
  const drawer = page.getByRole("dialog", { name: "Add project" });
  await drawer.getByRole("textbox", { name: "Name" }).fill("Website");

  await expect(drawer).toContainText(`${CUSTOMER} already has a project named Website.`);
  await expect(drawer.getByRole("button", { name: "Add", exact: true })).toBeDisabled();
  // Closing with a name typed asks first; Discard closes without adding.
  await drawer.getByRole("button", { name: "Close" }).click();
  await expect(drawer.getByRole("alertdialog", { name: "Discard your changes?" })).toBeVisible();
  await drawer.getByRole("button", { name: "Discard" }).click();
  await expect(drawer).toBeHidden();
  const websites = [...(await projects(request, CUSTOMER)).keys()].filter((n) => n === "Website");
  expect(websites).toHaveLength(1);
});

test("adding a disabled project's name enables it again", async ({ page, request }) => {
  // The seed's disabled project (scripts/seed_demo.py): off the card, but listed.
  const customer = "Acme Analytics";
  expect((await projects(request, customer)).get("Training")).toMatchObject({ enabled: false });
  await openTimeTracker(page);
  await expect(projectRow(page, customer, "Training")).toHaveCount(0);

  try {
    await card(page, customer).getByRole("button", { name: "Add project" }).click();
    const drawer = page.getByRole("dialog", { name: "Add project" });
    await drawer.getByRole("textbox", { name: "Name" }).fill("Training");

    await expect(drawer).toContainText(
      "Training was disabled. Saving enables it again, with its time as it was.",
    );
    const save = drawer.getByRole("button", { name: "Enable again" });
    await expect(save).toBeEnabled();
    await expect(drawer.getByRole("button", { name: "Add", exact: true })).toHaveCount(0);
    await save.click();

    await expect(notification(page, "Training enabled again")).toBeVisible();
    await expect(drawer).toBeHidden();
    await expect(projectRow(page, customer, "Training")).toBeVisible();
    expect((await projects(request, customer)).get("Training")).toMatchObject({ enabled: true });
  } finally {
    // Disabled again, as seeded, for the other specs.
    const training = (await projects(request, customer)).get("Training");
    if (training?.enabled) {
      const response = await request.post(`/api/projects/${training.id}/disable`, { data: {} });
      expect(response.ok()).toBe(true);
    }
  }
});

/** One of the customer's projects off the Time Tracker through the API, if it is on it. */
async function disableAgain(request: APIRequestContext, customer: string, name: string) {
  const found = (await projects(request, customer)).get(name);
  if (!found?.enabled) return;
  const response = await request.post(`/api/projects/${found.id}/disable`, { data: {} });
  expect(response.ok()).toBe(true);
}

test("Add project lists the customer's disabled projects, and Enable brings one back", async ({
  page,
  request,
}) => {
  const name = "Roof plans";
  await addProject(request, CUSTOMER, name, 7300);
  await disableAgain(request, CUSTOMER, name); // this spec's own, disabled first
  await openTimeTracker(page);
  await expect(projectRow(page, CUSTOMER, name)).toHaveCount(0);
  try {
    await card(page, CUSTOMER).getByRole("button", { name: "Add project" }).click();
    const drawer = page.getByRole("dialog", { name: "Add project" });
    const list = drawer.getByRole("group", { name: `Disabled projects on ${CUSTOMER}` });
    await expect(list.getByRole("listitem").filter({ hasText: name })).toHaveCount(1);
    await list.getByRole("button", { name: `Enable ${name}`, exact: true }).click();

    await expect(notification(page, `${name} enabled again`)).toBeVisible();
    await expect(drawer).toBeHidden();
    await expect(projectRow(page, CUSTOMER, name)).toBeVisible();
    // As it was: its work item kept.
    expect((await projects(request, CUSTOMER)).get(name)).toMatchObject({
      enabled: true,
      work_item_id: 7300,
    });
  } finally {
    await disableAgain(request, CUSTOMER, name);
  }
});

test("Add project leaves the list out for a customer without disabled projects", async ({
  page,
  request,
}) => {
  const customer = "Solberga Energi"; // the seed disables none of its projects
  expect([...(await projects(request, customer)).values()].every((p) => p.enabled)).toBe(true);
  await openTimeTracker(page);

  await card(page, customer).getByRole("button", { name: "Add project" }).click();
  const drawer = page.getByRole("dialog", { name: "Add project" });
  await expect(drawer.getByRole("textbox", { name: "Name" })).toBeVisible();
  await expect(drawer.getByRole("group", { name: /^Disabled projects/ })).toHaveCount(0);
  await drawer.getByRole("button", { name: "Cancel" }).click();
  await expect(drawer).toBeHidden();
});

test("a drawer opens with the cursor in its first field: typing at once fills the name", async ({
  page,
  request,
}) => {
  await openTimeTracker(page);

  await page.getByRole("button", { name: "Add customer", exact: true }).click();
  const customer = page.getByRole("dialog", { name: "Add customer" });
  await expect(customer).toBeVisible();
  await page.keyboard.type("Typed at once");
  const customerName = customer.getByRole("textbox", { name: "Name" });
  await expect(customerName).toHaveValue("Typed at once");
  await expect(customerName).toBeFocused();
  // Discarded: nothing is added.
  await customer.getByRole("button", { name: "Close" }).click();
  await customer.getByRole("button", { name: "Discard" }).click();
  await expect(customer).toBeHidden();

  await card(page, CUSTOMER).getByRole("button", { name: "Add project" }).click();
  const project = page.getByRole("dialog", { name: "Add project" });
  await expect(project).toBeVisible();
  await page.keyboard.type("Typed too");
  await expect(project.getByRole("textbox", { name: "Name" })).toHaveValue("Typed too");
  await project.getByRole("button", { name: "Close" }).click();
  await project.getByRole("button", { name: "Discard" }).click();
  await expect(project).toBeHidden();
  expect((await projects(request, CUSTOMER)).has("Typed too")).toBe(false);
});

/** A click on the dimmed page beside the drawer: halfway between the page's left edge and it. */
async function clickBeside(page: Page, drawer: Locator) {
  const box = await drawer.boundingBox();
  if (!box) throw new Error("The drawer is not shown");
  await page.mouse.click(box.x / 2, box.y + box.height / 2);
}

test("with nothing typed, Esc and a click beside the drawer close it", async ({ page }) => {
  await openTimeTracker(page);
  const addProject = card(page, CUSTOMER).getByRole("button", { name: "Add project" });
  const drawer = page.getByRole("dialog", { name: "Add project" });

  await addProject.click();
  await expect(drawer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();

  await addProject.click();
  await expect(drawer).toBeVisible();
  await clickBeside(page, drawer);
  await expect(drawer).toBeHidden();
});

test("with a change typed, Esc and a click beside the drawer ask first", async ({
  page,
  request,
}) => {
  await openTimeTracker(page);
  await card(page, CUSTOMER).getByRole("button", { name: "Add project" }).click();
  const drawer = page.getByRole("dialog", { name: "Add project" });
  const name = drawer.getByRole("textbox", { name: "Name" });
  const question = drawer.getByRole("alertdialog", { name: "Discard your changes?" });
  const cancel = drawer.getByRole("button", { name: "Cancel" });
  await name.fill("Facade survey");

  // Esc: the question in the footer, in place of its buttons.
  await page.keyboard.press("Escape");
  await expect(question).toBeVisible();
  await expect(cancel).toHaveCount(0);
  await expect(drawer.getByRole("button", { name: "Add", exact: true })).toHaveCount(0);
  // Keep editing: the form as it was, the name still typed.
  await question.getByRole("button", { name: "Keep editing" }).click();
  await expect(question).toHaveCount(0);
  await expect(drawer).toBeVisible();
  await expect(name).toHaveValue("Facade survey");
  await expect(cancel).toBeVisible();

  // A click beside it asks the same; Discard closes it without adding.
  await clickBeside(page, drawer);
  await expect(question).toBeVisible();
  await expect(cancel).toHaveCount(0);
  await question.getByRole("button", { name: "Discard" }).click();
  await expect(drawer).toBeHidden();
  expect((await projects(request, CUSTOMER)).has("Facade survey")).toBe(false);
});

test("the drawer covers the screen at phone width", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openTimeTracker(page);

  await card(page, CUSTOMER).getByRole("button", { name: "Add project" }).click();
  const drawer = page.getByRole("dialog", { name: "Add project" });
  await expect(drawer).toBeVisible();

  // Once it has slid in from the right: the whole width.
  await expect.poll(async () => await drawer.boundingBox()).toMatchObject({ x: 0, width: 390 });
  await expect(drawer.getByRole("button", { name: "Cancel" })).toBeInViewport();
  await drawer.getByRole("button", { name: "Cancel" }).click();
  await expect(drawer).toBeHidden();
});
