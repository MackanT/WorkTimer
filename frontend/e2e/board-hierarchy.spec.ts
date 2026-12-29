/**
 * The Hierarchy at /next/board/hierarchy (spec next-ui-build-7 D12; ticket
 * 16), on the seed's Demo trackers: Webshop's tree with its rows indented
 * under their parents, coloured by board column with the legend, an Epic
 * closing and opening; the "N of M done" progress; a story's tasks folded and
 * unfolded; Focus on a Feature, and a tab change starting Focus anew; Closed
 * adding the done and removed items; Helpdesk's (Jira-like) tree, whose
 * Sub-tasks are rows and which folds no tasks; and at a phone's width the
 * tree inside the screen.
 *
 * The specs share one seeded database and one Demo tracker. Nothing here
 * changes either: it reads the trees, and Focus, Closed and the open rows
 * live in the page only.
 */
import { expect, test, type Page } from "@playwright/test";
import { noUpdateBadge } from "./global-setup";

const HELPDESK = "Demo Helpdesk";
const WEBSHOP = "Demo Webshop · Webshop";
const PLATFORM = "Demo Webshop · Data Platform";

/** The palette's first three, as the browser computes them: Webshop's Active, New, Resolved. */
const FIRST = "rgb(96, 165, 250)"; // #60a5fa
const SECOND = "rgb(34, 211, 238)"; // #22d3ee
const THIRD = "rgb(251, 191, 36)"; // #fbbf24
/** Done items' grey and the slate of items without a column. */
const DONE_GREY = "rgb(163, 163, 163)"; // #a3a3a3
const SLATE = "rgb(203, 213, 225)"; // #cbd5e1

/** How long the trackers may take to connect and finish a sync. */
const SYNC_TIMEOUT = 45_000;

test.beforeEach(async ({ page }) => {
  await noUpdateBadge(page);
});

function tablist(page: Page) {
  return page.getByRole("tablist", { name: "Board" });
}

function tab(page: Page, name: string) {
  return tablist(page).getByRole("tab", { name, exact: true });
}

function hierarchy(page: Page) {
  return page.getByRole("region", { name: "Hierarchy", exact: true });
}

function tree(page: Page) {
  return hierarchy(page).getByRole("list", { name: "Work items", exact: true });
}

/** An item's row in the tree shown. */
function row(page: Page, id: number) {
  return hierarchy(page).locator(`[data-item="${id}"]`);
}

function title(page: Page, id: number) {
  return row(page, id).getByRole("button").last();
}

/**
 * Where a row starts: the x of its colour square, which sits right after its
 * toggle (or the toggle's room), so it moves with the indent alone.
 */
async function indentOf(page: Page, id: number): Promise<number> {
  return (await row(page, id).locator("[data-colour]").boundingBox())!.x;
}

function chip(page: Page, id: number) {
  return row(page, id).locator("[data-chip]");
}

function focus(page: Page) {
  return hierarchy(page).getByRole("combobox", { name: "Focus" });
}

function closed(page: Page) {
  return hierarchy(page).getByRole("checkbox", { name: "Closed" });
}

function legend(page: Page) {
  return hierarchy(page).getByRole("list", { name: "Board column" }).getByRole("listitem");
}

/** The ids of the rows shown, in order. */
async function shownIds(page: Page): Promise<number[]> {
  return hierarchy(page)
    .locator("[data-item]")
    .evaluateAll((rows) => rows.map((each) => Number((each as HTMLElement).dataset.item)));
}

/** The Hierarchy on `name`'s tab (the first, Helpdesk, opens by itself: nothing is remembered). */
async function openTree(page: Page, name: string) {
  await page.goto("/next/board/hierarchy");
  await expect(page.getByRole("heading", { level: 1, name: "Board" })).toBeVisible();
  await expect(tablist(page)).toBeVisible({ timeout: SYNC_TIMEOUT });
  if (name !== HELPDESK) await tab(page, name).click();
  await expect(tab(page, name)).toHaveAttribute("aria-selected", "true");
  await expect(tree(page)).toBeVisible();
}

/** Webshop's tree without Closed: its Epics, Features and stories (the tasks folded). */
const WEBSHOP_ROWS = [101, 102, 103, 106, 107, 108, 109, 111, 112, 113];

