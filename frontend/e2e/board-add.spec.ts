/**
 * Adding work items (spec next-ui-build-8 D11 and D12, tickets 12 and 13), on
 * the seed's Demo trackers.
 *
 * Where they are added from (ticket 13): the Board's "Add work item" with its
 * tab's customer, project and type; a card's ＋ and its ⋮ menu's "Add Task"
 * with the card as the parent; the Hierarchy's "Add under #<id>" on a
 * focused Epic and its "＋ Task" row in an item's task fold. Each opens the
 * add form with its presets and adds an item, which shows once the sync the
 * add started has ended. Also the combined board's form, its customer empty
 * (the user has two tracker customers), and the Demo's refused initial
 * column: the item is made, with a warning that its column could not be set
 * (decision 01).
 *
 * What goes with an add (ticket 12): on the Webshop, two of the user's tags
 * (the shipped ones) and "Create a git branch too", the branch made in the
 * project's first repository (webshop) and named in a toast with the new id;
 * on the Demo Helpdesk (Jira-like), whose State reads "Status", an image
 * pasted into the description, staged while the issue does not exist, then
 * placed on it, so that after the sync its description shows the tracker's
 * image, drawn from the app's proxy.
 *
 * At a phone's width (spec D21 Q25, ticket 26): the add drawer opened by each
 * way in, the Board's "Add work item", a card's ＋ and its ⋮ menu's "Add
 * Task", takes the whole screen, and nothing in it (the fields, the tag
 * chips, the description box, Add and Cancel) reaches past its right edge.
 * Each is closed with Cancel: that test adds nothing.
 *
 * The specs share one seeded database and one Demo tracker, which deletes
 * nothing: every item added here stays for the specs after this one. So the
 * where-from adds are on Data Platform, under items no other spec counts the
 * children of (not #202, whose task fold board-hierarchy reads, nor #205,
 * board-comments'), and none is an Epic or has "101" in it (board-columns'
 * combined search for "#101"). Branches exist only in the Webshop project,
 * and the image is the Helpdesk's: each of those adds is a done task under a
 * done story (Webshop's closed #110, the Helpdesk's done #112), so neither
 * shows where another spec looks (the Boards' columns and Done zones, the
 * Hierarchies without Closed, #117's task fold). The branch stays in
 * webshop's branch list.
 */
import {
  expect,
  test,
  type APIRequestContext,
  type Locator,
  type Page,
  type Request,
  type Response,
} from "@playwright/test";
import type { components } from "../src/api/schema";
import { noUpdateBadge } from "./global-setup";

type BoardTabs = components["schemas"]["BoardTabs"];
type WorkItemAdded = components["schemas"]["WorkItemAdded"];
type WorkItemBranches = components["schemas"]["WorkItemBranches"];
type WorkItemDetail = components["schemas"]["WorkItemDetail"];

const PLATFORM = "Demo Webshop · Data Platform";
const PROJECT = "Data Platform";
const WEBSHOP = "Demo Webshop · Webshop";
const HELPDESK = "Demo Helpdesk";

/** Data Platform's items as the tests use them (src/trackers/demo.py). */
const QUALITY_EPIC = { id: 207, title: "Data quality" };
/** In To Do, with one task (#209). */
const ALERT_ISSUE = { id: 208, title: "Alert when a load fails" };
/** In Doing, without tasks. */
const ROW_COUNT_ISSUE = { id: 210, title: "Check row counts after each load" };

/** Webshop's closed story, which a closed task goes under (src/trackers/demo.py). */
const CLOSED_STORY = { id: 110, title: "Remember the last payment method" };
/** The Helpdesk's done story, which a done sub-task goes under (its key before its title). */
const DONE_STORY = { id: 112, title: "HELP-129 Tag tickets by product" };

/** A made-up 24 × 16 PNG, sky blue, to paste (board-images.spec.ts's). */
const NEW_IMAGE = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABgAAAAQCAIAAACDRijCAAAAGklEQVR42mOw2PuDKohh1KBRg0YNGjWIMgQAQ1rjn7" +
    "ky93oAAAAASUVORK5CYII=",
  "base64",
);
const NEW_SIZE = { width: 24, height: 16 };

/** A staged image's URL, as the add's description holds it until the issue exists. */
const STAGED = /^\/api\/work-item-images\/staged\/[0-9a-f]{32}$/;

