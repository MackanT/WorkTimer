/**
 * The update drawer's comments at /next/board (spec next-ui-build-7 D13;
 * tickets 18 and 26), on the seed's Demo trackers: a comment posted on a
 * Webshop story at once, "Comment added", drawn as Markdown at the top of the
 * thread with its author and time on the user's clock, and listed again after
 * the drawer is opened anew; a comment typed alone, which the footer calls
 * "Comment not sent yet" with Update disabled, and which Cancel asks before
 * discarding; an Update with a field changed and a comment typed, which saves
 * the field and keeps the drawer open with the comment unsent (D17's Q33,
 * Q34); and at a phone's width the section within the screen, a comment typed
 * but not sent asking before the drawer closes.
 *
 * A comment can't be removed, so this spec posts on Webshop's story #109
 * ("Pay by invoice"), whose comments no other spec reads (entries.spec.ts
 * posts on #103). Every run starts a fresh app, whose Demo tracker holds no
 * comments (e2e/global-setup.ts). The Update changes the priority of Data
 * Platform's issue #205 ("Monthly sales dashboard"), which no other spec
 * reads, and puts it back in a `finally` through the API, whatever happened
 * in between; its comment is never sent.
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { noUpdateBadge } from "./global-setup";

type BoardTabs = components["schemas"]["BoardTabs"];
type WorkItemComment = components["schemas"]["WorkItemComment"];
type WorkItemDetail = components["schemas"]["WorkItemDetail"];

const WEBSHOP = "Demo Webshop · Webshop";
const PLATFORM = "Demo Webshop · Data Platform";

/** How long the trackers may take to connect and finish a sync. */
const SYNC_TIMEOUT = 45_000;

/** The story commented on (src/trackers/demo.py): in Active, its comments read by no other spec. */
const STORY = { id: 109, title: "Pay by invoice" };

/** The issue updated with a comment typed (demo.py): in To Do, High, read by no other spec. */
const ISSUE = { id: 205, title: "Monthly sales dashboard", priority: 2 };

/** A comment typed but never sent. */
const UNSENT = "Half a thought";

/** The comments' author on the Demo tracker (demo.py's COMMENT_AUTHOR). */
const AUTHOR = "Demo user";

/** The comment posted: Markdown, its ** drawn bold. */
const COMMENT = "Checked the **invoice** flow with the e2e";
const COMMENT_SHOWN = "Checked the invoice flow with the e2e";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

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

/** A card, by its id ("#109 Pay by invoice"). */
function card(page: Page, id: number) {
  return board(page).getByRole("article", { name: new RegExp(`^#${id} `) });
}

/** Opens a card's drawer from its title, loaded. */
async function openCard(page: Page, id: number, title: string): Promise<Locator> {
  await card(page, id).getByRole("button", { name: title, exact: true }).click();
  const opened = page.getByRole("dialog", { name: title, exact: true });
  await expect(opened).toBeVisible();
  await expect(opened.getByRole("combobox", { name: "Priority" })).toBeEnabled();
  return opened;
}

function comments(opened: Locator) {
  return opened.getByRole("region", { name: "Comments", exact: true });
}

function footer(opened: Locator) {
  return opened.locator(".fui-DrawerFooter");
}

/** A notification (the shell's toasts are list items named by their text). */
function notification(page: Page, text: string) {
  return page.getByRole("listitem", { name: text });
}

/** A customer's key, by its tab (GET /api/board), once the trackers have synced. */
async function customerId(request: APIRequestContext, tab: string): Promise<number> {
  let found: BoardTabs["tabs"][number] | undefined;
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
  return found!.customer_id;
}

/** The item's thread, newest first, as GET …/comments answers it. */
async function threadOf(
  request: APIRequestContext,
  customer: number,
  id: number,
): Promise<WorkItemComment[]> {
  const response = await request.get(`/api/work-items/${customer}/${id}/comments`);
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()) as WorkItemComment[];
}

