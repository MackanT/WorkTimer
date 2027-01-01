/**
 * Create branch in the update drawer at /next/board (spec next-ui-build-8
 * D13; ticket 14), on the seed's Demo Webshop, whose tracker makes git
 * branches as Azure Repos does (src/trackers/demo.py: two repositories,
 * "webshop" and "webshop-infra", each with main and develop):
 *
 * - "Create branch" opens "Create a branch for #109" over the drawer: the
 *   project's repositories, the suggested name and the repository's default
 *   branch; Create makes it, the dialog closes with "Branch <name> made in
 *   webshop", and the drawer stays open;
 * - opened again, the new branch is among the source branches, and the same
 *   name is refused in the dialog with the tracker's words; Esc then closes
 *   the dialog and leaves the drawer;
 * - at a phone's width the dialog fits the screen, and Esc closes it, not the
 *   drawer, even with a change in the drawer unsaved.
 *
 * It works on Webshop's story #109 ("Pay by invoice"): a branch can't be
 * removed, and no other spec reads #109's branches. Every run starts a fresh
 * app, whose Demo tracker holds only main and develop (e2e/global-setup.ts).
 * Making a branch changes the story's changed date, and nothing in it the
 * other specs read. The drawer's own change at a phone's width is discarded.
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { noUpdateBadge } from "./global-setup";

type BoardTabs = components["schemas"]["BoardTabs"];
type WorkItemBranches = components["schemas"]["WorkItemBranches"];

const WEBSHOP = "Demo Webshop · Webshop";

/** How long the trackers may take to connect and finish a sync. */
const SYNC_TIMEOUT = 45_000;

/** The story the branch is made for (src/trackers/demo.py): in Active. */
const STORY = { id: 109, title: "Pay by invoice" };

/** Its suggested branch name: base.py's suggest_branch_name ('User Story' → 'story'). */
const SUGGESTED = "story/109-pay-by-invoice";

const DIALOG = `Create a branch for #${STORY.id}`;
const HELP = "Made from the source branch's latest commit and linked to the work item.";

test.beforeEach(async ({ page }) => {
  await noUpdateBadge(page);
});

