/**
 * Settings › Data › Backups at /next/settings/data (spec next-ui-build-6 D1,
 * D2, D5; ticket 06): Back up now takes a backup and the list shows it at the
 * top; a row's download saves the file under its name; Restore of a backup
 * taken in the test, after a change, asks in its alert dialog with the account
 * now beside the backup, and brings the account's counts back, with a "Before
 * restore" backup of what it held listed first; and at a phone's width the
 * table scrolls sideways inside its card and the dialog fits the screen.
 *
 * The change a restore undoes is a timer started through the API after the
 * backup: one more time entry in the account, and a running timer, both gone
 * once the backup is back. A restore gives the account's rows new ids, so the
 * specs ask for ids when they need them (global-setup.ts's projectId), never
 * keeping one across tests.
 */
import { expect, test, type APIRequestContext, type Page, type Response } from "@playwright/test";
import { readFileSync } from "node:fs";
import type { components } from "../src/api/schema";
import {
  discardRunningTimers,
  noUpdateBadge,
  projectId,
  runningTimers,
  startTimer,
} from "./global-setup";

type Backup = components["schemas"]["Backup"];
type RestorePreview = components["schemas"]["RestorePreview"];
type Restored = components["schemas"]["Restored"];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The five rows the Restore dialog compares, by their counts' keys. */
const ROWS = [
  ["Customers", "customers"],
  ["Projects", "projects"],
  ["Time entries", "time_entries"],
  ["Trackers", "trackers"],
  ["Saved queries", "saved_queries"],
] as const;

test.beforeEach(async ({ page, request }) => {
  await noUpdateBadge(page);
  await discardRunningTimers(request);
});

test.afterEach(async ({ request }) => {
  await discardRunningTimers(request);
});

/**
 * When a backup was written, as its row shows it: the API's time in the
 * user's zone, "23 Dec 2026, 15:31".
 */
function when(backup: Backup): string {
  const [, year, month, day, hour, minute] = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(
    backup.created,
  )!;
  return `${Number(day)} ${MONTHS[Number(month) - 1]} ${year}, ${hour}:${minute}`;
}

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

async function preview(request: APIRequestContext, backup: Backup): Promise<RestorePreview> {
  return json<RestorePreview>(
    await request.get(`/api/data/backups/${encodeURIComponent(backup.name)}/restore`),
  );
}

function card(page: Page) {
  return page.getByRole("region", { name: "Backups", exact: true });
}

function table(page: Page) {
  return card(page).getByRole("table", { name: "Your backups, newest first" });
}

/** A backup's row, found by its file name. */
function row(page: Page, backup: Backup) {
  return table(page).getByRole("row").filter({ hasText: backup.name });
}

/** A notification (the shell's toasts are list items named by their text). */
function notification(page: Page, text: string) {
  return page.getByRole("listitem", { name: text });
}

function restoreDialog(page: Page, backup: Backup) {
  return page.getByRole("alertdialog", { name: `Restore the backup of ${when(backup)}?` });
}

async function openData(page: Page) {
  await page.goto("/next/settings/data");
  await expect(card(page).getByRole("heading", { level: 3 })).toHaveText("Backups");
}

/** Clicks Back up now and answers the new backup's entry. */
async function backUpNow(page: Page): Promise<Backup> {
  const answered = page.waitForResponse(
    (response: Response) =>
      new URL(response.url()).pathname === "/api/data/backups" &&
      response.request().method() === "POST",
  );
  await card(page).getByRole("button", { name: "Back up now" }).click();
  const response = await answered;
  expect(response.status()).toBe(201);
  return (await response.json()) as Backup;
}

test("Back up now takes a backup, and the list shows it at the top", async ({ page, request }) => {
  await openData(page);
  await expect(card(page)).toContainText(
    "Everything in your account: customers and their rates, projects, time entries, bonuses, " +
      "trackers, work items and saved queries. The 10 newest are kept.",
  );

  const backup = await backUpNow(page);

  await expect(notification(page, "Backup saved")).toBeVisible();
  expect(backup.name).toMatch(/^worktimer_\d{4}-\d{2}-\d{2}_\d{6}\.json\.gz$/);
  expect(backup.tag).toBeNull();
  const first = table(page).getByRole("row").nth(1);
  await expect(first).toContainText(backup.name);
  await expect(first).toContainText(when(backup));
  await expect(first.locator("time")).toHaveAttribute("datetime", backup.created);
  expect((await backups(request))[0]).toEqual(backup);
});