async function detailOf(
  request: APIRequestContext,
  customer: number,
  id: number,
): Promise<WorkItemDetail> {
  const response = await request.get(`/api/work-items/${customer}/${id}`);
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()) as WorkItemDetail;
}

/** "<author> · 25 Dec 2026, 15:42": the API's time, already on the user's clock. */
function lineOf(comment: WorkItemComment): string {
  const [, year, month, day, hour, minute] = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(
    comment.created!,
  )!;
  return `${comment.author} · ${Number(day)} ${MONTHS[Number(month) - 1]} ${year}, ${hour}:${minute}`;
}

test("a comment posted on a Webshop item, listed after the drawer opens again", async ({
  page,
  request,
}) => {
  const shop = await customerId(request, WEBSHOP);
  const { id, title } = STORY;
  expect(await threadOf(request, shop, id)).toEqual([]);
  await openBoard(page);

  const opened = await openCard(page, id, title);
  const section = comments(opened);
  await expect(section.getByRole("heading", { name: "Comments" })).toBeVisible();
  await expect(section.getByText("No comments yet.")).toBeVisible();
  const box = section.getByRole("textbox", { name: "Add a comment" });
  const send = section.getByRole("button", { name: "Send" });
  await expect(box).toHaveAttribute("placeholder", "Add a comment…");
  await expect(send).toBeDisabled();

  await box.fill(COMMENT);
  await expect(send).toBeEnabled();
  await send.click();

  await expect(notification(page, "Comment added")).toBeVisible();
  await expect(box).toHaveValue("");
  await expect(send).toBeDisabled();
  const posted = await threadOf(request, shop, id);
  expect(posted).toHaveLength(1);
  expect(posted[0]).toMatchObject({ author: AUTHOR, text: COMMENT });
  const newest = section.getByRole("listitem").first();
  await expect(newest).toContainText(lineOf(posted[0]));
  await expect(newest).toContainText(COMMENT_SHOWN);
  await expect(newest.locator("strong")).toHaveText("invoice");
  await expect(section.getByText("No comments yet.")).toHaveCount(0);

  // Posted apart from Update: nothing else changed, so Cancel closes at once.
  await opened.getByRole("button", { name: "Cancel" }).click();
  await expect(opened).toHaveCount(0);

  const again = await openCard(page, id, title);
  const listed = comments(again).getByRole("listitem");
  await expect(listed).toHaveCount(1);
  await expect(listed.first()).toContainText(lineOf(posted[0]));
  await expect(listed.first()).toContainText(COMMENT_SHOWN);
  await again.getByRole("button", { name: "Cancel" }).click();
  await expect(again).toHaveCount(0);
});

test("a comment typed alone is not sent yet: Update stays disabled, Cancel asks", async ({
  page,
  request,
}) => {
  const shop = await customerId(request, WEBSHOP);
  const { id, title } = STORY;
  const before = await threadOf(request, shop, id);
  await openBoard(page);

  const opened = await openCard(page, id, title);
  const update = opened.getByRole("button", { name: "Update" });
  await expect(footer(opened)).toContainText("No changes yet.");
  await comments(opened).getByRole("textbox", { name: "Add a comment" }).fill(UNSENT);

  await expect(footer(opened)).toContainText("Comment not sent yet");
  await expect(footer(opened)).not.toContainText("No changes yet.");
  await expect(update).toBeDisabled();

  await opened.getByRole("button", { name: "Cancel" }).click();
  await expect(opened).toBeVisible();
  const question = opened.getByRole("alertdialog", { name: "Discard unsaved changes?" });
  await expect(question).toBeVisible();
  await question.getByRole("button", { name: "Discard" }).click();
  await expect(opened).toHaveCount(0);
  expect(await threadOf(request, shop, id)).toEqual(before);
});