/** An upload's URL as the Demo's Helpdesk answers it: Jira Cloud's shape. */
const PLACED = /https:\/\/demo\.invalid\/rest\/api\/3\/attachment\/content\/[0-9a-f-]{36}/;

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

/** The Board or the Hierarchy at `path`, on the tab `name` (Data Platform's by default). */
async function openPlatform(page: Page, path: string, name = PLATFORM) {
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1, name: "Board" })).toBeVisible();
  await expect(tablist(page)).toBeVisible({ timeout: SYNC_TIMEOUT });
  const tab = tablist(page).getByRole("tab", { name, exact: true });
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

/** The add's request and answer (POST /api/work-items). */
function isAdd(sent: Request): boolean {
  return sent.method() === "POST" && new URL(sent.url()).pathname === "/api/work-items";
}

/** An image upload's answer (POST /api/work-item-images). */
function isUpload(response: Response): boolean {
  const request = response.request();
  return request.method() === "POST" && new URL(request.url()).pathname === "/api/work-item-images";
}

/** Where the drawer draws a tracker's image from: the app's proxy. */
function proxied(url: string): string {
  return `/api/work-item-images/attachment?url=${encodeURIComponent(url)}`;
}

/** The image drawn from `src` and loaded: its own size, so not the broken-image box. */
async function expectLoaded(image: Locator, src: string, size: { width: number; height: number }) {
  await expect(image).toBeVisible();
  await expect(image).toHaveAttribute("src", src);
  await expect
    .poll(() =>
      image.evaluate((element: HTMLImageElement) => ({
        complete: element.complete,
        width: element.naturalWidth,
        height: element.naturalHeight,
      })),
    )
    .toEqual({ complete: true, ...size });
}

/** `text` as a regular expression matching it at the end. */
function endingWith(text: string): RegExp {
  return new RegExp(`${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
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

test("a Webshop task goes with two tags and a git branch, which a toast names", async ({
  page,
  request,
}) => {
  const shop = await customerId(request, WEBSHOP);
  await openPlatform(page, "/next/board", WEBSHOP);

  await addButton(page).click();

  const form = addForm(page);
  await expect(form).toHaveAccessibleName("New User Story");
  await expect(select(form, "Customer")).toHaveValue(String(shop));
  await expect(select(form, "Tracker project")).toHaveValue("Webshop");
  // A closed task under the closed story: on no Board or open tree.
  await select(form, "Work item type").selectOption("Task");
  await expect(form).toHaveAccessibleName("New Task");
  await select(form, "Parent").selectOption({
    label: `User Story #${CLOSED_STORY.id}: ${CLOSED_STORY.title}`,
  });
  await select(form, "State").selectOption("Closed");
  const title = "Time the checkout steps";
  await form.getByRole("textbox", { name: "Title" }).fill(title);

  // Two of the user's tags, the shipped ones, each pressed by a click.
  const tags = form.getByRole("group", { name: "Tags" });
  await expect(tags.getByRole("button")).toHaveText([
    "Bug",
    "Feature",
    "Estimate",
    "Change Request",
    "New",
  ]);
  for (const name of ["Feature", "Bug"]) {
    const chip = tags.getByRole("button", { name, exact: true });
    await expect(chip).toHaveAttribute("aria-pressed", "false");
    await chip.click();
    await expect(chip).toHaveAttribute("aria-pressed", "true");
  }

  // The branch: named after the type and the title, from the base chosen.
  await form.getByRole("checkbox", { name: "Create a git branch too" }).check();
  const branchName = form.getByRole("textbox", { name: "Branch name" });
  const template = "task/{{id}}-time-the-checkout-steps";
  await expect(branchName).toHaveValue(template);
  const base = select(form, "Base branch");
  await expect(base).toHaveValue("main");
  await expect(base.locator("option")).toHaveText(["main", "develop"]);
  await base.selectOption("develop");
  await expect(form).toContainText(
    "Made in webshop, the project's first repository, once the item exists.",
  );

  const sent = page.waitForRequest(isAdd);
  const answered = page.waitForResponse((response) => isAdd(response.request()));
  await form.getByRole("button", { name: "Add", exact: true }).click();

  // The tags as a list, in the tags' order; the branch asked for with the create.
  expect((await sent).postDataJSON()).toMatchObject({
    customer_id: shop,
    project: "Webshop",
    type: "Task",
    title,
    state: "Closed",
    parent: CLOSED_STORY.id,
    tags: ["Bug", "Feature"],
    branch: true,
    branch_name: template,
    branch_source: "develop",
  });
  const response = await answered;
  expect(response.status(), await response.text()).toBe(201);
  const added = (await response.json()) as WorkItemAdded;
  expect(added.warnings).toEqual([]);
  const id = added.id!;
  const branch = `task/${id}-time-the-checkout-steps`;
  await expect(form).toHaveCount(0);
  await expect(notification(page, `Added #${id}: ${title}`)).toBeVisible();
  await expect(notification(page, `Branch ${branch} made in webshop`)).toBeVisible();

  // Made in the tracker: listed in webshop once the sync has brought the task.
  await expect
    .poll(
      async () => {
        const listed = await request.get(`/api/work-items/${shop}/${id}/branches`);
        if (!listed.ok()) return [];
        const { repositories } = (await listed.json()) as WorkItemBranches;
        return repositories.find((repository) => repository.name === "webshop")?.branches ?? [];
      },
      { timeout: SYNC_TIMEOUT },
    )
    .toContain(branch);
});

