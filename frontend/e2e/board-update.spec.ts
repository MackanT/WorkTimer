/**
 * The update drawer at /next/board (spec next-ui-build-7 D13; ticket 17), on
 * the seed's Demo trackers: a story in Active's Done half whose priority
 * changes and which stays in the Done half; an assignee cleared; a
 * description emptied, previewed and written again; the story that refuses
 * every move (#107), whose priority saves while its column does not, after
 * which only the column is left to send (ticket 30); Esc with changes asking
 * before Discard; Open in Demo's link to demo.invalid; the Helpdesk's
 * Jira-like fields; a tree row opening its item; and at a phone's width the
 * drawer on the whole screen, its description box across it (spec
 * next-ui-build-8 D14, ticket 10).
 *
 * The specs share one seeded database and one Demo tracker, so each test that
 * saves puts its item back as it was, in a `finally` through the API (PATCH,
 * as the drawer sends it) whatever happened in between. The assignee goes
 * back through the API alone: the e2e user has no contacts list, so once
 * unassigned the drawer offers Unassigned only (the template's "unassigned"
 * is left out on purpose, ticket 11).
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { noUpdateBadge } from "./global-setup";

type BoardTabs = components["schemas"]["BoardTabs"];
type UpdateWorkItem = components["schemas"]["UpdateWorkItem"];
type WorkItemDetail = components["schemas"]["WorkItemDetail"];

const HELPDESK = "Demo Helpdesk";
/** The Helpdesk's story in In Review (src/trackers/demo.py). */
const HELPDESK_STORY = {
  id: 102,
  title: "HELP-119 Reset a password without calling support",
};
const WEBSHOP = "Demo Webshop · Webshop";

/** How long the trackers may take to connect and finish a sync. */
const SYNC_TIMEOUT = 45_000;

/** The Demo tracker's items as the tests use them (src/trackers/demo.py). */
const DONE_HALF_STORY = {
  id: 113,
  title: "Suggest products while typing",
  priority: 2,
};
const ASSIGNED_STORY = {
  id: 103,
  title: "Show the order summary beside the payment form",
};
const NEW_STORY = { id: 106, title: "Save the delivery address for next time" };
/** Webshop's story that refuses every move and every state change (the Demo's REFUSED_ID). */
const REFUSED_STORY = {
  id: 107,
  title: "Check postal codes while typing",
  priority: 2,
  column: "Resolved",
};
/** What the Demo answers then, in Azure's words (src/trackers/demo.py). */
const REFUSED_MESSAGE = "The field Acceptance Criteria must have a value.";
/** The Demo's descriptions: "<title>. A made-up work item of the Demo tracker." */
const NEW_STORY_DESCRIPTION = `${NEW_STORY.title}. A made-up work item of the Demo tracker.`;

test.beforeEach(async ({ page }) => {
  await noUpdateBadge(page);
});

