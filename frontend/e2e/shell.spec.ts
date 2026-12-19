/**
 * The B shell around /next/time (spec next-ui-build-1, decisions 9, 21, 24
 * and 25, B11): the rail collapses and the browser remembers it; the Time
 * Tracker entry stays in the new app while every other entry loads its
 * NiceGUI page; Data Input's flyout opens NiceGUI's entity dialogs; and at a
 * phone's width (390 px) a top bar with the running timers, the menu as a
 * drawer, and the cards in one column.
 */
import { expect, test, type Page } from "@playwright/test";
import { discardRunningTimers, noUpdateBadge, projectId, startTimer } from "./global-setup";

/** The rail's NiceGUI entries and the pages they load (config_ui.yml's navigation). */
const NICEGUI_PAGES = [
  ["Board", "/board"],
  ["Reports", "/reports"],
  ["Query Editor", "/query_editor"],
  ["Notepad", "/notepad"],
  ["Log", "/log"],
  ["Documentation", "/info"],
  ["Settings", "/settings"],
] as const;

/** Data Input's items and the entity each opens (config_ui.yml's add_data_page). */
const DATA_INPUT = [
  ["Customers", "customer"],
  ["Projects", "project"],
  ["Bonus", "bonus"],
  ["Trackers", "tracker"],
] as const;

test.beforeEach(async ({ page, request }) => {
  await noUpdateBadge(page);
  await discardRunningTimers(request);
});

function rail(page: Page) {
  return page.getByRole("navigation", { name: "Main" });
}

test("the owner's update badge opens what's new, a dialog by its role and name", async ({
  page,
}) => {
  // Registered after beforeEach's "none": the later route answers. In a browser
  // the dialog is accessible at once; the Vitest tests find it another way
  // (src/test/overlays.ts says why).
  await page.route("**/api/update", (route) =>
    route.fulfill({
      json: {
        available: true,
        latest: "6.6.0",
        current: "6.5.0",
        whats_new: "### 6.6.0 (2027-01-10)\n- ad a made-up change",
      },
    }),
  );
  await page.goto("/next/time");

  await rail(page).getByRole("button", { name: "v6.6.0 available" }).click();

  const dialog = page.getByRole("dialog", { name: "What's new in v6.6.0" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading", { level: 3 })).toHaveText("6.6.0 (2027-01-10)");
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(dialog).toBeHidden();
});

test("the rail collapses to icons, and the browser remembers it", async ({ page }) => {
  await page.goto("/next/time");
  const nav = rail(page);
  await expect(nav.getByText("Time Tracker", { exact: true })).toBeVisible();

  await nav.getByRole("button", { name: "Collapse menu" }).click();
  await expect(nav.getByRole("button", { name: "Expand menu" })).toBeVisible();
  // Icons only, each named by its tooltip.
  await expect(nav.getByText("Time Tracker", { exact: true })).toHaveCount(0);
  await expect(nav.getByRole("link", { name: "Time Tracker" })).toBeVisible();
  expect((await nav.boundingBox())?.width).toBeLessThan(100);

  await page.reload();
  await expect(nav.getByRole("button", { name: "Expand menu" })).toBeVisible();
  await expect(nav.getByText("Time Tracker", { exact: true })).toHaveCount(0);

  await nav.getByRole("button", { name: "Expand menu" }).click();
  await page.reload();
  await expect(nav.getByRole("button", { name: "Collapse menu" })).toBeVisible();
  await expect(nav.getByText("Time Tracker", { exact: true })).toBeVisible();
});

test("the Time Tracker stays in the new app; every other entry loads its NiceGUI page", async ({
  page,
}) => {
  await page.goto("/next/somewhere");
  await expect(page.getByText("This page does not exist.")).toBeVisible();
  const nav = rail(page);
  for (const [label, href] of NICEGUI_PAGES) {
    await expect(nav.getByRole("link", { name: label, exact: true })).toHaveAttribute("href", href);
  }

  // A client-side route: the page is not loaded again.
  const loaded = await page.evaluate(() => performance.timeOrigin);
  await nav.getByRole("link", { name: "Time Tracker" }).click();
  await expect(page).toHaveURL(/\/next\/time$/);
  await expect(page.getByRole("heading", { name: "Time Tracker" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Time Tracker" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(loaded);

  // A NiceGUI page: a full page load.
  await nav.getByRole("link", { name: "Reports", exact: true }).click();
  await expect(page).toHaveURL(/\/reports$/);
  expect(await page.evaluate(() => performance.timeOrigin)).not.toBe(loaded);
});

test("Data Input's flyout opens NiceGUI's entity dialogs", async ({ page }) => {
  await page.goto("/next/time");
  await rail(page).getByRole("button", { name: "Data Input" }).click();
  const menu = page.getByRole("menu");
  for (const [label, entity] of DATA_INPUT) {
    await expect(menu.getByRole("menuitem", { name: label })).toHaveAttribute(
      "href",
      `/time?open=${entity}`,
    );
  }

  await menu.getByRole("menuitem", { name: "Customers" }).click();
  await expect(page).toHaveURL(/\/time\?open=customer$/);
  await expect(page.getByRole("dialog").filter({ hasText: "Customers" })).toBeVisible();
});

test.describe("at a phone's width", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("a top bar with the running timers, the menu as a drawer, one column of cards", async ({
    page,
    request,
  }) => {
    await startTimer(request, await projectId(request, "Tallbacka Bygg", "Website"));
    await page.goto("/next/time");

    const bar = page.getByRole("banner");
    await expect(bar.getByText("WorkTimer")).toBeVisible();
    await expect(rail(page)).toHaveCount(0);
    const timers = bar.getByRole("button", { name: "1 running timer" });
    await timers.click();
    await expect(
      page.getByRole("list", { name: "Running timers" }).getByText("Tallbacka Bygg / Website"),
    ).toBeVisible();
    await page.keyboard.press("Escape");

    await bar.getByRole("button", { name: "Open menu" }).click();
    const drawer = page.getByRole("dialog", { name: "Menu" });
    await expect(drawer.getByRole("link", { name: "Reports", exact: true })).toBeVisible();
    await expect(drawer.getByRole("link", { name: "Time Tracker" })).toBeVisible();
    await drawer.getByRole("button", { name: "Close menu" }).click();
    await expect(drawer).toBeHidden();

    // One column: every card as wide as the others, each below the one before.
    const cards = page.getByRole("region");
    await expect(cards).toHaveCount(5);
    const boxes = await Promise.all((await cards.all()).map((card) => card.boundingBox()));
    for (const [i, box] of boxes.entries()) {
      expect(box?.x).toBe(boxes[0]?.x);
      expect(box?.width).toBe(boxes[0]?.width);
      if (i > 0) expect(box!.y).toBeGreaterThan(boxes[i - 1]!.y + boxes[i - 1]!.height - 1);
    }
    expect(boxes[0]!.width).toBeGreaterThan(300);
    // Nothing wider than the screen.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
  });
});