test("a Demo Helpdesk sub-task's pasted image is staged, then shows in it after the sync", async ({
  page,
  request,
}) => {
  const help = await customerId(request, HELPDESK);
  await openPlatform(page, "/next/board", HELPDESK);

  await addButton(page).click();

  const form = addForm(page);
  await expect(form).toHaveAccessibleName("New Story");
  await expect(select(form, "Customer")).toHaveValue(String(help));
  // A done sub-task under the done story: on no Board or open tree.
  await select(form, "Work item type").selectOption("Sub-task");
  await expect(form).toHaveAccessibleName("New Sub-task");
  await select(form, "Parent").selectOption({
    label: `Story #${DONE_STORY.id}: ${DONE_STORY.title}`,
  });
  // The status is the Helpdesk's column: Status, as the update drawer says.
  await expect(select(form, "State")).toHaveCount(0);
  await select(form, "Status").selectOption("Done");
  // No git branches on a Jira-like tracker.
  await expect(form.getByRole("checkbox", { name: "Create a git branch too" })).toHaveCount(0);

  // Pasted at the end of the text, as a screenshot is: staged, the issue not made yet.
  const box = form.getByRole("textbox", { name: "Description" });
  await box.click();
  await box.press("Control+End");
  const before = await box.inputValue();
  const staging = page.waitForResponse(isUpload);
  await box.evaluate((element, base64) => {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "image.png", { type: "image/png" }));
    element.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
    );
  }, NEW_IMAGE.toString("base64"));
  const staged = await staging;
  expect(staged.status()).toBe(201);
  const query = Object.fromEntries(new URL(staged.request().url()).searchParams);
  expect(query).toMatchObject({ customer_id: String(help), stage: "true" });
  expect(query.item_id).toBeUndefined();
  const { url } = (await staged.json()) as { url: string };
  expect(url).toMatch(STAGED);
  await expect.poll(() => box.inputValue()).toContain(`![image](${url})`);
  expect(await box.inputValue()).toContain(before);

  const title = "Name the product on each tag";
  const id = await addItem(page, form, title);

  // Placed on the issue once it existed: its description holds the tracker's URL.
  let placed = "";
  await expect
    .poll(
      async () => {
        const read = await request.get(`/api/work-items/${help}/${id}`);
        if (!read.ok()) return "";
        const description = ((await read.json()) as WorkItemDetail).description ?? "";
        placed = description.match(PLACED)?.[0] ?? "";
        return description;
      },
      { timeout: SYNC_TIMEOUT },
    )
    .toMatch(PLACED);
  expect(placed).not.toBe("");

  // Its drawer, from the Helpdesk's tree with Closed: the image in the Preview, loaded.
  await openPlatform(page, "/next/board/hierarchy", HELPDESK);
  await hierarchy(page).getByRole("checkbox", { name: "Closed" }).check();
  await row(page, id).getByRole("button", { name: endingWith(title) }).click();
  const opened = page.getByRole("dialog", { name: endingWith(title) });
  await expect(opened).toBeVisible();
  await expect(opened.getByRole("combobox", { name: "Priority" })).toBeEnabled();
  const description = opened.getByRole("textbox", { name: "Description" });
  await expect.poll(() => description.inputValue()).toContain(`![image](${placed})`);
  expect(await description.inputValue()).not.toContain("/staged/");
  await opened
    .getByRole("tablist", { name: "Description" })
    .getByRole("tab", { name: "Preview" })
    .click();
  await expectLoaded(
    opened.locator("[data-preview]").getByRole("img", { name: "image" }),
    proxied(placed),
    NEW_SIZE,
  );

  // Nothing changed: Cancel closes it.
  await opened.getByRole("button", { name: "Cancel" }).click();
  await expect(opened).toHaveCount(0);
});

