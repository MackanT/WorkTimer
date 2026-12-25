/**
 * The B shell around /next/time (spec next-ui-build-1, decisions 9, 21, 24
 * and 25; decision 44 of build 3): the rail collapses and the browser
 * remembers it; it lists config_ui.yml's navigation without Data Input, Log
 * and Documentation, which only NiceGUI has (Log and Documentation are inside
 * Settings: spec next-ui-build-5, D10); the Time Tracker, Board, Reports and
 * Settings entries stay in the new app (spec next-ui-build-4, D10; build 5,
 * D10; build 7, D9) while every other entry loads its NiceGUI page; and at a
 * phone's width (390 px) a top bar with the app's mark (the rail's, spec
 * next-ui-build-6 D6) and the running timers, nothing in it overflowing on any
 * page, the menu as a drawer with the same entries, and the cards in one
 * column.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { discardRunningTimers, noUpdateBadge, projectId, startTimer } from "./global-setup";

/** The rail's NiceGUI entries and the pages they load (config_ui.yml's navigation). */
const NICEGUI_PAGES = [
  ["Query Editor", "/query_editor"],
  ["Notepad", "/notepad"],
] as const;

/** The rail's entries of the new app and their routes. */
const NEW_PAGES = [
  ["Time Tracker", "/next/time"],
  ["Board", "/next/board"],
  ["Reports", "/next/reports"],
  ["Settings", "/next/settings"],
] as const;

/**
 * The rail's entries, in order: config_ui.yml's navigation without Data
 * Input, Log and Documentation.
 */
const ENTRIES = ["Time Tracker", "Board", "Reports", "Query Editor", "Notepad", "Settings"];

test.beforeEach(async ({ page, request }) => {
  await noUpdateBadge(page);
  await discardRunningTimers(request);
});

function rail(page: Page) {
  return page.getByRole("navigation", { name: "Main" });
}

/** The app's mark (Rail.tsx's AppMark) inside `container`: decorative, so found by its attribute. */
function appMark(container: Locator) {
  return container.locator("[data-app-mark]");
}

/** Every /next page's top bar at 390 px: the shell's pages and Settings' sections. */
const PHONE_PAGES = [
  "/next/time",
  "/next/board",
  "/next/board/hierarchy",
  "/next/reports",
  "/next/settings",
  "/next/settings/general",
  "/next/settings/trackers",
  "/next/settings/data",
  "/next/settings/log",
  "/next/settings/help",
];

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
  await expect(appMark(nav)).toBeVisible(); // the mark the phone's top bar shares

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

test("the new app's pages stay in it; the rest load NiceGUI pages", async ({ page }) => {
  await page.goto("/next/somewhere");
  await expect(page.getByText("This page does not exist.")).toBeVisible();
  const nav = rail(page);
  await expect(nav.getByRole("listitem")).toHaveText(ENTRIES);
  for (const gone of ["Data Input", "Log", "Documentation"]) {
    await expect(nav.getByText(gone, { exact: true })).toHaveCount(0);
  }
  for (const [label, href] of [...NICEGUI_PAGES, ...NEW_PAGES]) {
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
  await nav.getByRole("link", { name: "Notepad", exact: true }).click();
  await expect(page).toHaveURL(/\/notepad$/);
  expect(await page.evaluate(() => performance.timeOrigin)).not.toBe(loaded);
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
    await expect(appMark(bar)).toBeVisible();
    await expect(appMark(bar)).toHaveAttribute("aria-hidden", "true");
    await expect(rail(page)).toHaveCount(0);
    const timers = bar.getByRole("button", { name: "1 running timer" });
    await timers.click();
    await expect(
      page.getByRole("list", { name: "Running timers" }).getByText("Tallbacka Bygg / Website"),
    ).toBeVisible();
    await page.keyboard.press("Escape");

    await bar.getByRole("button", { name: "Open menu" }).click();
    const drawer = page.getByRole("dialog", { name: "Menu" });
    await expect(drawer.getByRole("listitem")).toHaveText(ENTRIES);
    await expect(drawer.getByRole("link", { name: "Reports", exact: true })).toBeVisible();
    await expect(drawer.getByRole("link", { name: "Settings", exact: true })).toHaveAttribute(
      "href",
      "/next/settings",
    );
    await expect(drawer.getByRole("link", { name: "Time Tracker" })).toBeVisible();
    await drawer.getByRole("button", { name: "Close menu" }).click();
    await expect(drawer).toBeHidden();

    // One column: every card as wide as the others, each below the one before.
    const cards = page.getByRole("region");
    await expect(cards).toHaveCount(6); // the seed's enabled customers, Demo Helpdesk included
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

  test("every page's top bar: the menu, the mark, the name and the timers in a row, none cut off", async ({
    page,
    request,
  }) => {
    await startTimer(request, await projectId(request, "Tallbacka Bygg", "Website"));
    await startTimer(request, await projectId(request, "Tallbacka Bygg", "Intranet"));

    for (const path of PHONE_PAGES) {
      await page.goto(path);
      const bar = page.getByRole("banner");
      const timers = bar.getByRole("button", { name: "2 running timers" });
      await expect(timers, path).toBeVisible();
      await expect(appMark(bar), path).toBeVisible();

      // Left to right, as the mockup has them, none over the one before it.
      const parts = [
        bar.getByRole("button", { name: "Open menu" }),
        appMark(bar),
        bar.getByText("WorkTimer", { exact: true }),
        timers,
      ];
      const boxes = await Promise.all(parts.map((part) => part.boundingBox()));
      let right = 0;
      for (const box of boxes) {
        expect(box, path).not.toBeNull();
        expect(box!.x, path).toBeGreaterThanOrEqual(right);
        right = box!.x + box!.width;
      }
      // Nothing in the bar (the timers' count included) reaches past it, and
      // the bar neither scrolls sideways nor reaches past the screen.
      const size = await bar.evaluate((element) => ({
        scroll: element.scrollWidth,
        client: element.clientWidth,
        right: element.getBoundingClientRect().right,
        inside: Math.max(
          ...[...element.querySelectorAll("*")].map((child) => child.getBoundingClientRect().right),
        ),
      }));
      expect(size.scroll, path).toBeLessThanOrEqual(size.client);
      expect(size.right, path).toBeLessThanOrEqual(390);
      expect(size.inside, path).toBeLessThanOrEqual(size.right);
    }
  });
});
