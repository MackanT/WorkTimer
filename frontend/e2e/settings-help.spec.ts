/**
 * Settings › Help at /next/settings/help (spec next-ui-build-5 D9, D14; ticket
 * 09): About's version, the owner's update status and the GitHub links in a
 * new tab; each of the five docs opens at its address, its # an h3 under the
 * section's h2 (spec next-ui-build-6 D6); a Guide anchor
 * scrolls to its heading, as an address with a hash does; the Guide's Excel
 * import link lands on that doc, and its Settings › Data link on the Data
 * section; react-markdown loads with Help alone; and at a phone's width
 * nothing is wider than the screen: tables and code scroll inside the doc.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { noUpdateBadge } from "./global-setup";

type About = components["schemas"]["About"];
type HelpDoc = components["schemas"]["HelpDoc"];
type HelpDocText = components["schemas"]["HelpDocText"];

const PHONE_WIDTH = 390;

async function get<T>(request: APIRequestContext, path: string): Promise<T> {
  const response = await request.get(path);
  if (!response.ok()) throw new Error(`${path} answered ${response.status()}`);
  return (await response.json()) as T;
}

/** A doc's first heading, as written: the title its page shows first. */
function firstHeading(markdown: string): string {
  const found = /^#{1,6}\s+(.+?)\s*#*$/m.exec(markdown);
  if (!found) throw new Error("The doc has no heading");
  return found[1];
}

function help(page: Page) {
  return page.getByRole("region", { name: "Help", exact: true });
}

function about(page: Page) {
  return page.getByRole("region", { name: "About", exact: true });
}

function docTabs(page: Page) {
  return page.getByRole("navigation", { name: "Documents" });
}

function doc(page: Page, label: string) {
  return page.getByRole("article", { name: label, exact: true });
}

test.beforeEach(async ({ page }) => {
  await noUpdateBadge(page);
});

test("Help opens at its address, About with the version and GitHub's pages", async ({
  page,
  context,
  request,
}) => {
  const answer = await get<About>(request, "/api/help/about");
  // The new tab's page is answered here: the test never reaches GitHub.
  await context.route("https://github.com/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<title>GitHub</title>" }),
  );
  await page.goto("/next/settings/help");

  await expect(help(page).getByRole("heading", { level: 2 })).toHaveText("Help");
  await expect(help(page)).toContainText("Guides, shortcuts, changelog and version");
  await expect(about(page)).toContainText(`WorkTimer ${answer.version}`);
  // The e2e app is single-user: its user is the owner.
  await expect(about(page)).toContainText("Up to date");
  await expect(about(page)).toContainText("Only you see the update status: you run the server.");

  for (const [name, href] of [
    ["Report a bug", answer.bug_url],
    ["Request a feature", answer.feature_url],
  ]) {
    const link = about(page).getByRole("link", { name, exact: true });
    await expect(link).toHaveAttribute("href", href);
    await expect(link).toHaveAttribute("target", "_blank");
    const [opened] = await Promise.all([context.waitForEvent("page"), link.click()]);
    await opened.waitForLoadState();
    expect(opened.url()).toBe(new URL(href).href);
    await opened.close();
  }
  await expect(page).toHaveURL(/\/next\/settings\/help$/);
});

test("the owner sees a newer version, or that the check is unavailable", async ({ page }) => {
  await page.route("**/api/update", (route) =>
    route.fulfill({ json: { available: true, latest: "99.0.0", current: "6.9.0" } }),
  );
  await page.goto("/next/settings/help");
  await expect(about(page)).toContainText("v99.0.0 available — update with git pull");

  await page.unrouteAll();
  await page.route("**/api/update", (route) =>
    route.fulfill({ status: 500, json: { detail: "Broken" } }),
  );
  await page.reload();
  await expect(about(page)).toContainText("Update check unavailable");
  await expect(about(page)).not.toContainText("Up to date");
});

test("each doc opens at its address, under its tab", async ({ page, request }) => {
  const listed = await get<HelpDoc[]>(request, "/api/help/docs");
  expect(listed.map((listedDoc) => listedDoc.key)).toEqual([
    "info",
    "excel_import",
    "shortcuts",
    "changelog",
    "tracker_contacts",
  ]);
  await page.goto("/next/settings/help");
  await expect(doc(page, "Guide")).toBeVisible();
  await expect(help(page)).toContainText(
    "These still describe the old pages. They're rewritten for the new app at 7.0.0.",
  );

  // Last to first, so each click opens another doc than the one shown.
  for (const { key, label } of [...listed].reverse()) {
    const { markdown } = await get<HelpDocText>(request, `/api/help/docs/${key}`);
    const tab = docTabs(page).getByRole("link", { name: label, exact: true });
    await tab.click();

    await expect(page).toHaveURL(new RegExp(`/next/settings/help/${key}$`));
    await expect(tab).toHaveAttribute("aria-current", "page");
    await expect(doc(page, label).getByRole("heading").first()).toHaveText(
      firstHeading(markdown),
    );
    // Its # is one level below the section's h2: each doc's one h3 (D6).
    await expect(doc(page, label).getByRole("heading", { level: 3 })).toHaveText([
      firstHeading(markdown),
    ]);
  }

  // An address of its own opens the doc at once.
  await page.goto("/next/settings/help/shortcuts");
  await expect(doc(page, "Shortcuts")).toBeVisible();
  await expect(docTabs(page).getByRole("link", { name: "Shortcuts" })).toHaveAttribute(
    "aria-current",
    "page",
  );
});