test("a row's download saves the backup under its file name", async ({ page, request }) => {
  const backup = await backUp(request);
  await openData(page);

  const downloading = page.waitForEvent("download");
  await row(page, backup)
    .getByRole("link", { name: `Download the backup of ${when(backup)}` })
    .click();
  const download = await downloading;

  expect(download.suggestedFilename()).toBe(backup.name);
  const bytes = readFileSync((await download.path())!);
  expect(bytes.length).toBe(backup.size);
  expect([...bytes.subarray(0, 2)]).toEqual([0x1f, 0x8b]); // gzip
});

test("Restore brings a backup taken in the test back, after asking", async ({ page, request }) => {
  await openData(page);
  const backup = await backUpNow(page);
  const before = await preview(request, backup);
  expect(before.now).toEqual(before.backup);
  expect(before.problems).toEqual([]);
  // The change: a timer started after the backup, one more time entry.
  await startTimer(request, await projectId(request, "Granvik Logistik", "Support"));
  expect(await runningTimers(request)).toHaveLength(1);

  await row(page, backup)
    .getByRole("button", { name: `Restore the backup of ${when(backup)}` })
    .click();

  const dialog = restoreDialog(page, backup);
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(
    "Everything in your account is replaced by this backup. A backup of what you have now is " +
      "saved first, so you can go back.",
  );
  await expect(dialog).toContainText("Your notes and settings stay as they are.");
  const counts = dialog.getByRole("table", { name: "Your account now and in the backup" });
  await expect(counts.getByRole("columnheader")).toHaveText(["Your account now", "In the backup"]);
  for (const [label, key] of ROWS) {
    const now = key === "time_entries" ? before.now[key] + 1 : before.now[key];
    await expect(counts.getByRole("row").filter({ hasText: label })).toHaveText(
      `${label}${now.toLocaleString("en-US")}${before.backup[key].toLocaleString("en-US")}`,
    );
  }
  await expect(dialog).not.toContainText("running in this backup");
  // It closes only with Cancel or Restore.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();

  const asked: string[] = [];
  page.on("request", (sent) => asked.push(new URL(sent.url()).pathname));
  const answered = page.waitForResponse(
    (response: Response) =>
      new URL(response.url()).pathname.endsWith("/restore") &&
      response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "Restore", exact: true }).click();
  const response = await answered;
  expect(response.status()).toBe(200);
  const restored = (await response.json()) as Restored;

  await expect(dialog).toBeHidden();
  await expect(
    notification(
      page,
      `Restored the backup of ${when(backup)}. What you had is saved first, tagged Before restore.`,
    ),
  ).toBeVisible();
  // The account's counts are back, and the timer started since is gone.
  expect(restored.counts).toEqual(before.backup);
  expect(await runningTimers(request)).toEqual([]);
  // What it held is saved first, tagged, at the top of the list.
  expect(restored.before_restore.tag).toBe("before-restore");
  expect(restored.before_restore.name).toMatch(/_before-restore\.json\.gz$/);
  const first = table(page).getByRole("row").nth(1);
  await expect(first).toContainText(restored.before_restore.name);
  await expect(first).toContainText("Before restore");
  expect((await backups(request))[0]).toEqual(restored.before_restore);
  // The rest of the page's data loads again: the account changed.
  await expect.poll(() => asked).toContain("/api/me");
  await expect.poll(() => asked).toContain("/api/data/backups");
});

test.describe("at a phone's width", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the table scrolls sideways inside its card, and the dialog fits the screen", async ({
    page,
    request,
  }) => {
    const backup = await backUp(request);
    await openData(page);
    await expect(row(page, backup)).toBeVisible();

    const box = (await card(page).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    const scroll = table(page).locator("xpath=..");
    const sizes = await scroll.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      overflowX: getComputedStyle(element).overflowX,
    }));
    expect(sizes.overflowX).toBe("auto");
    expect(sizes.scrollWidth).toBeGreaterThan(sizes.clientWidth);
    const scrollBox = (await scroll.boundingBox())!;
    expect(scrollBox.x + scrollBox.width).toBeLessThanOrEqual(box.x + box.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );

    await row(page, backup)
      .getByRole("button", { name: `Restore the backup of ${when(backup)}` })
      .click();
    const dialog = restoreDialog(page, backup);
    await expect(dialog.getByRole("table")).toBeVisible();
    const dialogBox = (await dialog.boundingBox())!;
    expect(dialogBox.x).toBeGreaterThanOrEqual(0);
    expect(dialogBox.x + dialogBox.width).toBeLessThanOrEqual(390);
    expect(dialogBox.y).toBeGreaterThanOrEqual(0);
    expect(dialogBox.y + dialogBox.height).toBeLessThanOrEqual(844);
    for (const name of ["Cancel", "Restore"]) {
      const button = (await dialog.getByRole("button", { name, exact: true }).boundingBox())!;
      expect(button.x + button.width).toBeLessThanOrEqual(390);
    }

    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    expect((await backups(request))[0]).toEqual(backup);
  });
});
