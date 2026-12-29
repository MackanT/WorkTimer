/**
 * The Board's toolbar at /next/board (spec next-ui-build-7 D9; ticket 13), on
 * the seed's Demo trackers: the three tabs with their customers' dots, each
 * with its own type chips; Combined with the level chips, hiding the tabs; a
 * search with Incl. done beside it; Sync now, "Syncing…" until it ends, then
 * notified, with the board loaded again; a reload that keeps the tab and
 * Combined; and at a phone's width the tabs scrolling sideways inside the
 * screen.
 *
 * The specs share one seeded database. Nothing here changes it: the choices
 * live in this test's browser (each test starts with none), and Sync now
 * fetches the Demo tracker's made-up items again.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { noUpdateBadge } from "./global-setup";

type SyncStatus = components["schemas"]["SyncStatus"];

const HELPDESK = "Demo Helpdesk";
const WEBSHOP = "Demo Webshop · Webshop";
const PLATFORM = "Demo Webshop · Data Platform";

/** The seed's colours (scripts/seed_demo.py), as the browser computes them. */
const HELPDESK_DOT = "rgb(167, 139, 250)"; // #a78bfa
const WEBSHOP_DOT = "rgb(163, 230, 53)"; // #a3e635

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

function chips(page: Page, group: "Type" | "Level") {
  return page.getByRole("group", { name: group, exact: true }).getByRole("button");
}

function chip(page: Page, group: "Type" | "Level", name: string) {
  return page.getByRole("group", { name: group, exact: true }).getByRole("button", { name });
}

function combined(page: Page) {
  return page.getByRole("checkbox", { name: "Combined" });
}

function search(page: Page) {
  return page.getByRole("searchbox", { name: "Search the board" });
}

/** The Board, its tabs shown (the trackers connected and the first sync done). */
async function openBoard(page: Page) {
  await page.goto("/next/board");
  await expect(page.getByRole("heading", { level: 1, name: "Board" })).toBeVisible();
  await expect(tablist(page)).toBeVisible({ timeout: SYNC_TIMEOUT });
}

/** The sync's status (GET /api/tracker/sync). */
async function syncStatus(request: APIRequestContext): Promise<SyncStatus> {
  const response = await request.get("/api/tracker/sync");
  expect(response.ok()).toBe(true);
  return (await response.json()) as SyncStatus;
}

/** "Synced at HH:MM": the last sync that ended, incremental or full, in the user's zone. */
function syncedText(status: SyncStatus): string {
  const times = [status.last_sync, status.last_full_sync].filter((time) => time !== null);
  expect(times.length).toBeGreaterThan(0);
  const last = times.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
  return `Synced at ${last.slice(11, 16)}`;
}

test("the three tabs with their dots, each tab with its own type chips", async ({ page }) => {
  await openBoard(page);

  const tabs = tablist(page).getByRole("tab");
  await expect(tabs).toHaveCount(3);
  await expect(tabs.nth(0)).toHaveAccessibleName(HELPDESK);
  await expect(tabs.nth(1)).toHaveAccessibleName(WEBSHOP);
  await expect(tabs.nth(2)).toHaveAccessibleName(PLATFORM);
  await expect(tab(page, HELPDESK).locator("[data-dot]").first()).toHaveCSS(
    "background-color",
    HELPDESK_DOT,
  );
  for (const name of [WEBSHOP, PLATFORM]) {
    await expect(tab(page, name).locator("[data-dot]").first()).toHaveCSS(
      "background-color",
      WEBSHOP_DOT,
    );
  }
  await expect(page.getByText("Not connected", { exact: true })).toHaveCount(0);

  // The first tab, on its preferred type.
  await expect(tab(page, HELPDESK)).toHaveAttribute("aria-selected", "true");
  await expect(chips(page, "Type")).toHaveText(["Sub-task", "Story", "Epic"]);
  await expect(chip(page, "Type", "Story")).toHaveAttribute("aria-pressed", "true");

  // Another tab: its own types; the type stays where the new tab has it.
  await tab(page, WEBSHOP).click();
  await expect(tab(page, WEBSHOP)).toHaveAttribute("aria-selected", "true");
  await expect(chips(page, "Type")).toHaveText(["Task", "User Story", "Feature", "Epic"]);
  await expect(chip(page, "Type", "User Story")).toHaveAttribute("aria-pressed", "true");
  await chip(page, "Type", "Task").click();
  await expect(chip(page, "Type", "Task")).toHaveAttribute("aria-pressed", "true");

  await tab(page, PLATFORM).click();
  await expect(chips(page, "Type")).toHaveText(["Task", "Issue", "Epic"]);
  await expect(chip(page, "Type", "Task")).toHaveAttribute("aria-pressed", "true");

  await tab(page, HELPDESK).click();
  await expect(chip(page, "Type", "Story")).toHaveAttribute("aria-pressed", "true");
});

