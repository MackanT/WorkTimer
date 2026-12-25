/**
 * The Board's columns, cards and Done zone at /next/board (spec
 * next-ui-build-7 D10; ticket 14), on the seed's Demo trackers: Webshop's User
 * Stories, with Agile's Active split and its two Done-half stories marked
 * "✓ Done", a card's parent, assignee, children and its menu's Open in Demo;
 * the Helpdesk's statuses as its columns; the combined board with a #101 under
 * each customer; the Done zone's "Recently completed", each row ending with
 * when its item changed; and at a phone's width one column at a time, chosen
 * by its chip.
 *
 * The specs share one seeded database. Nothing here changes it: it only reads
 * the board, and its choices live in this test's browser (each test starts
 * with none, on the first tab). That a title, a child or a popup row opens
 * its item is Vitest's (Card.test.tsx, DoneZone.test.tsx): ticket 17 wires it
 * to the update drawer.
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { noUpdateBadge } from "./global-setup";

type BoardTabs = components["schemas"]["BoardTabs"];

const HELPDESK = "Demo Helpdesk";
const WEBSHOP = "Demo Webshop · Webshop";

/** The seed's colours (scripts/seed_demo.py), as the browser computes them. */
const HELPDESK_DOT = "rgb(167, 139, 250)"; // #a78bfa
const WEBSHOP_DOT = "rgb(163, 230, 53)"; // #a3e635

/** How long the trackers may take to connect and finish a sync. */
const SYNC_TIMEOUT = 45_000;

test.beforeEach(async ({ page }) => {
  await noUpdateBadge(page);
});

/** The Board, its tabs shown (the trackers connected and the first sync done). */
async function openBoard(page: Page) {
  await page.goto("/next/board");
  await expect(page.getByRole("heading", { level: 1, name: "Board" })).toBeVisible();
  await expect(page.getByRole("tablist", { name: "Board" })).toBeVisible({
    timeout: SYNC_TIMEOUT,
  });
}

