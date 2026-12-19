/**
 * The project form on /next/time (spec next-ui-build-2, ticket 02; decisions
 * 29, 30 and 32): "Add project" at the bottom of a card and in its ⋮ menu,
 * "Update project" in a row's ⋮ menu, each opening the form in the drawer
 * from the right. It adds a project with its default work item, renames one,
 * clears its work item, and refuses a name the customer has before saving.
 * At phone width the drawer covers the screen.
 *
 * The specs share one seeded database: these add projects of their own (on
 * Tallbacka Bygg, the customer without a colour) and change only those, so
 * the seeded ones stay as the other specs expect them.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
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
