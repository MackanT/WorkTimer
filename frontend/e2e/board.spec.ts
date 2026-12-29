/**
 * The Board page and its ways in (spec next-ui-build-7 D9; ticket 12): the
 * rail's Board opens /next/board in place, where the Board / Hierarchy toggle
 * changes the address to /next/board/hierarchy and back, each address showing
 * its view; NiceGUI's "Board (new)" loads it; and at a phone's width the
 * menu's Board opens it, the title row and the toggle inside the screen.
 *
 * What each view shows is its own spec's (board-columns.spec.ts,
 * board-hierarchy.spec.ts and the toolbar's board-toolbar.spec.ts).
 */
import { expect, test, type Page } from "@playwright/test";
import { discardRunningTimers, noUpdateBadge } from "./global-setup";

test.beforeEach(async ({ page, request }) => {
  await noUpdateBadge(page);
  await discardRunningTimers(request);
});

function rail(page: Page) {
  return page.getByRole("navigation", { name: "Main" });
}

function title(page: Page) {
  return page.getByRole("heading", { level: 1, name: "Board" });
}

function toggle(page: Page) {
  return page.getByRole("group", { name: "View" });
}

/** A view's region: empty until its ticket fills it, so counted rather than seen. */
function view(page: Page, name: "Board" | "Hierarchy") {
  return page.getByRole("region", { name, exact: true });
}

/** That the toggle marks `shown`, and the page shows its view alone. */
async function expectView(page: Page, shown: "Board" | "Hierarchy") {
  const other = shown === "Board" ? "Hierarchy" : "Board";
  await expect(toggle(page).getByRole("button", { name: shown })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(toggle(page).getByRole("button", { name: other })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await expect(view(page, shown)).toHaveCount(1);
  await expect(view(page, other)).toHaveCount(0);
}

test("the rail's Board opens /next/board, and the toggle goes to the Hierarchy and back", async ({
  page,
}) => {
  await page.goto("/next/time");
  await expect(page.getByRole("heading", { level: 1, name: "Time Tracker" })).toBeVisible();
  const loaded = await page.evaluate(() => performance.timeOrigin);
  const board = rail(page).getByRole("link", { name: "Board", exact: true });
  await expect(board).toHaveAttribute("href", "/next/board");

  await board.click();

  await expect(page).toHaveURL(/\/next\/board$/);
  await expect(title(page)).toBeVisible();
  await expect(board).toHaveAttribute("aria-current", "page");
  await expectView(page, "Board");

  await toggle(page).getByRole("button", { name: "Hierarchy" }).click();

  await expect(page).toHaveURL(/\/next\/board\/hierarchy$/);
  await expectView(page, "Hierarchy");
  await expect(board).toHaveAttribute("aria-current", "page"); // the rail's one Board entry

  await toggle(page).getByRole("button", { name: "Board" }).click();

  await expect(page).toHaveURL(/\/next\/board$/);
  await expectView(page, "Board");

  // The browser's Back follows the address too.
  await page.goBack();
  await expect(page).toHaveURL(/\/next\/board\/hierarchy$/);
  await expectView(page, "Hierarchy");
  // All of it in place: the page was never loaded again.
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(loaded);

  // Each address opens its view on its own, after a reload too.
  await page.reload();
  await expect(title(page)).toBeVisible();
  await expectView(page, "Hierarchy");
});

test("NiceGUI's Board (new) loads /next/board", async ({ page }) => {
  await page.goto("/board");
  const button = page.getByRole("button", { name: "Board (new)" });
  await expect(button).toBeVisible();

  await button.click();

  await expect(page).toHaveURL(/\/next\/board$/);
  await expect(title(page)).toBeVisible();
  await expectView(page, "Board");
});

test.describe("at a phone's width", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the menu's Board opens it, the title row and the toggle inside the screen", async ({
    page,
  }) => {
    await page.goto("/next/time");

    await page.getByRole("banner").getByRole("button", { name: "Open menu" }).click();
    const drawer = page.getByRole("dialog", { name: "Menu" });
    await drawer.getByRole("link", { name: "Board", exact: true }).click();

    await expect(page).toHaveURL(/\/next\/board$/);
    await expect(drawer).toBeHidden();
    await expect(title(page)).toBeVisible();
    await expectView(page, "Board");
    await toggle(page).getByRole("button", { name: "Hierarchy" }).click();
    await expect(page).toHaveURL(/\/next\/board\/hierarchy$/);
    await expectView(page, "Hierarchy");

    // The heading and the toggle side by side, the toggle whole inside the screen.
    const heading = await title(page).boundingBox();
    const views = await toggle(page).boundingBox();
    expect(views!.x).toBeGreaterThan(heading!.x + heading!.width);
    expect(Math.abs(views!.y + views!.height / 2 - (heading!.y + heading!.height / 2))).toBeLessThan(
      2,
    );
    expect(views!.x + views!.width).toBeLessThanOrEqual(390);
    // Nothing wider than the screen.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
  });
});
