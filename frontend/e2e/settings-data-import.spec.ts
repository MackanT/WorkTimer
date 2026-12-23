/**
 * Settings › Data › Import an account at /next/settings/data (spec
 * next-ui-build-6 D3, D5; ticket 07): a backup taken and downloaded in the
 * test, chosen through "Choose a file…", previews against the account now and
 * imports into the demo account with "Replace everything in this account",
 * showing each customer before and after, the toast, and a "Before import"
 * backup at the top of the backups list; Cancel empties the upload slot and
 * the card starts over; and at a phone's width both tables scroll sideways
 * inside the card.
 *
 * The file is the demo account's own backup, so the import brings back what
 * the account holds and every customer's numbers match. A replace gives the
 * account's rows new ids (as a restore does), so no spec keeps one across
 * tests. Each test leaves nothing waiting in the slot (afterEach's Cancel).
 */
import {
  expect,
  test,
  type APIRequestContext,
  type Locator,
  type Page,
  type Response,
  type TestInfo,
} from "@playwright/test";
import { writeFileSync } from "node:fs";
import type { components } from "../src/api/schema";
import { discardRunningTimers, noUpdateBadge } from "./global-setup";

type AccountImported = components["schemas"]["AccountImported"];
type Backup = components["schemas"]["Backup"];
type DataCounts = components["schemas"]["DataCounts"];
type ImportPreview = components["schemas"]["ImportPreview"];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The five rows the preview compares, by their counts' keys. */
const ROWS = [
  ["Customers", "customers"],
  ["Projects", "projects"],
  ["Time entries", "time_entries"],
  ["Trackers", "trackers"],
  ["Saved queries", "saved_queries"],
] as const;

const NOTHING_WRITTEN = "nothing is written until you import";
const REPLACE = "Replace everything in this account";
const REPLACE_HELP =
  "Your account already has data, so the file replaces it. A backup of what you have now is " +
  "saved first.";
const RESULT = "Each customer in the file and in your account now";
const MATCHED = "Every customer's numbers match: entries, hours and cost.";

test.beforeEach(async ({ page, request }) => {
  await noUpdateBadge(page);
  // A backup without a running timer: nothing restarts on the import.
  await discardRunningTimers(request);
});

test.afterEach(async ({ request }) => {
  // Nothing left waiting for the next test.
  expect((await request.delete("/api/data/import")).status()).toBe(204);
});

async function json<T>(response: Awaited<ReturnType<APIRequestContext["get"]>>): Promise<T> {
  if (!response.ok()) {
    throw new Error(`${response.url()} answered ${response.status()}: ${await response.text()}`);
  }
  return (await response.json()) as T;
}

/** A backup taken through the API. */
async function backUp(request: APIRequestContext): Promise<Backup> {
  return json<Backup>(await request.post("/api/data/backups"));
}

async function backups(request: APIRequestContext): Promise<Backup[]> {
  return json<Backup[]>(await request.get("/api/data/backups"));
}

/** `backup` downloaded through the API, saved under its name in the test's folder. */
async function saved(request: APIRequestContext, backup: Backup, info: TestInfo): Promise<string> {
  const response = await request.get(`/api/data/backups/${encodeURIComponent(backup.name)}`);
  expect(response.status()).toBe(200);
  const path = info.outputPath(backup.name);
  writeFileSync(path, await response.body());
  return path;
}

/**
 * When a backup was written, as the backups list shows it: the API's time in
 * the user's zone, "23 Dec 2026, 15:31".
 */
function when(backup: Backup): string {
  const [, year, month, day, hour, minute] = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(
    backup.created,
  )!;
  return `${Number(day)} ${MONTHS[Number(month) - 1]} ${year}, ${hour}:${minute}`;
}

/** A file's size as the card writes it: "418 KB", "12.4 MB". */
function size(bytes: number): string {
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.max(1, Math.round(kb)).toLocaleString("en-US")} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

function counted(n: number, one: string, many: string): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/** The toast after an import that took a backup first. */
function importedText(counts: DataCounts): string {
  return (
    `Imported ${counted(counts.customers, "customer", "customers")}, ` +
    `${counted(counts.projects, "project", "projects")} and ` +
    `${counted(counts.time_entries, "time entry", "time entries")}. ` +
    "What you had is saved as a backup first."
  );
}