test("a Guide anchor scrolls to its heading", async ({ page }) => {
  await page.goto("/next/settings/help");
  const guide = doc(page, "Guide");
  const heading = guide.getByRole("heading", { name: "Running it yourself", exact: true });
  await expect(heading).toBeAttached();
  await expect(heading).not.toBeInViewport();

  await guide.getByRole("link", { name: "Running it yourself", exact: true }).first().click();

  await expect(page).toHaveURL(/\/next\/settings\/help#running-it-yourself$/);
  await expect(heading).toBeInViewport();
});

test("a page opened with a hash scrolls to its heading", async ({ page }) => {
  await page.goto("/next/settings/help/info#your-data");

  await expect(
    doc(page, "Guide").getByRole("heading", { name: "Your data", exact: true }),
  ).toBeInViewport();
});

test("the Guide's Excel import link lands on its doc, and that doc's on Data", async ({
  page,
}) => {
  await page.goto("/next/settings/help");
  const guide = doc(page, "Guide");
  await guide.getByRole("link", { name: "Documentation → Excel import" }).first().click();

  await expect(page).toHaveURL(/\/next\/settings\/help\/excel_import$/);
  const excel = doc(page, "Excel import");
  await expect(excel.getByRole("heading").first()).toHaveText("Import time from Excel");
  await expect(docTabs(page)).toBeInViewport();

  await excel.getByRole("link", { name: "Settings → Data → Import time from Excel" }).click();
  await expect(page).toHaveURL(/\/next\/settings\/data$/);
  await expect(page.getByRole("region", { name: "Data", exact: true })).toBeVisible();
});

test("the Guide's link to GitHub opens in a new tab", async ({ page }) => {
  await page.goto("/next/settings/help");

  const readme = doc(page, "Guide").getByRole("link", { name: "README on GitHub" });
  await expect(readme).toHaveAttribute("href", /^https:\/\/github\.com\//);
  await expect(readme).toHaveAttribute("target", "_blank");
});

test("react-markdown loads with Help, never with the Time Tracker", async ({ page }) => {
  const chunks: string[] = [];
  page.on("request", (asked) => {
    if (/\/markdown-[^/]*\.js$/.test(new URL(asked.url()).pathname)) chunks.push(asked.url());
  });

  await page.goto("/next/time");
  await expect(page.getByRole("heading", { level: 1, name: "Time Tracker" })).toBeVisible();
  await page.goto("/next/settings/general");
  await expect(page.getByRole("region", { name: "Time zone", exact: true })).toBeVisible();
  expect(chunks).toEqual([]);

  await page.goto("/next/settings/help");
  await expect(doc(page, "Guide")).toBeVisible();
  await expect.poll(() => chunks.length).toBeGreaterThan(0);
});

test.describe("at a phone's width", () => {
  test.use({ viewport: { width: PHONE_WIDTH, height: 844 } });

  async function pageWidth(page: Page): Promise<number> {
    return page.evaluate(() => document.documentElement.scrollWidth);
  }

  test("About, the tabs and every doc fit the screen", async ({ page, request }) => {
    const listed = await get<HelpDoc[]>(request, "/api/help/docs");
    for (const { key, label } of listed) {
      await page.goto(`/next/settings/help/${key}`);
      await expect(doc(page, label)).toBeVisible();
      expect(await pageWidth(page)).toBeLessThanOrEqual(PHONE_WIDTH);
    }

    for (const element of [
      about(page),
      about(page).getByRole("link", { name: "Report a bug" }),
      about(page).getByRole("link", { name: "Request a feature" }),
      ...(await docTabs(page).getByRole("link").all()),
    ]) {
      const box = await element.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(PHONE_WIDTH);
    }
  });

  test("a table and a code block scroll sideways inside the doc", async ({ page }) => {
    await page.goto("/next/settings/help/shortcuts");
    const table = doc(page, "Shortcuts").locator("[data-table-scroll]").first();
    await expect(table).toBeVisible();
    const scrolls = await table.evaluate((box) => ({
      overflow: getComputedStyle(box).overflowX,
      wider: box.scrollWidth > box.clientWidth,
      right: box.getBoundingClientRect().right,
    }));
    expect(scrolls.overflow).toBe("auto");
    expect(scrolls.wider).toBe(true);
    expect(scrolls.right).toBeLessThanOrEqual(PHONE_WIDTH);

    await page.goto("/next/settings/help/tracker_contacts");
    const code = doc(page, "Tracker Contacts").locator("pre").first();
    await expect(code).toBeVisible();
    expect(await code.evaluate((pre) => getComputedStyle(pre).overflowX)).toBe("auto");
    const box = await code.boundingBox();
    expect(box!.x + box!.width).toBeLessThanOrEqual(PHONE_WIDTH);
    expect(await pageWidth(page)).toBeLessThanOrEqual(PHONE_WIDTH);
  });
});
