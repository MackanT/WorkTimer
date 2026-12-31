/**
 * Settings at /next/settings (spec next-ui-build-5, D10; ticket 05): the
 * rail's one Settings entry opens it in place, on General; each section opens
 * from the list, each in a chunk of its own; an unknown section does not
 * exist; Data shows its three cards in the mockup's order (spec
 * next-ui-build-6 D5, ticket 05), one under another at a phone's width too;
 * on a desktop the list shows the names alone, in 40 px rows (ticket 13, the
 * mockup's); and at a phone's width the list stands alone, in 64 px rows with
 * each name and description, and a section has "‹ Settings" back to it, with
 * nothing wider than the screen.
 *
 * What each section shows is its own spec's (settings-general.spec.ts and the
 * others).
 */
import { expect, test, type Page } from "@playwright/test";
import { discardRunningTimers, noUpdateBadge } from "./global-setup";

/** The sections, in the list's order: their place, name and description. */
const SECTIONS = [
  ["general", "General", "Time zone, targets and the accent colour"],
  ["trackers", "Trackers", "Tracker connections and sync"],
  ["work-items", "Work items", "Form defaults, templates, contacts"],
  ["tags", "Tags", "Tags offered on a new work item"],
  ["data", "Data", "Backups and imports"],
  ["log", "Log", "What WorkTimer did for you, live"],
  ["help", "Help", "Guides, shortcuts, changelog and version"],
] as const;

/** A desktop list's rows: each section's name alone. */
const NAMES = SECTIONS.map(([, name]) => name);

/** A phone list's rows: each section's name and description. */
const ROWS = SECTIONS.map(([, name, description]) => `${name}${description}`);

/** Data's cards, in the mockup's order: each a region its title names. */
const DATA_CARDS = ["Backups", "Import an account", "Import time from Excel"] as const;

test.beforeEach(async ({ page, request }) => {
  await noUpdateBadge(page);
  await discardRunningTimers(request);
});

function sectionList(page: Page) {
  return page.getByRole("navigation", { name: "Settings sections" });
}

/** The open section: the region its heading names. */
function section(page: Page, name: string) {
  return page.getByRole("region", { name, exact: true });
}

/** Records the page's and the sections' chunks as the browser asks for them, by file name. */
function watchChunks(page: Page): string[] {
  const chunks: string[] = [];
  page.on("request", (asked) => {
    const chunk = /\/(SettingsPage|\w+Section)[-.][^/]*\.js$/.exec(asked.url());
    if (chunk) chunks.push(chunk[1]);
  });
  return chunks;
}

