/**
 * Moving the Board's cards at /next/board (spec next-ui-build-7 D11; ticket
 * 15), on the seed's Demo trackers: a Webshop story dragged to another column
 * and moved back with Move to…; the refused User Story (#107), which stays
 * with the tracker's message; the Helpdesk's In Review story (#102) to To Do
 * with the keyboard, refused with the statuses its workflow allows; a drop on
 * the Done zone; and at a phone's width a long-press drag onto a column's chip
 * and Move to… back.
 *
 * The specs share one seeded database and one Demo tracker in the app's
 * memory, so each test puts what it moved back, through the page as a user
 * would. Should a test fail half-way, its afterEach moves the items it named
 * back anyway (POST …/move to where the seed has them, which changes nothing
 * for an item there already). Nothing moves #109 or #113, whose Done half no
 * move could give back.
 */
import {
  expect,
  test,
  type APIRequestContext,
  type CDPSession,
  type Locator,
  type Page,
} from "@playwright/test";
import type { components } from "../src/api/schema";
import { noUpdateBadge } from "./global-setup";

type BoardTabs = components["schemas"]["BoardTabs"];
type BoardTab = components["schemas"]["BoardTab"];

const HELPDESK = "Demo Helpdesk";
const WEBSHOP = "Demo Webshop · Webshop";

/** The Demo's refusals (src/trackers/demo.py), in the tracker's words. */
const REFUSED_MESSAGE = "The field Acceptance Criteria must have a value.";
const HELPDESK_REFUSAL =
  "The workflow allows no move from 'In Review' to 'To Do' (allowed: Done, In Progress)";

/** How long the trackers may take to connect and finish a sync. */
const SYNC_TIMEOUT = 45_000;

/** An item a test moves, and the column the seed has it in. */
interface Seeded {
  tab: string;
  id: number;
  column: string;
}

/** What this test moves: put back afterwards, whatever happened. */
let toPutBack: Seeded[] = [];

test.beforeEach(async ({ page }) => {
  toPutBack = [];
  await noUpdateBadge(page);
});

test.afterEach(async ({ request }) => {
  for (const item of toPutBack) await putBack(request, item);
});

/** GET /api/board's tab `key`. */
async function boardTab(request: APIRequestContext, key: string): Promise<BoardTab> {
  const response = await request.get("/api/board");
  expect(response.ok()).toBe(true);
  const found = ((await response.json()) as BoardTabs).tabs.find((each) => each.key === key);
  expect(found).toBeDefined();
  return found!;
}

/** The item back in its seeded column (a move to where it is changes nothing). */
async function putBack(request: APIRequestContext, { tab, id, column }: Seeded) {
  const { customer_id } = await boardTab(request, tab);
  const response = await request.post(`/api/work-items/${customer_id}/${id}/move`, {
    data: { column },
  });
  expect(response.ok(), `#${id} back in ${column}: ${await response.text()}`).toBe(true);
}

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

/** A card, by its id ("#106 …"). */
function card(within: Locator, id: number) {
  return within.getByRole("article", { name: new RegExp(`^#${id} `) });
}

/** A notification (the shell's toasts are list items named by their text). */
function notification(page: Page, text: string) {
  return page.getByRole("listitem", { name: text });
}

/** What the drag says to a screen reader (dnd-kit's live region): its last line. */
function announced(page: Page, text: string | RegExp) {
  return page.getByText(text, { exact: true });
}

/**
 * The drag of `id` has started from `column`: the live region says it picked
 * the card up, or already where it is over (its own column, at once).
 */
function pickedUp(page: Page, id: number, column: string) {
  return announced(
    page,
    new RegExp(`^(Picked up #${id}, in|#${id} is over) the ${column} column\\.$`),
  );
}

/**
 * Waits until a keyboard drag of `id`, picked up in `column`, takes its next
 * key: the card is over its own column, and the keyboard sensor listens.
 *
 * Why it waits: @dnd-kit's KeyboardSensor adds its keydown listener in a
 * `setTimeout` after Space picked the card up (KeyboardSensor.attach() in
 * node_modules/@dnd-kit/core), and its ← / → find the next column only once the
 * columns are measured, which the "is over" announcement shows. Chrome can run a
 * key before a timer that waits, so under load the first ← was lost and the
 * drag never moved. A timer set in the page now runs after the sensor's
 * (timers of one delay run in the order they were set), so once it has run the
 * sensor listens, and each key is pressed once: never twice into a move.
 */
async function keyboardDragListens(page: Page, id: number, column: string) {
  await expect(announced(page, `#${id} is over the ${column} column.`)).toBeAttached();
  await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve)));
}