/** The Board on Webshop's tab, its tabs shown (the trackers connected and the first sync done). */
async function openBoard(page: Page) {
  await page.goto("/next/board");
  await expect(page.getByRole("heading", { level: 1, name: "Board" })).toBeVisible();
  const tabs = page.getByRole("tablist", { name: "Board" });
  await expect(tabs).toBeVisible({ timeout: SYNC_TIMEOUT });
  const tab = tabs.getByRole("tab", { name: WEBSHOP, exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
}

function board(page: Page) {
  return page.getByRole("region", { name: "Board", exact: true });
}

/** Opens the story's drawer from its card's title, loaded. */
async function openStory(page: Page): Promise<Locator> {
  await board(page)
    .getByRole("article", { name: new RegExp(`^#${STORY.id} `) })
    .getByRole("button", { name: STORY.title, exact: true })
    .click();
  const opened = page.getByRole("dialog", { name: STORY.title, exact: true });
  await expect(opened).toBeVisible();
  await expect(opened.getByRole("combobox", { name: "Priority" })).toBeEnabled();
  return opened;
}

/** Opens Create branch's dialog from the drawer, its choices loaded. */
async function openDialog(page: Page, opened: Locator): Promise<Locator> {
  await opened.getByRole("button", { name: "Create branch" }).click();
  const dialog = page.getByRole("dialog", { name: DIALOG, exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("combobox", { name: "Repository" })).toBeVisible();
  return dialog;
}

/** The texts a select offers, in order. */
function optionsOf(select: Locator): Promise<string[]> {
  return select.locator("option").allTextContents();
}

/** A notification (the shell's toasts are list items named by their text). */
function notification(page: Page, text: string) {
  return page.getByRole("listitem", { name: text });
}

/** Webshop's key (GET /api/board), once the trackers have synced. */
async function shopId(request: APIRequestContext): Promise<number> {
  let found: BoardTabs["tabs"][number] | undefined;
  await expect
    .poll(
      async () => {
        const response = await request.get("/api/board");
        expect(response.ok()).toBe(true);
        found = ((await response.json()) as BoardTabs).tabs.find((tab) => tab.key === WEBSHOP);
        return found !== undefined;
      },
      { timeout: SYNC_TIMEOUT },
    )
    .toBe(true);
  return found!.customer_id;
}

test("a branch is made for the story, and the same name is refused", async ({ page, request }) => {
  const shop = await shopId(request);
  await openBoard(page);
  const opened = await openStory(page);

  // The choices: the project's repositories, the suggested name, the default branch.
  const dialog = await openDialog(page, opened);
  const repository = dialog.getByRole("combobox", { name: "Repository" });
  const name = dialog.getByRole("textbox", { name: "Branch name" });
  const source = dialog.getByRole("combobox", { name: "Source branch" });
  expect(await optionsOf(repository)).toEqual(["webshop", "webshop-infra"]);
  await expect(repository.locator("option:checked")).toHaveText("webshop");
  await expect(name).toHaveValue(SUGGESTED);
  // The Demo keeps every branch made earlier in the run (board-add makes one in webshop), so the
  // seeded ones come first, the default at the top, and others may follow.
  expect((await optionsOf(source)).slice(0, 2)).toEqual(["main", "develop"]);
  await expect(source).toHaveValue("main");
  await expect(dialog).toContainText(HELP);

  // Create: made in webshop, the dialog closed, the drawer still open.
  const creating = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `/api/work-items/${shop}/${STORY.id}/branches`,
  );
  await dialog.getByRole("button", { name: "Create" }).click();
  const created = await creating;
  expect(created.status()).toBe(201);
  expect(created.request().postDataJSON()).toMatchObject({ name: SUGGESTED, source: "main" });
  await expect(notification(page, `Branch ${SUGGESTED} made in webshop`)).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(opened).toBeVisible();

  // The repository has it now.
  const listed = await request.get(`/api/work-items/${shop}/${STORY.id}/branches`);
  expect(listed.ok(), await listed.text()).toBe(true);
  const webshop = ((await listed.json()) as WorkItemBranches).repositories.find(
    (repo) => repo.name === "webshop",
  );
  expect(webshop?.branches).toContain(SUGGESTED);

  // Again: listed anew, the new branch among the sources; the same name is refused in the dialog.
  const again = await openDialog(page, opened);
  await expect(again.getByRole("textbox", { name: "Branch name" })).toHaveValue(SUGGESTED);
  expect(await optionsOf(again.getByRole("combobox", { name: "Source branch" }))).toContain(
    SUGGESTED,
  );
  await again.getByRole("button", { name: "Create" }).click();
  await expect(again).toContainText(`a branch named '${SUGGESTED}' already exists in webshop`);
  await expect(again.getByRole("button", { name: "Create" })).toBeEnabled();
  await expect(again).toBeVisible();

  // Esc closes the dialog, not the drawer.
  await page.keyboard.press("Escape");
  await expect(again).toHaveCount(0);
  await expect(opened).toBeVisible();
  await opened.getByRole("button", { name: "Cancel" }).click();
  await expect(opened).toHaveCount(0);
});

test.describe("at a phone's width", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the dialog fits the screen, and Esc closes it, not the drawer", async ({ page }) => {
    await openBoard(page);
    const chips = board(page).getByRole("group", { name: "Columns" });
    await chips.getByRole("button", { name: /^Active \d+$/ }).click();
    const opened = await openStory(page);
    await expect.poll(async () => await opened.boundingBox()).toMatchObject({ x: 0, width: 390 });
    // A change in the drawer, unsaved: its Esc would ask before closing.
    await opened.getByRole("combobox", { name: "Priority" }).selectOption("4");

    const dialog = await openDialog(page, opened);
    // Within the screen, with a margin on both sides; every field and button inside it.
    const box = (await dialog.boundingBox())!;
    expect(box.x).toBeGreaterThan(0);
    expect(box.x + box.width).toBeLessThan(390);
    for (const part of [
      dialog.getByRole("combobox", { name: "Repository" }),
      dialog.getByRole("textbox", { name: "Branch name" }),
      dialog.getByRole("combobox", { name: "Source branch" }),
      dialog.getByRole("button", { name: "Cancel" }),
      dialog.getByRole("button", { name: "Create" }),
    ]) {
      await expect(part).toBeVisible();
      const at = (await part.boundingBox())!;
      expect(at.x).toBeGreaterThanOrEqual(box.x);
      expect(at.x + at.width).toBeLessThanOrEqual(box.x + box.width);
    }
    await expect(dialog.getByRole("textbox", { name: "Branch name" })).toHaveValue(SUGGESTED);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );

    // Esc: the dialog closes, the drawer stays as it was, asking nothing.
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(opened).toBeVisible();
    await expect(opened.getByRole("alertdialog")).toHaveCount(0);
    await expect(opened.getByRole("combobox", { name: "Priority" })).toHaveValue("4");

    // Discarded: nothing saved.
    await opened.getByRole("button", { name: "Cancel" }).click();
    await opened
      .getByRole("alertdialog", { name: "Discard unsaved changes?" })
      .getByRole("button", { name: "Discard" })
      .click();
    await expect(opened).toHaveCount(0);
  });
});