test.describe("at a phone's width", () => {
  const PHONE = { width: 390, height: 844 };
  test.use({ viewport: PHONE });

  /** Its left and right edges inside the screen's width (scrolled down to or not). */
  async function expectInsideWidth(part: Locator) {
    await expect(part).toBeVisible();
    const box = (await part.boundingBox())!;
    expect(box.x, `${part}`).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, `${part}`).toBeLessThanOrEqual(PHONE.width);
  }

  /**
   * The add form, its choices in: the whole screen once it has slid in from
   * the right, and nothing in it past the screen's right edge, nor anything
   * that scrolls sideways. Then Cancel, nothing changed, closes it.
   */
  async function expectWholeScreen(page: Page, form: Locator) {
    await expect.poll(async () => await form.boundingBox()).toMatchObject({
      x: 0,
      width: PHONE.width,
    });
    const tags = form.getByRole("group", { name: "Tags" }).getByRole("button");
    await expect(tags.first()).toBeVisible();
    const fields = await form.getByRole("combobox").all();
    // Customer, Tracker project, Work item type, Parent, Assigned To, State, Priority at least.
    expect(fields.length).toBeGreaterThanOrEqual(7);
    for (const part of [
      ...fields,
      form.getByRole("textbox", { name: "Title" }),
      ...(await tags.all()),
      form.getByRole("textbox", { name: "Description" }),
      form.getByRole("button", { name: "Insert image" }),
      form.getByRole("button", { name: "Add", exact: true }),
      form.getByRole("button", { name: "Cancel", exact: true }),
    ]) {
      await expectInsideWidth(part);
    }
    // Nothing wider than the screen: neither the drawer's body nor the page scrolls sideways.
    const body = form.locator(".fui-DrawerBody");
    expect(await body.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      PHONE.width,
    );

    await form.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(form).toHaveCount(0);
  }

  test("the add drawer takes the whole screen from each way in", async ({ page, request }) => {
    const shop = await customerId(request, PLATFORM);
    const { id: parent } = ALERT_ISSUE;
    const adds: Request[] = [];
    page.on("request", (sent) => {
      if (isAdd(sent)) adds.push(sent);
    });
    await openPlatform(page, "/next/board");
    const form = addForm(page);

    // The Board's Add work item.
    await expectInsideWidth(addButton(page));
    await addButton(page).click();
    await expect(form).toHaveAccessibleName("New Issue");
    await expectPresets(form, shop, "Issue", "");
    await expectWholeScreen(page, form);

    // A card's ＋, beside the ⋮ in the one column shown (To Do, the first).
    const issue = card(column(page, "To Do"), parent);
    const plus = issue.getByRole("button", { name: `Add Task under #${parent}`, exact: true });
    await plus.scrollIntoViewIfNeeded();
    await expectInsideWidth(plus);
    await plus.click();
    await expect(form).toHaveAccessibleName("New Task");
    await expectPresets(form, shop, "Task", String(parent));
    await expectWholeScreen(page, form);

    // The card's ⋮ menu's Add Task, there for touch.
    const more = issue.getByRole("button", { name: `More for #${parent}`, exact: true });
    await expectInsideWidth(more);
    await more.click();
    const item = page.getByRole("menuitem", { name: "Add Task", exact: true });
    await expectInsideWidth(item);
    await item.click();
    await expect(form).toHaveAccessibleName("New Task");
    await expectPresets(form, shop, "Task", String(parent));
    await expectWholeScreen(page, form);

    // Nothing was added.
    expect(adds).toEqual([]);
  });
});