/** The card's ⋮ menu's Move to… `name`. */
async function moveTo(page: Page, item: Locator, id: number, name: string) {
  await item.getByRole("button", { name: `More for #${id}` }).click();
  const group = page.getByRole("group", { name: /^move to$/i });
  await group.getByRole("menuitem", { name, exact: true }).click();
}

/** The middle of an element, where a pointer goes. */
async function middle(element: Locator, dy?: number) {
  const box = (await element.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + (dy ?? box.height / 2) };
}

/**
 * Drags `item` with the mouse onto `target`, past the few pixels a drag needs,
 * and `whileOver` before letting go.
 */
async function drag(page: Page, item: Locator, target: Locator, whileOver?: () => Promise<void>) {
  const from = await middle(item, 14);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 12, from.y + 12, { steps: 3 });
  const to = await middle(target, 40);
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await whileOver?.();
  await page.mouse.up();
}

/** The accent's outline while a card is over a column; none otherwise. */
const NO_OUTLINE = "rgba(0, 0, 0, 0)";

test("a Webshop card dragged to another column, and moved back with Move to…", async ({ page }) => {
  toPutBack.push({ tab: WEBSHOP, id: 106, column: "New" });
  await openBoard(page);
  await chooseTab(page, WEBSHOP);
  const active = column(page, "Active");
  await expect(active.getByRole("article")).toHaveCount(3);
  await expect(active).toHaveCSS("border-top-color", NO_OUTLINE);

  await drag(page, card(column(page, "New"), 106), active, async () => {
    // The column it is over gets the dashed outline, its own none.
    await expect(active).not.toHaveCSS("border-top-color", NO_OUTLINE);
    await expect(active).toHaveCSS("border-top-style", "dashed");
    await expect(column(page, "New")).toHaveCSS("border-top-color", NO_OUTLINE);
  });

  await expect(notification(page, "#106: New → Active")).toBeVisible();
  await expect(card(active, 106)).toBeVisible();
  await expect(column(page, "New").getByRole("article")).toHaveCount(0);
  await expect(active).toHaveCSS("border-top-color", NO_OUTLINE);
  // The tracker has it there: the board loaded again keeps it.
  await page.reload();
  await expect(card(column(page, "Active"), 106)).toBeVisible({ timeout: SYNC_TIMEOUT });

  await moveTo(page, card(column(page, "Active"), 106), 106, "New");

  await expect(notification(page, "#106: Active → New")).toBeVisible();
  await expect(card(column(page, "New"), 106)).toBeVisible();
  await expect(column(page, "Active").getByRole("article")).toHaveCount(3);
  // Its Done half stays with the stories that have one.
  await expect(column(page, "Active").getByText("✓ Done")).toHaveCount(2);
});

test("the refused User Story stays where it is, with the tracker's message", async ({
  page,
  request,
}) => {
  toPutBack.push({ tab: WEBSHOP, id: 107, column: "Resolved" });
  const { tracker } = await boardTab(request, WEBSHOP);
  await openBoard(page);
  await chooseTab(page, WEBSHOP);
  const resolved = column(page, "Resolved");

  await drag(page, card(resolved, 107), column(page, "Active"));

  await expect(
    notification(
      page,
      `Couldn’t move #107. ${tracker} says “${REFUSED_MESSAGE}” It stays in Resolved.`,
    ),
  ).toBeVisible();
  await expect(card(resolved, 107)).toBeVisible();
  await expect(column(page, "Active").getByRole("article")).toHaveCount(3);
});

test("the Helpdesk's In Review story to To Do with the keyboard: refused, naming what it allows", async ({
  page,
  request,
}) => {
  toPutBack.push({ tab: HELPDESK, id: 102, column: "In Review" });
  const { tracker } = await boardTab(request, HELPDESK);
  await openBoard(page);
  await chooseTab(page, HELPDESK);
  const review = card(column(page, "In Review"), 102);

  // Space picks it up, ← ← take it to To Do, the column outlined, Space drops it.
  await review.focus();
  await page.keyboard.press("Space");
  await expect(pickedUp(page, 102, "In Review")).toBeAttached();
  // The first ← only once the sensor listens (keyboardDragListens says why).
  await keyboardDragListens(page, 102, "In Review");
  await page.keyboard.press("ArrowLeft");
  await expect(announced(page, "#102 is over the In Progress column.")).toBeAttached();
  await page.keyboard.press("ArrowLeft");
  await expect(announced(page, "#102 is over the To Do column.")).toBeAttached();
  await expect(column(page, "To Do")).not.toHaveCSS("border-top-color", NO_OUTLINE);
  await page.keyboard.press("Space");

  await expect(
    notification(
      page,
      `Couldn’t move #102. ${tracker} says “${HELPDESK_REFUSAL}” It stays in In Review.`,
    ),
  ).toBeVisible();
  await expect(card(column(page, "In Review"), 102)).toBeVisible();
  await expect(column(page, "To Do").getByRole("article")).toHaveCount(2);
  // The focus is back on the card.
  await expect(card(column(page, "In Review"), 102)).toBeFocused();
});