test("Update with a comment typed saves the field and keeps the drawer open with it", async ({
  page,
  request,
}) => {
  const shop = await customerId(request, PLATFORM);
  const { id, title, priority } = ISSUE;
  expect((await detailOf(request, shop, id)).priority).toBe(priority);
  const before = await threadOf(request, shop, id);
  try {
    await openBoard(page, PLATFORM);
    const opened = await openCard(page, id, title);
    const section = comments(opened);
    const box = section.getByRole("textbox", { name: "Add a comment" });
    const update = opened.getByRole("button", { name: "Update" });
    await box.fill(UNSENT);
    await opened.getByRole("combobox", { name: "Priority" }).selectOption("3");
    await expect(footer(opened)).toContainText("Update sends only: Priority.");
    await update.click();

    // Saved as without a comment: the notification and the tracker (the board, below).
    await expect(notification(page, `#${id} updated: Priority`)).toBeVisible();
    expect((await detailOf(request, shop, id)).priority).toBe(3);
    // The drawer stays open: the comment in its box, unsent, the field as saved and unchanged.
    await expect(opened).toBeVisible();
    await expect(box).toHaveValue(UNSENT);
    await expect(section.getByText("Comment not sent yet")).toBeVisible();
    await expect(box).toBeFocused();
    await expect(opened.getByRole("combobox", { name: "Priority" })).toHaveValue("3");
    await expect(footer(opened)).toContainText("Comment not sent yet");
    await expect(update).toBeDisabled();
    expect(await threadOf(request, shop, id)).toEqual(before);

    // Discarded, never sent: Cancel asks first.
    await opened.getByRole("button", { name: "Cancel" }).click();
    const question = opened.getByRole("alertdialog", { name: "Discard unsaved changes?" });
    await expect(question).toBeVisible();
    await question.getByRole("button", { name: "Discard" }).click();
    await expect(opened).toHaveCount(0);
    expect(await threadOf(request, shop, id)).toEqual(before);
    // The board loaded again: the card is Medium now.
    await expect(card(page, id).getByRole("img", { name: "Priority: Medium" })).toBeVisible();
  } finally {
    // Back to High through the API, as the drawer sends it.
    const response = await request.patch(`/api/work-items/${shop}/${id}`, {
      data: { priority },
    });
    expect(response.ok(), await response.text()).toBe(true);
  }
});

test.describe("at a phone's width", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the comments fit the screen, and one typed asks before the drawer closes", async ({
    page,
    request,
  }) => {
    const shop = await customerId(request, WEBSHOP);
    const { id, title } = STORY;
    const before = await threadOf(request, shop, id);
    await openBoard(page);
    const chips = board(page).getByRole("group", { name: "Columns" });
    await chips.getByRole("button", { name: /^Active \d+$/ }).click();

    const opened = await openCard(page, id, title);
    const section = comments(opened);
    await section.scrollIntoViewIfNeeded();
    await expect(section.getByText("Loading comments…")).toHaveCount(0);
    const box = section.getByRole("textbox", { name: "Add a comment" });
    const send = section.getByRole("button", { name: "Send" });
    await expect(box).toBeVisible();
    await expect(send).toBeVisible();
    // The box and Send side by side, within the screen.
    const [boxAt, sendAt] = [await box.boundingBox(), await send.boundingBox()];
    expect(boxAt!.x).toBeGreaterThanOrEqual(0);
    expect(sendAt!.x).toBeGreaterThan(boxAt!.x + boxAt!.width - 1);
    expect(sendAt!.x + sendAt!.width).toBeLessThanOrEqual(390);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );

    // Typed but not sent: Esc asks first, and Discard closes without posting it.
    await box.fill("Half a thought");
    await page.keyboard.press("Escape");
    await expect(opened).toBeVisible();
    const question = opened.getByRole("alertdialog", { name: "Discard unsaved changes?" });
    await expect(question).toBeVisible();
    await question.getByRole("button", { name: "Discard" }).click();
    await expect(opened).toHaveCount(0);
    expect(await threadOf(request, shop, id)).toEqual(before);
  });
});