test("Webshop's tree: rows under their parents in their columns' colours, an Epic closing", async ({
  page,
}) => {
  await openTree(page, WEBSHOP);

  // The tabs show, not Combined: the tree is one tab's.
  await expect(tablist(page).getByRole("tab")).toHaveCount(3);
  await expect(page.getByRole("checkbox", { name: "Combined" })).toHaveCount(0);

  await expect.poll(() => shownIds(page)).toEqual(WEBSHOP_ROWS);
  const epic = row(page, 101);
  await expect(epic).toContainText("Epic");
  await expect(epic).toContainText("#101");
  await expect(epic.getByRole("button", { name: "Checkout redesign" })).toBeVisible();
  await expect(epic).toContainText("Alex Demo");
  await expect(row(page, 106)).toContainText("Unassigned");
  // Indented by depth: the Feature right of its Epic, the story right of it.
  expect(await indentOf(page, 102)).toBeGreaterThan(await indentOf(page, 101));
  expect(await indentOf(page, 103)).toBeGreaterThan(await indentOf(page, 102));
  expect(await indentOf(page, 111)).toBe(await indentOf(page, 101));

  // The board columns: Active, New and Resolved, each its colour, the Done half named.
  await expect(chip(page, 101)).toHaveText("Active");
  await expect(chip(page, 101)).toHaveCSS("color", FIRST);
  await expect(chip(page, 106)).toHaveText("New");
  await expect(chip(page, 106)).toHaveCSS("color", SECOND);
  await expect(chip(page, 107)).toHaveText("Resolved");
  await expect(chip(page, 107)).toHaveCSS("color", THIRD);
  await expect(chip(page, 109)).toHaveText("Active · done");
  await expect(chip(page, 109)).toHaveCSS("color", FIRST);
  await expect(legend(page)).toHaveText(["Active", "New", "Resolved", "No column (tasks)"]);

  // Close the Epic: what is under it goes; open it again: it is back.
  const toggle = epic.getByRole("button", { name: "Close #101" });
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.click();
  await expect(epic.getByRole("button", { name: "Open #101" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await expect.poll(() => shownIds(page)).toEqual([101, 111, 112, 113]);

  await epic.getByRole("button", { name: "Open #101" }).click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => shownIds(page)).toEqual(WEBSHOP_ROWS);

  // From the keyboard too.
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => shownIds(page)).toEqual([101, 111, 112, 113]);
  await page.keyboard.press("Space");
  await expect.poll(() => shownIds(page)).toEqual(WEBSHOP_ROWS);
});

test("the upper levels show N of M done over their working items", async ({ page }) => {
  await openTree(page, WEBSHOP);

  const progress = (id: number) =>
    row(page, id).getByRole("progressbar", { name: `Progress of #${id}` });
  await expect(progress(101)).toHaveText("1 of 5 done");
  await expect(progress(101)).toHaveAttribute("aria-valuetext", "1 of 5 done");
  await expect(progress(102)).toHaveText("0 of 3 done");
  await expect(progress(108)).toHaveText("1 of 2 done");
  // The removed story is left out.
  await expect(progress(111)).toHaveText("0 of 1 done");
  await expect(row(page, 103).getByRole("progressbar")).toHaveCount(0);
});

test("a story's tasks fold under it and unfold", async ({ page }) => {
  await openTree(page, WEBSHOP);

  const fold = hierarchy(page).getByRole("button", { name: "2 tasks under #103" });
  await expect(fold).toHaveText("2 tasks");
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await expect(row(page, 104)).toHaveCount(0);

  await fold.click();

  await expect(fold).toHaveAttribute("aria-expanded", "true");
  await expect
    .poll(() => shownIds(page))
    .toEqual([101, 102, 103, 104, 105, 106, 107, 108, 109, 111, 112, 113]);
  await expect(title(page, 104)).toHaveText("Build the summary component");
  await expect(chip(page, 104)).toHaveText("No column");
  await expect(chip(page, 104)).toHaveCSS("color", SLATE);
  await expect(row(page, 105)).toContainText("Unassigned");
  expect(await indentOf(page, 104)).toBeGreaterThan(await indentOf(page, 103));

  await fold.click();

  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await expect(row(page, 104)).toHaveCount(0);

  // Data Platform's issue folds its one open task (the done one only with Closed).
  await tab(page, PLATFORM).click();
  await expect(hierarchy(page).getByRole("button", { name: "1 task under #202" })).toHaveText(
    "1 task",
  );
});

test("Focus on a Feature shows its subtree; a tab change starts Focus anew", async ({ page }) => {
  await openTree(page, WEBSHOP);
  await expect(focus(page)).toHaveValue("0");
  await expect(focus(page).locator("option")).toHaveText([
    "Whole tree",
    "Epic #101: Checkout redesign",
    "Epic #111: Product search",
    "Feature #102: One-page checkout",
    "Feature #108: Payment options",
    "Feature #112: Search suggestions",
  ]);

  const asked = page.waitForRequest(
    (sent) =>
      new URL(sent.url()).pathname === "/api/board/tree" &&
      new URL(sent.url()).searchParams.get("focus") === "108",
  );
  await focus(page).selectOption({ label: "Feature #108: Payment options" });
  await asked;

  await expect.poll(() => shownIds(page)).toEqual([108, 109]);
  await expect(focus(page)).toHaveValue("108");
  await expect(row(page, 108).getByRole("progressbar")).toHaveText("1 of 2 done");

  await focus(page).selectOption({ label: "Whole tree" });
  await expect.poll(() => shownIds(page)).toEqual(WEBSHOP_ROWS);

  // Focus again, then another tab and back: the whole tree.
  await focus(page).selectOption({ label: "Feature #102: One-page checkout" });
  await expect.poll(() => shownIds(page)).toEqual([102, 103, 106, 107]);
  await tab(page, PLATFORM).click();
  await expect(focus(page)).toHaveValue("0");
  await expect(row(page, 201)).toBeVisible();
  await tab(page, WEBSHOP).click();
  await expect(focus(page)).toHaveValue("0");
  await expect.poll(() => shownIds(page)).toEqual(WEBSHOP_ROWS);
});

test("Closed adds the closed and removed items, in grey, and takes them away", async ({ page }) => {
  await openTree(page, WEBSHOP);
  await expect(closed(page)).not.toBeChecked();
  await expect(closed(page)).toHaveAttribute("title", "Show closed and removed items");
  await expect(row(page, 115)).toHaveCount(0);

  await closed(page).check();

  await expect(row(page, 115).getByRole("button", { name: "Faster product pages" })).toBeVisible();
  await expect.poll(() => shownIds(page)).toEqual([
    101, 102, 103, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117,
  ]);
  await expect(chip(page, 110)).toHaveText("Closed");
  await expect(chip(page, 110)).toHaveCSS("color", DONE_GREY);
  // The removed story has no column.
  await expect(chip(page, 114)).toHaveCSS("color", SLATE);
  await expect(legend(page)).toHaveText([
    "Active",
    "New",
    "Resolved",
    "No column (tasks)",
    "Done",
  ]);
  await expect(row(page, 115).getByRole("progressbar")).toHaveText("1 of 1 done");
  await expect(hierarchy(page).getByRole("button", { name: "1 task under #117" })).toBeVisible();

  // Focus on the closed Epic, then untick Closed: the whole tree again.
  await focus(page).selectOption({ label: "Epic #115: Faster product pages" });
  await expect.poll(() => shownIds(page)).toEqual([115, 116, 117]);
  await closed(page).uncheck();

  await expect.poll(() => shownIds(page)).toEqual(WEBSHOP_ROWS);
  await expect(focus(page)).toHaveValue("0");
  await expect(hierarchy(page).getByText("No such item to focus on in this tab")).toHaveCount(0);
});

test("Helpdesk's tree has no task folds: its Sub-tasks are rows", async ({ page }) => {
  await openTree(page, HELPDESK);

  await expect.poll(() => shownIds(page)).toEqual([101, 102, 104, 105, 106, 107, 108, 109]);
  await expect(row(page, 101)).toContainText(/HELP-118 Customer portal/);
  await expect(row(page, 104)).toContainText("Sub-task");
  await expect(chip(page, 104)).toHaveText("In Progress");
  expect(await indentOf(page, 104)).toBeGreaterThan(await indentOf(page, 102));
  await expect(hierarchy(page).getByRole("button", { name: /tasks? under/ })).toHaveCount(0);
  await expect(row(page, 102).getByRole("button", { name: "Close #102" })).toBeVisible();
  await expect(row(page, 101).getByRole("progressbar")).toHaveText("0 of 3 done");
  await expect(row(page, 108).getByRole("progressbar")).toHaveText("1 of 2 done");
  await expect(legend(page)).toHaveText(["In Progress", "In Review", "To Do"]);
});

test.describe("at a phone's width", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the tree, Focus and Closed inside the screen, without the type and assignee", async ({
    page,
  }) => {
    await openTree(page, WEBSHOP);

    const parts = [focus(page), closed(page), tree(page), title(page, 103), chip(page, 103)];
    for (const part of parts) {
      const box = await part.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    }
    await expect(row(page, 101)).not.toContainText("Alex Demo");
    await expect(row(page, 101).getByText("Epic", { exact: true })).toHaveCount(0);

    // The rows still close and the tasks still fold.
    await row(page, 101).getByRole("button", { name: "Close #101" }).click();
    await expect.poll(() => shownIds(page)).toEqual([101, 111, 112, 113]);
    await row(page, 101).getByRole("button", { name: "Open #101" }).click();
    await hierarchy(page).getByRole("button", { name: "2 tasks under #103" }).click();
    await expect(row(page, 104)).toBeVisible();
    const task = await title(page, 104).boundingBox();
    expect(task!.x + task!.width).toBeLessThanOrEqual(390);

    // Nothing wider than the screen.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
  });
});