function card(page: Page) {
  return page.getByRole("region", { name: "Import an account", exact: true });
}

function backupsTable(page: Page) {
  return page
    .getByRole("region", { name: "Backups", exact: true })
    .getByRole("table", { name: "Your backups, newest first" });
}

function countsTable(page: Page) {
  return card(page).getByRole("table", { name: "In the file and in your account now" });
}

/** A notification (the shell's toasts are list items named by their text). */
function notification(page: Page, text: string) {
  return page.getByRole("listitem", { name: text });
}

async function openData(page: Page) {
  await page.goto("/next/settings/data");
  await expect(card(page).getByRole("heading", { level: 3 })).toHaveText("Import an account");
}

/** Chooses `path` through "Choose a file…" and answers the preview the upload got. */
async function choose(page: Page, path: string): Promise<ImportPreview> {
  const uploaded = page.waitForResponse(
    (response: Response) =>
      new URL(response.url()).pathname === "/api/data/import" &&
      response.request().method() === "POST",
  );
  const chooser = page.waitForEvent("filechooser");
  await card(page).getByRole("button", { name: "Choose a file…" }).click();
  await (await chooser).setFiles(path);
  const response = await uploaded;
  expect(response.status()).toBe(200);
  await expect(card(page)).toContainText(NOTHING_WRITTEN);
  return (await response.json()) as ImportPreview;
}

/** Ticks Replace everything, clicks Import, and answers what the import did. */
async function importReplacing(page: Page): Promise<AccountImported> {
  const button = card(page).getByRole("button", { name: "Import", exact: true });
  await expect(button).toBeDisabled();
  await card(page).getByRole("checkbox", { name: REPLACE }).check();
  await expect(button).toBeEnabled();
  const answered = page.waitForResponse(
    (response: Response) =>
      new URL(response.url()).pathname === "/api/data/import/confirm" &&
      response.request().method() === "POST",
  );
  await button.click();
  const response = await answered;
  expect(response.status()).toBe(200);
  return (await response.json()) as AccountImported;
}

/** Whether the slot is empty: confirm then finds no file (and imports nothing). */
async function expectNothingWaiting(request: APIRequestContext) {
  const response = await request.post("/api/data/import/confirm", { data: { replace: false } });
  expect(response.status()).toBe(404);
  expect(await response.json()).toEqual({ detail: "No file is waiting: choose one first" });
}

