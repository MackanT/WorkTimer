/**
 * Where a work item is added from (spec next-ui-build-8 D12, ticket 13), on
 * the seed's Demo trackers: the Board's "Add work item" with its tab's
 * customer, project and type; a card's ＋ and its ⋮ menu's "Add Task" with
 * the card as the parent; the Hierarchy's "Add under #<id>" on a focused
 * Epic and its "＋ Task" row in an item's task fold. Each opens the add form
 * with its presets and adds an item, which shows once the sync the add
 * started has ended. Also the combined board's form, its customer empty
 * (the user has two tracker customers), and the Demo's refused initial
 * column: the item is made, with a warning that its column could not be set
 * (decision 01).
 *
 * The specs share one seeded database and one Demo tracker, which deletes
 * nothing: every item added here stays for the specs after this one. So they
 * are all added on Data Platform, under items no other spec counts the
 * children of (not #202, whose task fold board-hierarchy reads, nor #205,
 * board-comments'), and none is an Epic or has "101" in it (board-columns'
 * combined search for "#101").
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { noUpdateBadge } from "./global-setup";

type BoardTabs = components["schemas"]["BoardTabs"];
type WorkItemAdded = components["schemas"]["WorkItemAdded"];

const PLATFORM = "Demo Webshop · Data Platform";
const PROJECT = "Data Platform";

/** Data Platform's items as the tests use them (src/trackers/demo.py). */
const QUALITY_EPIC = { id: 207, title: "Data quality" };
/** In To Do, with one task (#209). */
const ALERT_ISSUE = { id: 208, title: "Alert when a load fails" };
/** In Doing, without tasks. */
const ROW_COUNT_ISSUE = { id: 210, title: "Check row counts after each load" };

/** What the Demo answers when a new item's first move goes to its type's last column. */
const REFUSED_COLUMN = "Demo: a new item can't start in Done";

/** How long the trackers may take to connect and finish a sync. */
const SYNC_TIMEOUT = 45_000;

test.beforeEach(async ({ page }) => {
  await noUpdateBadge(page);
});

function tablist(page: Page) {
  return page.getByRole("tablist", { name: "Board" });
}

/** The Board or the Hierarchy at `path`, on Data Platform's tab. */
async function openPlatform(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1, name: "Board" })).toBeVisible();
  await expect(tablist(page)).toBeVisible({ timeout: SYNC_TIMEOUT });
  const tab = tablist(page).getByRole("tab", { name: PLATFORM, exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
}

function board(page: Page) {
  return page.getByRole("region", { name: "Board", exact: true });
}

function column(page: Page, name: string) {
  return board(page).getByRole("region", { name, exact: true });
}

/** A card, by its id ("#208 Alert when…"). */
function card(within: Locator, id: number) {
  return within.getByRole("article", { name: new RegExp(`^#${id} `) });
}

/** One of a card's unfolded children, a button, by its title. */
function child(within: Locator, title: string) {
  return within.getByRole("button").filter({ hasText: title });
}

function hierarchy(page: Page) {
  return page.getByRole("region", { name: "Hierarchy", exact: true });
}

/** An item's row in the tree shown. */
function row(page: Page, id: number) {
  return hierarchy(page).locator(`[data-item="${id}"]`);
}

/** The title row's Add work item ("Add under #<id>" on a focused Hierarchy). */
function addButton(page: Page, name = "Add work item") {
  return page.getByRole("button", { name, exact: true });
}

/** The add form: the one drawer open, named by its title. */
function addForm(page: Page) {
  return page.getByRole("dialog");
}

function select(form: Locator, name: string) {
  return form.getByRole("combobox", { name });
}

/** A notification (the shell's toasts are list items named by their text). */
function notification(page: Page, text: string) {
  return page.getByRole("listitem", { name: text });
}

/** A customer's key, by its tab (GET /api/board), once the trackers have synced. */
async function customerId(request: APIRequestContext, tab: string): Promise<number> {
  let found: number | undefined;
  await expect
    .poll(
      async () => {
        const response = await request.get("/api/board");
        expect(response.ok()).toBe(true);
        const tabs = ((await response.json()) as BoardTabs).tabs;
        found = tabs.find((each) => each.key === tab)?.customer_id;
        return found !== undefined;
      },
      { timeout: SYNC_TIMEOUT },
    )
    .toBe(true);
  return found!;
}

/**
 * The form's presets, once its choices are in: Data Platform's customer and
 * project, the type, and the parent ("" for none).
 */
async function expectPresets(form: Locator, customer: number, type: string, parent: string) {
  await expect(select(form, "Customer")).toHaveValue(String(customer));
  await expect(select(form, "Tracker project")).toHaveValue(PROJECT);
  await expect(select(form, "Work item type")).toHaveValue(type);
  await expect(select(form, "Parent")).toHaveValue(parent);
}

/** Types the title, adds the item and returns its id, its toast shown. */
async function addItem(page: Page, form: Locator, title: string): Promise<number> {
  await form.getByRole("textbox", { name: "Title" }).fill(title);
  const answered = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/work-items" &&
      response.request().method() === "POST",
  );
  await form.getByRole("button", { name: "Add", exact: true }).click();
  const response = await answered;
  expect(response.status(), await response.text()).toBe(201);
  const added = (await response.json()) as WorkItemAdded;
  expect(added.id).not.toBeNull();
  await expect(form).toHaveCount(0);
  await expect(notification(page, `Added #${added.id}: ${title}`)).toBeVisible();
  return added.id!;
}