test("Combined shows the level chips instead of the types, and hides the tabs", async ({
  page,
}) => {
  await openBoard(page);
  await expect(combined(page)).not.toBeChecked();

  await combined(page).check();

  await expect(tablist(page)).toHaveCount(0);
  await expect(page.getByRole("group", { name: "Type", exact: true })).toHaveCount(0);
  await expect(chips(page, "Level")).toHaveText(["Epics", "Features", "Working items", "Tasks"]);
  await expect(chip(page, "Level", "Working items")).toHaveAttribute("aria-pressed", "true");
  await chip(page, "Level", "Epics").click();
  await expect(chip(page, "Level", "Epics")).toHaveAttribute("aria-pressed", "true");
  await expect(chip(page, "Level", "Working items")).toHaveAttribute("aria-pressed", "false");

  // The Hierarchy is a tab's tree: its tabs show, and Combined is the Board's.
  await page.getByRole("group", { name: "View" }).getByRole("button", { name: "Hierarchy" }).click();
  await expect(page).toHaveURL(/\/next\/board\/hierarchy$/);
  await expect(tab(page, HELPDESK)).toHaveAttribute("aria-selected", "true");
  await expect(combined(page)).toHaveCount(0);
  await page.getByRole("group", { name: "View" }).getByRole("button", { name: "Board" }).click();
  await expect(combined(page)).toBeChecked();
  await expect(tablist(page)).toHaveCount(0);

  await combined(page).uncheck();

  await expect(tab(page, HELPDESK)).toHaveAttribute("aria-selected", "true");
  await expect(chip(page, "Type", "Story")).toHaveAttribute("aria-pressed", "true");
});

test("a search, with Incl. done beside it only while there is one", async ({ page }) => {
  await openBoard(page);
  await expect(search(page)).toHaveAttribute("placeholder", "Title, #id, assignee, parent…");
  const done = page.getByRole("checkbox", { name: "Incl. done" });
  await expect(done).toHaveCount(0);

  await search(page).fill("#101");

  await expect(done).toBeVisible();
  await expect(done).not.toBeChecked();
  await done.check();
  await expect(done).toBeChecked();
  // The search stays with another tab.
  await tab(page, WEBSHOP).click();
  await expect(search(page)).toHaveValue("#101");
  await expect(done).toBeChecked();

  await search(page).fill("");

  await expect(done).toHaveCount(0);
});

test("Sync now reads Syncing… until it ends, then notifies and loads the board again", async ({
  page,
  request,
}) => {
  await openBoard(page);
  const syncNow = page.getByRole("button", { name: /^(Sync now|Syncing…)$/ });
  await expect(syncNow).toHaveText("Sync now");
  await expect(syncNow).toBeEnabled({ timeout: SYNC_TIMEOUT });
  await expect(page.getByText(syncedText(await syncStatus(request)))).toBeVisible();
  const boardAsked: string[] = [];
  page.on("request", (sent) => {
    if (new URL(sent.url()).pathname === "/api/board") boardAsked.push(sent.method());
  });

  const started = page.waitForRequest(
    (sent) => sent.method() === "POST" && new URL(sent.url()).pathname === "/api/tracker/sync",
  );
  await syncNow.click();
  expect((await started).postDataJSON()).toEqual({ full: false });

  await expect(syncNow).toHaveText("Syncing…");
  await expect(syncNow).toBeDisabled();
  await expect(page.getByRole("listitem", { name: "Sync done" })).toBeVisible({
    timeout: SYNC_TIMEOUT,
  });
  await expect(syncNow).toHaveText("Sync now");
  await expect(syncNow).toBeEnabled();
  await expect(page.getByText(syncedText(await syncStatus(request)))).toBeVisible();
  // It ended: the board's data was asked for again.
  await expect.poll(() => boardAsked.length).toBeGreaterThan(0);
});

test("a reload keeps the tab and Combined", async ({ page }) => {
  await openBoard(page);
  await tab(page, PLATFORM).click();
  await combined(page).check();
  await chip(page, "Level", "Features").click();

  await page.reload();

  await expect(combined(page)).toBeChecked({ timeout: SYNC_TIMEOUT });
  await expect(chip(page, "Level", "Features")).toHaveAttribute("aria-pressed", "true");
  await combined(page).uncheck();
  await expect(tab(page, PLATFORM)).toHaveAttribute("aria-selected", "true");
  await expect(chip(page, "Type", "Issue")).toHaveAttribute("aria-pressed", "true");

  // Unticked, and the tab remembered: a reload opens on it, not Combined.
  await page.reload();

  await expect(tab(page, PLATFORM)).toHaveAttribute("aria-selected", "true", {
    timeout: SYNC_TIMEOUT,
  });
  await expect(combined(page)).not.toBeChecked();
});

test.describe("at a phone's width", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the tabs scroll sideways inside the screen, the filters wrap inside it", async ({
    page,
  }) => {
    await openBoard(page);

    const list = await tablist(page).boundingBox();
    expect(list!.x).toBeGreaterThanOrEqual(0);
    expect(list!.x + list!.width).toBeLessThanOrEqual(390);
    // Wider than the screen, so it scrolls: its last tab is out of view at first.
    expect(
      await tablist(page).evaluate((element) => element.scrollWidth > element.clientWidth),
    ).toBe(true);
    await expect(tab(page, PLATFORM)).not.toBeInViewport({ ratio: 1 });

    await tab(page, PLATFORM).click();

    await expect(tab(page, PLATFORM)).toHaveAttribute("aria-selected", "true");
    await expect(tab(page, PLATFORM)).toBeInViewport();
    expect(await tablist(page).evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);

    // The filters and the sync line inside the screen.
    for (const part of [
      search(page),
      combined(page),
      page.getByRole("button", { name: /^(Sync now|Syncing…)$/ }),
    ]) {
      const box = await part.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    }
    // Nothing wider than the screen.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
  });
});