/** The Board, its tabs shown (the trackers connected and the first sync done). */
async function openBoard(page: Page, tabName = WEBSHOP) {
  await page.goto("/next/board");
  await expect(page.getByRole("heading", { level: 1, name: "Board" })).toBeVisible();
  const tabs = page.getByRole("tablist", { name: "Board" });
  await expect(tabs).toBeVisible({ timeout: SYNC_TIMEOUT });
  const tab = tabs.getByRole("tab", { name: tabName, exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
}

function board(page: Page) {
  return page.getByRole("region", { name: "Board", exact: true });
}

/** A card, by its id ("#103 Show the order…"). */
function card(page: Page, id: number) {
  return board(page).getByRole("article", { name: new RegExp(`^#${id} `) });
}

/** The update drawer of the item titled `title`. */
function drawer(page: Page, title: string) {
  return page.getByRole("dialog", { name: title, exact: true });
}

/** Opens a card's drawer from its title. */
async function openCard(page: Page, id: number, title: string): Promise<Locator> {
  await card(page, id).getByRole("button", { name: title, exact: true }).click();
  const opened = drawer(page, title);
  await expect(opened).toBeVisible();
  // Loaded: its fields are there and take changes.
  await expect(opened.getByRole("combobox", { name: "Priority" })).toBeEnabled();
  return opened;
}

function footer(opened: Locator) {
  return opened.locator(".fui-DrawerFooter");
}

/** A notification (the shell's toasts are list items named by their text). */
function notification(page: Page, text: string) {
  return page.getByRole("listitem", { name: text });
}

/**
 * A card behind the open drawer: the drawer is modal, so the page behind it is
 * hidden from the accessibility tree meanwhile.
 */
function cardBehind(page: Page, id: number) {
  return page
    .getByRole("region", { name: "Board", exact: true, includeHidden: true })
    .getByRole("article", { name: new RegExp(`^#${id} `), includeHidden: true });
}

/** A customer's key, by its tab (GET /api/board). */
async function customerId(request: APIRequestContext, tab: string): Promise<number> {
  return (await boardTab(request, tab)).customer_id;
}

/** GET /api/board's tab `tab`, once the trackers have connected and synced. */
async function boardTab(
  request: APIRequestContext,
  tab: string,
): Promise<BoardTabs["tabs"][number]> {
  let found: BoardTabs["tabs"][number] | undefined;
  // The tabs come once the trackers have connected and synced: waited for.
  await expect
    .poll(
      async () => {
        const response = await request.get("/api/board");
        expect(response.ok()).toBe(true);
        found = ((await response.json()) as BoardTabs).tabs.find((each) => each.key === tab);
        return found !== undefined;
      },
      { timeout: SYNC_TIMEOUT },
    )
    .toBe(true);
  return found!;
}

async function detailOf(
  request: APIRequestContext,
  customer: number,
  id: number,
): Promise<WorkItemDetail> {
  const response = await request.get(`/api/work-items/${customer}/${id}`);
  expect(response.ok()).toBe(true);
  return (await response.json()) as WorkItemDetail;
}

/** Puts an item's fields back through the API, as the drawer sends them. */
async function putBack(
  request: APIRequestContext,
  customer: number,
  id: number,
  fields: UpdateWorkItem,
) {
  const response = await request.patch(`/api/work-items/${customer}/${id}`, {
    data: fields,
  });
  expect(response.ok(), await response.text()).toBe(true);
}

test("a Done-half story keeps its Done half when only its priority changes", async ({
  page,
  request,
}) => {
  const shop = await customerId(request, WEBSHOP);
  const { id, title, priority } = DONE_HALF_STORY;
  try {
    await openBoard(page);
    await expect(card(page, id).getByText("✓ Done")).toBeVisible();

    const opened = await openCard(page, id, title);
    await expect(opened.getByText(`#${id} · User Story`)).toBeVisible();
    await expect(opened.getByRole("img", { name: "Priority: High" })).toBeVisible();
    await expect(opened.getByText(WEBSHOP, { exact: true })).toBeVisible();
    await expect(opened.getByRole("combobox", { name: "Board column" })).toHaveValue("Active");
    await expect(
      opened.getByText("In the Done half of Active. It stays there unless you change the column."),
    ).toBeVisible();
    await expect(footer(opened)).toContainText("No changes yet.");
    await expect(opened.getByRole("button", { name: "Update" })).toBeDisabled();

    await opened.getByRole("combobox", { name: "Priority" }).selectOption("3");
    await expect(footer(opened)).toContainText("Update sends only: Priority.");
    await opened.getByRole("button", { name: "Update" }).click();

    await expect(opened).toHaveCount(0);
    await expect(notification(page, `#${id} updated: Priority`)).toBeVisible();
    // Still in Active's Done half, now Medium.
    await expect(card(page, id).getByRole("img", { name: "Priority: Medium" })).toBeVisible();
    await expect(card(page, id).getByText("✓ Done")).toBeVisible();
    await expect(
      board(page)
        .getByRole("region", { name: "Active", exact: true })
        .getByRole("article", {
          name: new RegExp(`^#${id} `),
        }),
    ).toBeVisible();
    const saved = await detailOf(request, shop, id);
    expect([saved.priority, saved.column, saved.done_half]).toEqual([3, "Active", true]);

    // Back to High through the drawer.
    const again = await openCard(page, id, title);
    await expect(again.getByRole("combobox", { name: "Priority" })).toHaveValue("3");
    await again.getByRole("combobox", { name: "Priority" }).selectOption("2");
    await again.getByRole("button", { name: "Update" }).click();
    await expect(again).toHaveCount(0);
    await expect(card(page, id).getByRole("img", { name: "Priority: High" })).toBeVisible();
    await expect(card(page, id).getByText("✓ Done")).toBeVisible();
  } finally {
    await putBack(request, shop, id, { priority });
  }
});

test("an assignee cleared with Unassigned", async ({ page, request }) => {
  const shop = await customerId(request, WEBSHOP);
  const { id, title } = ASSIGNED_STORY;
  const before = await detailOf(request, shop, id);
  expect(before.assignee).toBe("Alex Demo");
  try {
    await openBoard(page);
    await expect(card(page, id).getByText("Alex Demo")).toBeVisible();

    const opened = await openCard(page, id, title);
    const assignee = opened.getByRole("combobox", { name: "Assigned To" });
    await expect(assignee).toHaveValue("Alex Demo");
    // Unassigned, then the current one; the template's own "unassigned" is not offered.
    await expect(assignee.locator("option")).toHaveText(["Unassigned", "Alex Demo"]);
    await assignee.selectOption({ label: "Unassigned" });
    await expect(footer(opened)).toContainText("Update sends only: Assigned To.");
    await opened.getByRole("button", { name: "Update" }).click();

    await expect(opened).toHaveCount(0);
    await expect(notification(page, `#${id} updated: Assigned To`)).toBeVisible();
    await expect(card(page, id).getByText("Unassigned")).toBeVisible();
    expect((await detailOf(request, shop, id)).assignee).toBeNull();

    const again = await openCard(page, id, title);
    await expect(again.getByRole("combobox", { name: "Assigned To" })).toHaveValue("");
    await again.getByRole("button", { name: "Cancel" }).click();
    await expect(again).toHaveCount(0);
  } finally {
    // Assigned back: without a contacts list, only the API can name Alex Demo again.
    await putBack(request, shop, id, { assignee: "Alex Demo" });
  }
  await page.reload();
  await expect(card(page, id).getByText("Alex Demo")).toBeVisible({
    timeout: SYNC_TIMEOUT,
  });
});

test("a description emptied, previewed, and written again", async ({ page, request }) => {
  const shop = await customerId(request, WEBSHOP);
  const { id, title } = NEW_STORY;
  expect((await detailOf(request, shop, id)).description).toBe(NEW_STORY_DESCRIPTION);
  try {
    await openBoard(page);
    const opened = await openCard(page, id, title);
    const tabs = opened.getByRole("tablist", { name: "Description" });
    const text = opened.getByRole("textbox", { name: "Description" });
    await expect(tabs.getByRole("tab", { name: "Write" })).toHaveAttribute("aria-selected", "true");
    await expect(text).toHaveValue(NEW_STORY_DESCRIPTION);
    // The box spans its panel, as Preview does, less its own border and padding
    // (ticket 34: unstretched, it was 199 px wide in the 640 px drawer).
    const panel = await opened.getByRole("tabpanel", { name: "Write" }).boundingBox();
    const box = await text.boundingBox();
    expect(panel!.width - box!.width).toBeGreaterThanOrEqual(0);
    expect(panel!.width - box!.width).toBeLessThanOrEqual(8);

    await text.fill("");
    await expect(footer(opened)).toContainText("Update sends only: Description.");
    await tabs.getByRole("tab", { name: "Preview" }).click();
    await expect(opened.getByText("No description.")).toBeVisible();
    await opened.getByRole("button", { name: "Update" }).click();

    await expect(opened).toHaveCount(0);
    await expect(notification(page, `#${id} updated: Description`)).toBeVisible();
    expect((await detailOf(request, shop, id)).description).toBe("");

    // Written again, with Markdown the preview draws.
    const again = await openCard(page, id, title);
    const textAgain = again.getByRole("textbox", { name: "Description" });
    await expect(textAgain).toHaveValue("");
    const tabsAgain = again.getByRole("tablist", { name: "Description" });
    await textAgain.fill(`**${NEW_STORY.title}**`);
    await tabsAgain.getByRole("tab", { name: "Preview" }).click();
    await expect(again.locator("[data-preview] strong")).toHaveText(NEW_STORY.title);
    await tabsAgain.getByRole("tab", { name: "Write" }).click();
    await textAgain.fill(NEW_STORY_DESCRIPTION);
    await again.getByRole("button", { name: "Update" }).click();
    await expect(again).toHaveCount(0);
    expect((await detailOf(request, shop, id)).description).toBe(NEW_STORY_DESCRIPTION);
  } finally {
    await putBack(request, shop, id, { description: NEW_STORY_DESCRIPTION });
  }
});

test("the priority saved and the column refused: only the column is left to send", async ({
  page,
  request,
}) => {
  const { customer_id: shop, tracker } = await boardTab(request, WEBSHOP);
  const { id, title, priority, column } = REFUSED_STORY;
  const refusal = `${tracker} says “${REFUSED_MESSAGE}”`;
  try {
    await openBoard(page);
    await expect(card(page, id).getByRole("img", { name: "Priority: High" })).toBeVisible();

    const opened = await openCard(page, id, title);
    await opened.getByRole("combobox", { name: "Priority" }).selectOption("4");
    await opened.getByRole("combobox", { name: "Board column" }).selectOption("Active");
    await expect(footer(opened)).toContainText("Update sends only: Board column, Priority.");
    await opened.getByRole("button", { name: "Update" }).click();

    // The fields saved first, then the move was refused: the drawer stays, saying both.
    await expect(
      opened.getByText(`Saved Priority, but #${id} was not moved to Active: ${refusal}`),
    ).toBeVisible();
    // The item loaded again: the priority is its own now, the column the one change left.
    await expect(footer(opened)).toContainText("Update sends only: Board column.");
    await expect(footer(opened)).not.toContainText("Priority");
    await expect(opened.getByRole("combobox", { name: "Priority" })).toHaveValue("4");
    await expect(opened.getByRole("img", { name: "Priority: Low" })).toBeVisible();
    await expect(opened.getByRole("combobox", { name: "Board column" })).toHaveValue("Active");
    // The board loaded again behind the drawer: the card is Low, still in its column.
    await expect(
      cardBehind(page, id).getByRole("img", { name: "Priority: Low", includeHidden: true }),
    ).toBeVisible();
    const saved = await detailOf(request, shop, id);
    expect([saved.priority, saved.column]).toEqual([4, column]);

    // The next Update sends the column alone, refused again.
    const update = opened.getByRole("button", { name: "Update" });
    await expect(update).toBeEnabled();
    const [sent] = await Promise.all([
      page.waitForRequest(
        (each) => each.method() === "PATCH" && each.url().endsWith(`/api/work-items/${shop}/${id}`),
      ),
      update.click(),
    ]);
    expect(sent.postDataJSON()).toEqual({ column: "Active" });
    await expect(opened.getByText(refusal, { exact: true })).toBeVisible();
    await expect(footer(opened)).toContainText("Update sends only: Board column.");

    // The column is still unsaved: Cancel asks, and Discard closes.
    await opened.getByRole("button", { name: "Cancel" }).click();
    await opened
      .getByRole("alertdialog", { name: "Discard unsaved changes?" })
      .getByRole("button", { name: "Discard" })
      .click();
    await expect(opened).toHaveCount(0);
    await expect(card(page, id).getByRole("img", { name: "Priority: Low" })).toBeVisible();
    expect((await detailOf(request, shop, id)).column).toBe(column);
  } finally {
    // Back to High; its column never moved.
    await putBack(request, shop, id, { priority });
  }
});

test("Esc with changes asks first, and Discard closes without saving", async ({
  page,
  request,
}) => {
  const shop = await customerId(request, WEBSHOP);
  const { id, title } = NEW_STORY;
  const before = await detailOf(request, shop, id);
  await openBoard(page);

  const opened = await openCard(page, id, title);
  await opened.getByRole("combobox", { name: "Priority" }).selectOption("1");
  await page.keyboard.press("Escape");

  // Still open, asking.
  await expect(opened).toBeVisible();
  const question = opened.getByRole("alertdialog", {
    name: "Discard unsaved changes?",
  });
  await expect(question).toBeVisible();
  await expect(question).toContainText("Your changes to this work item aren’t saved.");
  await question.getByRole("button", { name: "Discard" }).click();

  await expect(opened).toHaveCount(0);
  const after = await detailOf(request, shop, id);
  expect(after.priority).toBe(before.priority);

  // Without changes, Esc closes at once.
  const plain = await openCard(page, id, title);
  await page.keyboard.press("Escape");
  await expect(plain).toHaveCount(0);
});

test("Open in Demo goes to the item's page at demo.invalid, in a new tab", async ({
  page,
  context,
  request,
}) => {
  const shop = await customerId(request, WEBSHOP);
  const { id, title } = ASSIGNED_STORY;
  const route = `/api/work-items/${shop}/${id}/open`;
  const address = `https://demo.invalid/Webshop/_workitems/edit/${id}`;
  await openBoard(page);

  const opened = await openCard(page, id, title);
  const link = opened.getByRole("link", { name: "Open in Demo" });
  await expect(link).toHaveAttribute("href", route);
  await expect(link).toHaveAttribute("target", "_blank");
  // The new tab follows the open route's redirect to the item's page. demo.invalid
  // never answers (and context.route does not catch a redirect the app served), so
  // the tab's request for it is what is checked.
  const [tab, sent] = await Promise.all([
    context.waitForEvent("page"),
    context.waitForEvent("request", (each) => each.url() === address),
    link.click(),
  ]);
  expect(sent.redirectedFrom()?.url()).toMatch(new RegExp(`${route}$`));
  await tab.close();
  await expect(opened).toBeVisible();
});

test("the Helpdesk's item has Jira's fields: Status, no board column", async ({ page }) => {
  await openBoard(page, HELPDESK);

  const { id, title } = HELPDESK_STORY;
  const opened = await openCard(page, id, title);
  await expect(opened.getByText(`#${id} · Story`)).toBeVisible();
  await expect(opened.getByRole("combobox", { name: "Status" })).toHaveValue("In Review");
  await expect(opened.getByRole("combobox", { name: "Board column" })).toHaveCount(0);
  await expect(opened.getByRole("combobox", { name: "State" })).toHaveCount(0);
  await expect(opened.getByRole("link", { name: "Open in Demo" })).toBeVisible();
  await opened.getByRole("button", { name: "Cancel" }).click();
  await expect(opened).toHaveCount(0);
});

test("a tree row's title opens its item", async ({ page }) => {
  await page.goto("/next/board/hierarchy");
  const tabs = page.getByRole("tablist", { name: "Board" });
  await expect(tabs).toBeVisible({ timeout: SYNC_TIMEOUT });
  await tabs.getByRole("tab", { name: WEBSHOP, exact: true }).click();
  const tree = page.getByRole("region", { name: "Hierarchy", exact: true });
  const row = tree.locator('[data-item="102"]');
  await expect(row).toBeVisible();

  await row.getByRole("button").last().click();

  const opened = drawer(page, "One-page checkout");
  await expect(opened).toBeVisible();
  await expect(opened.getByText("#102 · Feature")).toBeVisible();
  await expect(opened.getByRole("combobox", { name: "State" })).toBeEnabled();
  await opened.getByRole("button", { name: "Cancel" }).click();
  await expect(opened).toHaveCount(0);
  await expect(page).toHaveURL(/\/next\/board\/hierarchy$/);
});

test.describe("at a phone's width", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the drawer takes the whole screen", async ({ page }) => {
    await openBoard(page, HELPDESK);
    const chips = board(page).getByRole("group", { name: "Columns" });
    await chips.getByRole("button", { name: /^In Review \d+$/ }).click();

    const opened = await openCard(page, HELPDESK_STORY.id, HELPDESK_STORY.title);
    // Once it has slid in from the right: the whole width.
    await expect.poll(async () => await opened.boundingBox()).toMatchObject({ x: 0, width: 390 });
    // Its fields one above the other, nothing wider than the screen.
    const [status, assignee] = [
      await opened.getByRole("combobox", { name: "Status" }).boundingBox(),
      await opened.getByRole("combobox", { name: "Assigned To" }).boundingBox(),
    ];
    expect(assignee!.y).toBeGreaterThan(status!.y);
    // The description's Write box spans the drawer: its panel the body's whole
    // width inside its padding, the box the panel's less its own border and
    // padding (as on a desktop, ticket 34), Insert image and the tabs beside it.
    const content = await opened.locator(".fui-DrawerBody").evaluate((body) => {
      const style = getComputedStyle(body);
      const left = body.getBoundingClientRect().left + body.clientLeft;
      const [padLeft, padRight] = [parseFloat(style.paddingLeft), parseFloat(style.paddingRight)];
      return { x: left + padLeft, width: body.clientWidth - padLeft - padRight };
    });
    expect(content.width).toBeGreaterThan(300);
    const panel = (await opened.getByRole("tabpanel", { name: "Write" }).boundingBox())!;
    const box = (await opened.getByRole("textbox", { name: "Description" }).boundingBox())!;
    expect(Math.abs(panel.x - content.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(panel.width - content.width)).toBeLessThanOrEqual(1);
    expect(panel.width - box.width).toBeGreaterThanOrEqual(0);
    expect(panel.width - box.width).toBeLessThanOrEqual(8);
    await expect(opened.getByRole("button", { name: "Insert image" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    await opened.getByRole("button", { name: "Cancel" }).click();
    await expect(opened).toHaveCount(0);
  });
});