test("a backup downloaded in the test imports, replacing everything", async ({
  page,
  request,
}, testInfo) => {
  const backup = await backUp(request);
  await openData(page);
  await expect(card(page)).toContainText(
    "From a WorkTimer backup (.json.gz), an older WorkTimer's database (.db), or a zip of a 5.x " +
      "install with its notes and settings. Up to 95 MB.",
  );
  // Downloaded from its row, as anyone would.
  const downloading = page.waitForEvent("download");
  await backupsTable(page)
    .getByRole("row")
    .filter({ hasText: backup.name })
    .getByRole("link", { name: `Download the backup of ${when(backup)}` })
    .click();
  const download = await downloading;
  const file = testInfo.outputPath(download.suggestedFilename());
  await download.saveAs(file);

  const preview = await choose(page, file);

  expect(preview.kind).toBe("v6 export");
  expect(preview.account_empty).toBe(false);
  expect(preview.problems).toEqual([]);
  expect(preview.file).toEqual(preview.now);
  // The first line names the file's kind, as NiceGUI's preview does.
  await expect(card(page)).toContainText(
    `WorkTimer backup · ${backup.name} · ${size(backup.size)} · ${NOTHING_WRITTEN}`,
  );
  const counts = countsTable(page);
  await expect(counts.getByRole("columnheader")).toHaveText(["In the file", "In your account now"]);
  for (const [label, key] of ROWS) {
    const n = preview.file[key].toLocaleString("en-US");
    await expect(counts.getByRole("row").filter({ hasText: label })).toHaveText(`${label}${n}${n}`);
  }
  await expect(card(page)).toContainText(
    "Your notes and settings stay as they are. No problems found.",
  );
  const replace = card(page).getByRole("checkbox", { name: REPLACE });
  await expect(replace).not.toBeChecked();
  await expect(replace).toHaveAccessibleDescription(REPLACE_HELP);

  const imported = await importReplacing(page);

  // Each customer before and after, and its match line.
  expect(imported.matched).toBe(true);
  expect(imported.counts).toEqual(preview.file);
  const result = card(page).getByRole("table", { name: RESULT });
  await expect(result).toBeVisible();
  await expect(card(page)).toContainText(MATCHED);
  expect(imported.customers.length).toBeGreaterThan(0);
  for (const customer of imported.customers) {
    const name = customer.customer ?? "No customer";
    const row = result
      .getByRole("row")
      .filter({ has: page.getByRole("rowheader", { name, exact: true }) });
    await expect(row.getByRole("cell").last()).toHaveText("Yes");
  }
  await expect(notification(page, importedText(imported.counts))).toBeVisible();
  // What the account held is saved first, tagged, at the top of the list.
  expect(imported.before_import?.tag).toBe("before-import");
  expect(imported.before_import?.name).toMatch(/_before-import\.json\.gz$/);
  const first = backupsTable(page).getByRole("row").nth(1);
  await expect(first).toContainText(imported.before_import!.name);
  await expect(first).toContainText("Before import");
  expect((await backups(request))[0]).toEqual(imported.before_import);
  // The card offers the next file, and nothing waits any more.
  await expect(card(page).getByRole("button", { name: "Choose a file…" })).toBeEnabled();
  await expect(card(page)).not.toContainText(NOTHING_WRITTEN);
  await expectNothingWaiting(request);
});

test("Cancel empties the slot, and the card starts over", async ({ page, request }, testInfo) => {
  const file = await saved(request, await backUp(request), testInfo);
  await openData(page);
  await choose(page, file);
  await expect(countsTable(page)).toBeVisible();

  const cancelled = page.waitForResponse(
    (response: Response) =>
      new URL(response.url()).pathname === "/api/data/import" &&
      response.request().method() === "DELETE",
  );
  await card(page).getByRole("button", { name: "Cancel" }).click();
  expect((await cancelled).status()).toBe(204);

  await expect(card(page).getByRole("button", { name: "Choose a file…" })).toBeEnabled();
  await expect(card(page).getByRole("table")).toHaveCount(0);
  await expect(card(page).getByRole("checkbox")).toHaveCount(0);
  await expect(card(page)).not.toContainText(NOTHING_WRITTEN);
  await expectNothingWaiting(request);
});

test.describe("at a phone's width", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  /** Whether `table` scrolls sideways inside the card, and the page does not. */
  async function scrollsInsideCard(page: Page, table: Locator) {
    const box = (await card(page).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    const scroll = table.locator("xpath=..");
    const sizes = await scroll.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      overflowX: getComputedStyle(element).overflowX,
    }));
    expect(sizes.overflowX).toBe("auto");
    expect(sizes.scrollWidth).toBeGreaterThan(sizes.clientWidth);
    const scrollBox = (await scroll.boundingBox())!;
    expect(scrollBox.x).toBeGreaterThanOrEqual(box.x);
    expect(scrollBox.x + scrollBox.width).toBeLessThanOrEqual(box.x + box.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
  }

  test("the preview and the result tables scroll sideways inside the card", async ({
    page,
    request,
  }, testInfo) => {
    const file = await saved(request, await backUp(request), testInfo);
    await openData(page);

    await choose(page, file);

    await expect(countsTable(page)).toBeVisible();
    await scrollsInsideCard(page, countsTable(page));
    for (const name of ["Cancel", "Import"]) {
      const button = (await card(page).getByRole("button", { name, exact: true }).boundingBox())!;
      expect(button.x).toBeGreaterThanOrEqual(0);
      expect(button.x + button.width).toBeLessThanOrEqual(390);
    }

    await importReplacing(page);

    const result = card(page).getByRole("table", { name: RESULT });
    await expect(result).toBeVisible();
    await scrollsInsideCard(page, result);
  });
});