test("the Board's Add work item presets the tab's customer, project and type", async ({
  page,
  request,
}) => {
  const shop = await customerId(request, PLATFORM);
  await openPlatform(page, "/next/board");

  await addButton(page).click();

  const form = addForm(page);
  // The tab's type: Data Platform's Issues are shown.
  await expect(form).toHaveAccessibleName("New Issue");
  await expectPresets(form, shop, "Issue", "");

  const title = "Log each load's duration";
  const id = await addItem(page, form, title);

  // In its first state's column once the sync the add started has ended.
  await expect(card(column(page, "To Do"), id)).toContainText(title, { timeout: SYNC_TIMEOUT });
});

test("a card's ＋ adds a task under it", async ({ page, request }) => {
  const shop = await customerId(request, PLATFORM);
  const { id: parent, title: parentTitle } = ALERT_ISSUE;
  await openPlatform(page, "/next/board");
  const issue = card(column(page, "To Do"), parent);

  // Beside the ⋮.
  const plus = issue.getByRole("button", { name: `Add Task under #${parent}`, exact: true });
  await expect(plus).toBeVisible();
  await plus.click();

  const form = addForm(page);
  await expect(form).toHaveAccessibleName("New Task");
  await expectPresets(form, shop, "Task", String(parent));
  await expect(select(form, "Parent").locator("option:checked")).toHaveText(
    `Issue #${parent}: ${parentTitle}`,
  );

  const title = "Send the alert to the team channel";
  const id = await addItem(page, form, title);

  // Among the card's tasks once the sync has ended.
  const tasks = issue.getByRole("button", { name: /^\d+ Tasks$/ });
  await expect(tasks).toBeVisible({ timeout: SYNC_TIMEOUT });
  await tasks.click();
  await expect(child(issue, title)).toContainText(`#${id}`);
});

test("a card's ⋮ menu adds a task under it", async ({ page, request }) => {
  const shop = await customerId(request, PLATFORM);
  const { id: parent } = ROW_COUNT_ISSUE;
  await openPlatform(page, "/next/board");
  const issue = card(column(page, "Doing"), parent);

  await issue.getByRole("button", { name: `More for #${parent}`, exact: true }).click();
  await page.getByRole("menuitem", { name: "Add Task", exact: true }).click();

  const form = addForm(page);
  await expect(form).toHaveAccessibleName("New Task");
  await expectPresets(form, shop, "Task", String(parent));

  const title = "Compare the row counts with the source";
  const id = await addItem(page, form, title);

  const tasks = issue.getByRole("button", { name: /^\d+ Tasks?$/ });
  await expect(tasks).toBeVisible({ timeout: SYNC_TIMEOUT });
  await tasks.click();
  await expect(child(issue, title)).toContainText(`#${id}`);
});