async function chooseTab(page: Page, name: string) {
  const tab = page.getByRole("tablist", { name: "Board" }).getByRole("tab", { name, exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
}

function board(page: Page) {
  return page.getByRole("region", { name: "Board", exact: true });
}

/** A column, or the Done zone: a section named by its column. */
function column(page: Page, name: string) {
  return board(page).getByRole("region", { name, exact: true });
}

/** The columns' headings, in order. */
function columnNames(page: Page) {
  return board(page).getByRole("heading", { level: 2 });
}

/** A card, by its id and the start of its title ("#103 Show the order…"). */
function card(within: Locator, id: number, title = "") {
  return within.getByRole("article", { name: new RegExp(`^#${id} ${title}`) });
}

/** A customer's key (GET /api/board), for the item's Open in link. */
async function customerId(request: APIRequestContext, tab: string): Promise<number> {
  const response = await request.get("/api/board");
  expect(response.ok()).toBe(true);
  const found = ((await response.json()) as BoardTabs).tabs.find((each) => each.key === tab);
  expect(found).toBeDefined();
  return found!.customer_id;
}

test("Webshop's User Stories: Active split, its Done half marked ✓ Done", async ({
  page,
  request,
}) => {
  await openBoard(page);
  await chooseTab(page, WEBSHOP);

  await expect(columnNames(page)).toHaveText(["New", "Active", "Resolved"]);
  const active = column(page, "Active");
  await expect(active.getByText("Doing · Done")).toBeVisible();
  await expect(column(page, "New").getByText("Doing · Done")).toHaveCount(0);
  await expect(active.getByRole("article")).toHaveCount(3);
  for (const id of [109, 113]) {
    await expect(card(active, id).getByText("✓ Done")).toBeVisible();
  }
  const story = card(active, 103, "Show the order summary");
  await expect(story.getByText("✓ Done")).toHaveCount(0);

  // A card: its priority, parent and assignee; a card without one says Unassigned.
  await expect(story.getByRole("img", { name: "Priority: High" })).toBeVisible();
  await expect(story.getByText("Feature #102 – One-page checkout")).toBeVisible();
  await expect(story.getByText("Alex Demo")).toBeVisible();
  await expect(story).toHaveCSS("border-left-color", WEBSHOP_DOT);
  await expect(card(column(page, "New"), 106).getByText("Unassigned")).toBeVisible();

  // Its open tasks unfold under the children line.
  const tasks = story.getByRole("button", { name: "2 Tasks" });
  await expect(tasks).toHaveAttribute("aria-expanded", "false");
  await tasks.click();
  await expect(tasks).toHaveAttribute("aria-expanded", "true");
  await expect(story.getByRole("listitem")).toHaveText([
    /#104\s*Build the summary component\s*Active/,
    /#105\s*Write tests for the summary\s*New/,
  ]);

  // The ⋮ menu's Open in Demo: the open route, in a new tab.
  await story.getByRole("button", { name: "More for #103" }).click();
  const open = page.getByRole("menuitem", { name: "Open in Demo" });
  await expect(open).toHaveAttribute(
    "href",
    `/api/work-items/${await customerId(request, WEBSHOP)}/103/open`,
  );
  await expect(open).toHaveAttribute("target", "_blank");
  await page.keyboard.press("Escape");
  await expect(open).toHaveCount(0);

  // The Done zone at their right: Closed's two stories.
  const done = column(page, "Done");
  await expect(done.getByRole("button", { name: "Done 2" })).toBeVisible();
  const [area, zone] = [await board(page).boundingBox(), await done.boundingBox()];
  expect(Math.abs(zone!.x + zone!.width - (area!.x + area!.width))).toBeLessThan(2);
});

test("the Helpdesk's statuses are its columns", async ({ page }) => {
  await openBoard(page);
  await chooseTab(page, HELPDESK);

  await expect(columnNames(page)).toHaveText(["To Do", "In Progress", "In Review"]);
  await expect(board(page).getByText("Doing · Done")).toHaveCount(0);
  await expect(column(page, "To Do").getByRole("article")).toHaveCount(2);
  const review = card(column(page, "In Review"), 102, "HELP-119 Reset a password");
  await expect(review).toBeVisible();
  await expect(review.getByText("Epic #101 – HELP-118 Customer portal")).toBeVisible();
  await expect(review.getByRole("button", { name: "1 Sub-task" })).toBeVisible();
  await expect(review).toHaveCSS("border-left-color", HELPDESK_DOT);
  await expect(column(page, "Done").getByRole("button", { name: "Done 2" })).toBeVisible();
});

test("the combined board has a #101 under each customer", async ({ page }) => {
  await openBoard(page);
  await page.getByRole("checkbox", { name: "Combined" }).check();
  const levels = page.getByRole("group", { name: "Level", exact: true });
  await levels.getByRole("button", { name: "Epics" }).click();
  await page.getByRole("searchbox", { name: "Search the board" }).fill("#101");

  await expect(columnNames(page)).toHaveText(["To do", "In progress"]);
  const doing = column(page, "In progress");
  await expect(doing.getByRole("article")).toHaveCount(2);
  const shop = card(doing, 101, "Checkout redesign");
  const help = card(doing, 101, "HELP-118 Customer portal");
  await expect(shop.getByText("Demo Webshop · Webshop · Epic")).toBeVisible();
  await expect(help.getByText("Demo Helpdesk · Epic")).toBeVisible();
  await expect(shop.locator("[data-dot]")).toHaveCSS("background-color", WEBSHOP_DOT);
  await expect(help.locator("[data-dot]")).toHaveCSS("background-color", HELPDESK_DOT);
  await expect(column(page, "To do").getByText("Nothing here matches the search")).toBeVisible();
});

test("the Done zone opens the recently completed, newest first", async ({ page }) => {
  await openBoard(page);
  await chooseTab(page, WEBSHOP);

  await column(page, "Done").getByRole("button", { name: "Done 2" }).click();

  const popup = page.getByRole("dialog", { name: "Recently completed" });
  await expect(popup).toBeVisible();
  await expect(popup.getByText("Demo Webshop · Webshop · User Story")).toBeVisible();
  // Each row ends with when it changed: the seed's 6 Nov and 29 Oct, in the user's zone
  // (Stockholm, the seed's).
  await expect(popup.getByRole("listitem")).toHaveText([
    /#110\s*Remember the last payment method\s*6 Nov 2026$/,
    /#117\s*Load product images on scroll\s*29 Oct 2026$/,
  ]);
  await expect(popup.getByRole("listitem").first().locator("time")).toHaveAttribute(
    "datetime",
    "2026-11-06T17:50:00+01:00",
  );
  await popup.getByRole("button", { name: "Close" }).click();
  await expect(popup).toHaveCount(0);

  // Escape closes it too.
  await column(page, "Done").getByRole("button", { name: "Done 2" }).click();
  await expect(popup).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(popup).toHaveCount(0);
});

test.describe("at a phone's width", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  function chips(page: Page) {
    return board(page).getByRole("group", { name: "Columns" }).getByRole("button");
  }

  function chip(page: Page, name: string) {
    return board(page)
      .getByRole("group", { name: "Columns" })
      .getByRole("button", { name: new RegExp(`^${name} \\d+$`) });
  }

  test("one column at a time, chosen by its chip, the Done zone the last", async ({ page }) => {
    await openBoard(page);

    // The first tab, the Helpdesk's stories.
    await expect(chips(page)).toHaveText(["To Do 2", "In Progress 1", "In Review 1", "Done 2"]);
    await expect(chip(page, "To Do")).toHaveAttribute("aria-pressed", "true");
    await expect(columnNames(page)).toHaveText(["To Do"]);
    await expect(column(page, "Done")).toHaveCount(0);

    await chip(page, "In Review").click();

    await expect(chip(page, "In Review")).toHaveAttribute("aria-pressed", "true");
    await expect(columnNames(page)).toHaveText(["In Review"]);
    const review = column(page, "In Review");
    await expect(card(review, 102)).toBeVisible();
    const box = await review.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);

    await chip(page, "Done").click();

    await expect(columnNames(page)).toHaveCount(0);
    await expect(column(page, "Done").getByRole("button", { name: "Done 2" })).toBeVisible();

    // Nothing wider than the screen.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );

    // The chip chosen is not remembered.
    await page.reload();
    await expect(chip(page, "To Do")).toHaveAttribute("aria-pressed", "true", {
      timeout: SYNC_TIMEOUT,
    });
  });
});