test("a card dropped on the Done zone is done, and comes back with Move to…", async ({ page }) => {
  toPutBack.push({ tab: WEBSHOP, id: 106, column: "New" });
  await openBoard(page);
  await chooseTab(page, WEBSHOP);
  const zone = column(page, "Done");
  await expect(zone.getByRole("button", { name: "Done 2" })).toHaveAccessibleDescription(
    "Drop a card here, or click to see the recent ones",
  );

  await drag(page, card(column(page, "New"), 106), zone, async () => {
    await expect(zone).toHaveCSS("border-top-color", "rgb(74, 222, 128)");
  });

  await expect(notification(page, "#106: New → Closed")).toBeVisible();
  await expect(zone.getByRole("button", { name: "Done 3" })).toBeVisible();
  await expect(column(page, "New").getByRole("article")).toHaveCount(0);
  // Done, so no Closed column: it is among the recently completed.
  await expect(columnNames(page)).toHaveText(["New", "Active", "Resolved"]);
  await zone.getByRole("button", { name: "Done 3" }).click();
  const popup = page.getByRole("dialog", { name: "Recently completed" });
  await expect(popup.getByRole("listitem").filter({ hasText: "#106" })).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(popup).toHaveCount(0);

  // Back: found with Incl. done in its Closed column, then Move to… New.
  await page.getByRole("searchbox", { name: "Search the board" }).fill("#106");
  await page.getByRole("checkbox", { name: "Incl. done" }).check();
  const closed = column(page, "Closed");
  await moveTo(page, card(closed, 106), 106, "New");

  await expect(notification(page, "#106: Closed → New")).toBeVisible();
  await expect(card(column(page, "New"), 106)).toBeVisible();
  await expect(closed.getByRole("article")).toHaveCount(0);
  await page.getByRole("searchbox", { name: "Search the board" }).fill("");
  await expect(zone.getByRole("button", { name: "Done 2" })).toBeVisible();
});

test.describe("at a phone's width", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  function chip(page: Page, name: string) {
    return board(page)
      .getByRole("group", { name: "Columns" })
      .getByRole("button", { name: new RegExp(`^${name} \\d+$`) });
  }

  /** A finger on the screen at `at`: it touches, moves, or (no `at`) lifts. */
  function touch(
    cdp: CDPSession,
    type: "touchStart" | "touchMove" | "touchEnd",
    at?: { x: number; y: number },
  ) {
    return cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: at === undefined ? [] : [{ x: at.x, y: at.y }],
    });
  }

  test("a long-press drags a card onto another column's chip, and Move to… takes it back", async ({
    page,
  }) => {
    toPutBack.push({ tab: HELPDESK, id: 109, column: "To Do" });
    await openBoard(page);

    // The first tab, the Helpdesk's stories: To Do shown.
    await expect(chip(page, "To Do")).toHaveAttribute("aria-pressed", "true");
    await expect(
      board(page).getByText(
        "Hold a card to drag it onto another column, or use its ⋮ menu: Move to…",
      ),
    ).toBeVisible();
    const story = card(column(page, "To Do"), 109);
    const target = chip(page, "In Progress");
    await expect(target).toHaveText("In Progress 1");

    // The finger holds the card until it lifts, then moves it onto the chip.
    const cdp = await page.context().newCDPSession(page);
    const from = await middle(story, 14);
    await touch(cdp, "touchStart", from);
    await expect(pickedUp(page, 109, "To Do")).toBeAttached();
    const to = await middle(target);
    for (let step = 1; step <= 10; step += 1) {
      await touch(cdp, "touchMove", {
        x: from.x + ((to.x - from.x) * step) / 10,
        y: from.y + ((to.y - from.y) * step) / 10,
      });
    }
    await expect(announced(page, "#109 is over the In Progress column.")).toBeAttached();
    await touch(cdp, "touchEnd");

    await expect(notification(page, "#109: To Do → In Progress")).toBeVisible();
    await expect(target).toHaveText("In Progress 2");
    await expect(column(page, "To Do").getByRole("article")).toHaveCount(1);

    // Move to… on the In Progress column takes it back.
    await target.click();
    await moveTo(page, card(column(page, "In Progress"), 109), 109, "To Do");

    await expect(notification(page, "#109: In Progress → To Do")).toBeVisible();
    await expect(chip(page, "To Do")).toHaveText("To Do 2");
    await expect(chip(page, "In Progress")).toHaveText("In Progress 1");
  });
});