test("the rail's Settings opens it in place, on General", async ({ page }) => {
  const chunks = watchChunks(page);
  await page.goto("/next/time");
  await expect(page.getByRole("heading", { level: 1, name: "Time Tracker" })).toBeVisible();
  expect(chunks).toEqual([]);
  const loaded = await page.evaluate(() => performance.timeOrigin);

  const rail = page.getByRole("navigation", { name: "Main" });
  await rail.getByRole("link", { name: "Settings", exact: true }).click();

  await expect(page).toHaveURL(/\/next\/settings$/);
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await expect(rail.getByRole("link", { name: "Settings", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  const links = sectionList(page).getByRole("link");
  await expect(links).toHaveText(NAMES);
  for (const link of await links.all()) {
    expect((await link.boundingBox())?.height).toBe(40);
  }
  await expect(sectionList(page).getByRole("link", { name: "General" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(section(page, "General").getByRole("heading", { level: 2 })).toHaveText("General");
  // The list, 210 px, with the section beside it.
  const list = await sectionList(page).boundingBox();
  const general = await section(page, "General").boundingBox();
  expect(list?.width).toBe(210);
  expect(general!.x).toBeGreaterThan(list!.x + list!.width);
  expect(Math.abs(general!.y - list!.y)).toBeLessThan(1);
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(loaded);
  await expect.poll(() => chunks).toEqual(["SettingsPage", "GeneralSection"]);
});

test("each section opens from the list, in a chunk of its own", async ({ page }) => {
  const chunks = watchChunks(page);
  await page.goto("/next/settings");
  await expect(section(page, "General")).toBeVisible();
  const loaded = await page.evaluate(() => performance.timeOrigin);

  for (const [key, name, description] of [...SECTIONS.slice(1), SECTIONS[0]]) {
    const link = sectionList(page).getByRole("link", { name, exact: true });
    await link.click();

    await expect(page).toHaveURL(new RegExp(`/next/settings/${key}$`));
    const open = section(page, name);
    await expect(open.getByRole("heading", { level: 2 })).toHaveText(name);
    await expect(open).toContainText(description);
    await expect(link).toHaveAttribute("aria-current", "page");
    await expect(sectionList(page).locator("[aria-current]")).toHaveCount(1);
    await expect(page.getByRole("heading", { level: 2 })).toHaveCount(1);
  }

  expect(await page.evaluate(() => performance.timeOrigin)).toBe(loaded);
  // Each once, when it was first shown.
  await expect.poll(() => chunks).toEqual([
    "SettingsPage",
    "GeneralSection",
    "TrackersSection",
    "WorkItemsSection",
    "TagsSection",
    "DataSection",
    "LogSection",
    "HelpSection",
  ]);
});

test("a section's address opens it, and an unknown one does not exist", async ({ page }) => {
  await page.goto("/next/settings/log");
  await expect(section(page, "Log")).toBeVisible();
  await expect(sectionList(page).getByRole("link", { name: "Log" })).toHaveAttribute(
    "aria-current",
    "page",
  );

  await page.goto("/next/settings/help/guide");
  await expect(section(page, "Help")).toBeVisible();

  for (const path of ["/next/settings/nowhere", "/next/settings/general/more"]) {
    await page.goto(path);
    await expect(page.getByText("This page does not exist.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Settings" })).toHaveCount(0);
  }
});

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Where each of Data's cards lies on the page, in the mockup's order; each named by its h3. */
async function dataCards(page: Page): Promise<Box[]> {
  const data = section(page, "Data");
  const cards: Box[] = [];
  for (const name of DATA_CARDS) {
    const card = data.getByRole("region", { name, exact: true });
    await expect(card.getByRole("heading", { level: 3 })).toHaveText(name);
    cards.push((await card.boundingBox())!);
  }
  return cards;
}

/** Expects the cards one under another, in that order, each as wide as the first. */
function expectStacked(cards: Box[]): void {
  for (const [i, card] of cards.entries()) {
    if (i === 0) continue;
    expect(card.y).toBeGreaterThanOrEqual(cards[i - 1].y + cards[i - 1].height);
    expect(card.x).toBe(cards[0].x);
    expect(card.width).toBe(cards[0].width);
  }
}

test("Data shows its three cards, in the mockup's order", async ({ page }) => {
  await page.goto("/next/settings/data");

  const data = section(page, "Data");
  await expect(data.getByRole("heading", { level: 2 })).toHaveText("Data");
  await expect(data).toContainText("Backups and imports");
  expectStacked(await dataCards(page));
  await expect(data.getByRole("link", { name: "Open the old Settings" })).toHaveCount(0);
});

test.describe("at a phone's width", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the list alone in 64 px rows, and a section with ‹ Settings back to it", async ({
    page,
  }) => {
    await page.goto("/next/settings");

    await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
    const links = sectionList(page).getByRole("link");
    await expect(links).toHaveText(ROWS);
    for (const link of await links.all()) {
      expect((await link.boundingBox())?.height).toBeGreaterThanOrEqual(64);
      await expect(link).not.toHaveAttribute("aria-current");
    }
    await expect(page.getByRole("region")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );

    await sectionList(page).getByRole("link", { name: "Log", exact: true }).click();

    await expect(page).toHaveURL(/\/next\/settings\/log$/);
    const log = section(page, "Log");
    await expect(log.getByRole("heading", { level: 2 })).toHaveText("Log");
    await expect(sectionList(page)).toHaveCount(0);
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );

    const back = log.getByRole("link", { name: "Settings", exact: true });
    await expect(back).toHaveAttribute("href", "/next/settings");
    await back.click();

    await expect(page).toHaveURL(/\/next\/settings$/);
    await expect(sectionList(page)).toBeVisible();
    await expect(page.getByRole("region")).toHaveCount(0);
  });

  test("Data's three cards stack, each within the screen", async ({ page }) => {
    await page.goto("/next/settings/data");

    await expect(section(page, "Data").getByRole("heading", { level: 2 })).toHaveText("Data");
    const cards = await dataCards(page);
    expectStacked(cards);
    for (const card of cards) {
      expect(card.x).toBeGreaterThanOrEqual(0);
      expect(card.x + card.width).toBeLessThanOrEqual(390);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
  });
});