test("the Hierarchy focused on an Epic adds under it, an Issue", async ({ page, request }) => {
  const shop = await customerId(request, PLATFORM);
  const { id: parent, title: parentTitle } = QUALITY_EPIC;
  await openPlatform(page, "/next/board/hierarchy");
  await expect(addButton(page)).toBeVisible();

  await hierarchy(page)
    .getByRole("combobox", { name: "Focus" })
    .selectOption({ label: `Epic #${parent}: ${parentTitle}` });

  const under = addButton(page, `Add under #${parent}`);
  await expect(under).toBeVisible();
  await expect(addButton(page)).toHaveCount(0);
  await under.click();

  const form = addForm(page);
  // The Epic's next level.
  await expect(form).toHaveAccessibleName("New Issue");
  await expectPresets(form, shop, "Issue", String(parent));

  const title = "Flag rows without an order date";
  const id = await addItem(page, form, title);

  // In the focused tree once the sync has ended.
  await expect(row(page, id)).toContainText(title, { timeout: SYNC_TIMEOUT });
});

test("the Hierarchy's ＋ Task adds a task where the item's tasks end", async ({
  page,
  request,
}) => {
  const shop = await customerId(request, PLATFORM);
  const { id: parent } = ALERT_ISSUE;
  await openPlatform(page, "/next/board/hierarchy");

  // Its tasks folded: the row comes after them, once they are unfolded.
  const fold = hierarchy(page).getByRole("button", {
    name: new RegExp(`^\\d+ tasks? under #${parent}$`),
  });
  const plus = hierarchy(page).getByRole("button", {
    name: `Add Task under #${parent}`,
    exact: true,
  });
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await expect(plus).toHaveCount(0);
  await fold.click();
  await expect(plus).toHaveText("Task");
  await plus.click();

  const form = addForm(page);
  await expect(form).toHaveAccessibleName("New Task");
  await expectPresets(form, shop, "Task", String(parent));

  const title = "Write down who gets the alert";
  const id = await addItem(page, form, title);

  // Among the item's tasks, still unfolded, once the sync has ended.
  await expect(row(page, id)).toContainText(title, { timeout: SYNC_TIMEOUT });
  await expect(fold).toHaveAttribute("aria-expanded", "true");
});

test("the combined board's Add work item leaves the customer to pick", async ({ page }) => {
  await openPlatform(page, "/next/board");
  await page.getByRole("checkbox", { name: "Combined" }).check();
  await expect(tablist(page)).toHaveCount(0);

  await addButton(page).click();

  const form = addForm(page);
  await expect(form).toHaveAccessibleName("New work item");
  // Two tracker customers (Demo Helpdesk, Demo Webshop): none is chosen for the user.
  const customer = select(form, "Customer");
  await expect(customer).toHaveValue("");
  await expect(customer.locator("option:checked")).toHaveText("Pick a customer");
  await expect(form.getByRole("button", { name: "Add", exact: true })).toBeDisabled();

  // Nothing changed: Cancel closes it.
  await form.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(form).toHaveCount(0);
});

test("a refused initial column leaves the item made, with a warning", async ({
  page,
  request,
}) => {
  const shop = await customerId(request, PLATFORM);
  await openPlatform(page, "/next/board");

  await addButton(page).click();

  const form = addForm(page);
  await expectPresets(form, shop, "Issue", "");
  const initial = select(form, "Initial board column");
  await expect(initial).toHaveValue("");
  await initial.selectOption("Done");

  const title = "Keep a week of load logs";
  const id = await addItem(page, form, title);

  await expect(
    notification(
      page,
      `#${id} was created, but its board column could not be set: ${REFUSED_COLUMN}`,
    ),
  ).toBeVisible();
  // Made, in its first state's column.
  await expect(card(column(page, "To Do"), id)).toContainText(title, { timeout: SYNC_TIMEOUT });
});
