/**
 * Settings › Log at /next/settings/log (spec next-ui-build-5 D8, D13; ticket
 * 08): the user's lines, newest first, as GET /api/log answers them; a line
 * an action logs arrives while the section is shown; Pause holds new lines
 * back and Resume brings them; the level, source and search filters; Download
 * saves the lines shown under now on the user's clock; Clear empties the view
 * while new lines keep coming; and at a phone's width a long message wraps,
 * nothing wider than the screen.
 *
 * The action that logs is a timer started through the API: the data layer
 * logs "Starting timer for project <id>" to the user's Database logger. The
 * filters, Download and the phone's width are shown on lines of their own
 * (page.route answers GET /api/log), so they do not hang on what other specs
 * logged; the rest uses the app's own buffer.
 */
import { expect, test, type APIRequestContext, type Page, type Request } from "@playwright/test";
import { readFileSync } from "node:fs";
import type { components } from "../src/api/schema";
import {
  CLEARED,
  CLEARED_NOTE,
  downloadName,
  levelLabel,
  lineTime,
  NO_MATCH,
  POLL_MS,
  type LogAnswer,
  type LogLine,
} from "../src/settings/logLines";
import { discardRunningTimers, noUpdateBadge, projectId, startTimer } from "./global-setup";

type Me = components["schemas"]["Me"];

test.beforeEach(async ({ page, request }) => {
  await noUpdateBadge(page);
  await discardRunningTimers(request);
});

test.afterEach(async ({ request }) => {
  await discardRunningTimers(request);
});

async function me(request: APIRequestContext): Promise<Me> {
  const response = await request.get("/api/me");
  if (!response.ok()) throw new Error(`/api/me answered ${response.status()}`);
  return (await response.json()) as Me;
}

/** The user's whole buffer, oldest first. */
async function bufferLines(request: APIRequestContext): Promise<LogLine[]> {
  const response = await request.get("/api/log", { params: { after: 0 } });
  if (!response.ok()) throw new Error(`/api/log answered ${response.status()}`);
  return ((await response.json()) as LogAnswer).lines;
}

/**
 * Starts a timer through the API, which logs a line, and answers that line:
 * the newest in the buffer with the data layer's message. The timer started
 * before, if any, is discarded first.
 */
async function logALine(request: APIRequestContext): Promise<LogLine> {
  const project = await projectId(request, "Granvik Logistik", "Support");
  await discardRunningTimers(request);
  await startTimer(request, project);
  const message = `Starting timer for project ${project}`;
  const found = (await bufferLines(request)).filter((line) => line.message === message).at(-1);
  if (!found) throw new Error(`No "${message}" in the user's log`);
  return found;
}

/** A line as a row shows it: "time level source message". */
function rowText(line: LogLine): string {
  return `${lineTime(line)} ${levelLabel(line.level)} ${line.source} ${line.message}`;
}

function logRegion(page: Page) {
  return page.getByRole("log", { name: "Log lines, newest first" });
}

function row(page: Page, line: LogLine) {
  return logRegion(page).locator(`[data-seq="${line.seq}"]`);
}

/** The rows shown, top to bottom, each as rowText. */
async function rows(page: Page): Promise<string[]> {
  return logRegion(page)
    .locator("[data-seq]")
    .evaluateAll((items) =>
      items.map((item) => [...item.children].map((cell) => cell.textContent).join(" ")),
    );
}

function countLine(page: Page) {
  return page.getByText(/^Showing [\d,]+ of [\d,]+ lines?, newest first\./);
}

function status(page: Page) {
  return page.getByRole("status").filter({ hasText: /^(Live|Paused)$/ });
}

/** A notification (the shell's toasts are list items named by their text). */
function notification(page: Page, text: string) {
  return page.getByRole("listitem", { name: text });
}

async function openLog(page: Page) {
  await page.goto("/next/settings/log");
  await expect(countLine(page)).toBeVisible();
}

// ── The app's own lines ─────────────────────────────────────────────────────

test("shows the user's lines newest first, as the API answers them", async ({ page, request }) => {
  const logged = await logALine(request);
  await page.goto("/next/settings/log");

  const section = page.getByRole("region", { name: "Log", exact: true });
  await expect(section.getByRole("heading", { level: 2 })).toHaveText("Log");
  await expect(section).toContainText("What WorkTimer did for you, live");
  await expect(row(page, logged)).toContainText(logged.message);
  await expect(status(page)).toHaveText("Live");

  // Every line of the buffer, newest first, each with its time, level, source and message.
  await expect(async () => {
    const expected = (await bufferLines(request)).reverse().map(rowText);
    expect(await rows(page)).toEqual(expected);
  }).toPass();
  const shown = (await rows(page)).length;
  await expect(countLine(page)).toHaveText(
    `Showing ${shown.toLocaleString("en-US")} of ${shown.toLocaleString("en-US")} ` +
      `${shown === 1 ? "line" : "lines"}, newest first. ` +
      "WorkTimer keeps your last 2,000 lines while it runs.",
  );
});

test("a line an action logs arrives on top while the section is shown", async ({
  page,
  request,
}) => {
  await openLog(page);

  const logged = await logALine(request);

  await expect(row(page, logged)).toBeVisible();
  expect(await row(page, logged).textContent()).toContain(logged.message);
  // Newest first: nothing above it is older.
  const seqs = await logRegion(page)
    .locator("[data-seq]")
    .evaluateAll((items) => items.map((item) => Number(item.getAttribute("data-seq"))));
  expect(seqs[0]).toBeGreaterThanOrEqual(logged.seq);
  expect(seqs).toEqual([...seqs].sort((a, b) => b - a));
});

test("Pause holds new lines back, and Resume brings them", async ({ page, request }) => {
  await openLog(page);
  await page.getByRole("button", { name: "Pause" }).click();
  await expect(status(page)).toHaveText("Paused");
  const asked: Request[] = [];
  page.on("request", (sent) => {
    if (new URL(sent.url()).pathname === "/api/log") asked.push(sent);
  });

  const logged = await logALine(request);
  // Longer than a poll: nothing is asked, and the line stays back.
  await page.waitForTimeout(POLL_MS + 1_500);
  expect(asked).toEqual([]);
  await expect(row(page, logged)).toHaveCount(0);

  await page.getByRole("button", { name: "Resume" }).click();
  await expect(status(page)).toHaveText("Live");
  await expect(row(page, logged)).toBeVisible();
  expect(asked.length).toBeGreaterThan(0);
});

test("Clear empties the view only, and new lines keep coming", async ({ page, request }) => {
  const before = await logALine(request);
  await openLog(page);
  await expect(row(page, before)).toBeVisible();

  await page.getByRole("button", { name: "Clear" }).click();

  await expect(logRegion(page)).toHaveText(CLEARED);
  await expect(logRegion(page).locator("[data-seq]")).toHaveCount(0);
  await expect(countLine(page)).toHaveText(/^Showing 0 of 0 lines, newest first\./);
  await expect(notification(page, CLEARED_NOTE)).toBeVisible();

  const after = await logALine(request);
  await expect(row(page, after)).toBeVisible();
  await expect(row(page, before)).toHaveCount(0);
  // The server's buffer still has the cleared lines.
  expect((await bufferLines(request)).map((line) => line.seq)).toContain(before.seq);
});

// ── On lines of their own ───────────────────────────────────────────────────

/** A line at 15:20:<seq> in Stockholm. */
function line(seq: number, level: string, source: string, message: string): LogLine {
  const ss = String(seq).padStart(2, "0");
  return { seq, level, source, message, time: `2026-12-23T15:20:${ss}.500000+01:00` };
}

const LINES: LogLine[] = [
  line(1, "INFO", "AppCore", "Signed in: starting the tracker engine"),
  line(2, "INFO", "DevOps", "Granvik DevOps: connected"),
  line(3, "WARNING", "DevOps", "Acme Jira: the token expires in 12 days"),
  line(4, "INFO", "Database", "Backup saved: worktimer_20261223_1531.json.gz"),
  line(5, "ERROR", "DevOps", "Acme Jira: work item ACME-118 not found (404)"),
  line(6, "WARNING", "Database", "Slow query: 1.8 s (a report for 2026)"),
];

/** The mocked server's boot id: one server, never restarting. */
const BOOT = "e2e-mocked-log";

/** GET /api/log answers `lines` as the user's buffer, from one server (BOOT). */
async function answerLog(page: Page, lines: LogLine[]): Promise<void> {
  const last = lines.length ? lines[lines.length - 1].seq : 0;
  await page.route(
    (url) => url.pathname === "/api/log",
    (route) => {
      const after = Number(new URL(route.request().url()).searchParams.get("after"));
      const answer: LogAnswer = {
        lines: lines.filter((item) => item.seq > after),
        last,
        boot: BOOT,
      };
      return route.fulfill({ json: answer });
    },
  );
}

function levelButton(page: Page, name: string) {
  return page.getByRole("group", { name: "Level" }).getByRole("button", { name, exact: true });
}

test("the level, the source and the search filter the lines", async ({ page }) => {
  await answerLog(page, LINES);
  await openLog(page);
  await expect(levelButton(page, "All")).toHaveAttribute("aria-pressed", "true");
  expect(await rows(page)).toEqual([...LINES].reverse().map(rowText));
  await expect(countLine(page)).toHaveText(/^Showing 6 of 6 lines, newest first\./);

  await levelButton(page, "Warnings and errors").click();
  await expect(levelButton(page, "Warnings and errors")).toHaveAttribute("aria-pressed", "true");
  expect(await rows(page)).toEqual([LINES[5], LINES[4], LINES[2]].map(rowText));
  await expect(countLine(page)).toHaveText(/^Showing 3 of 6 lines, newest first\./);

  await levelButton(page, "Errors").click();
  expect(await rows(page)).toEqual([rowText(LINES[4])]);

  await levelButton(page, "All").click();
  const source = page.getByRole("combobox", { name: "Source" });
  await expect(source.locator("option")).toHaveText([
    "All sources",
    "AppCore",
    "Database",
    "DevOps",
  ]);
  await source.selectOption("Database");
  expect(await rows(page)).toEqual([LINES[5], LINES[3]].map(rowText));

  await source.selectOption("All sources");
  const search = page.getByRole("searchbox", { name: "Search the log" });
  await search.fill("ACME jira");
  expect(await rows(page)).toEqual([LINES[4], LINES[2]].map(rowText));
  await search.fill("appcore"); // the source counts too
  expect(await rows(page)).toEqual([rowText(LINES[0])]);

  await search.fill("nothing like it");
  await expect(logRegion(page)).toHaveText(NO_MATCH);
  await expect(countLine(page)).toHaveText(/^Showing 0 of 6 lines, newest first\./);
});

test("Download saves the lines shown, named by now on the user's clock", async ({
  page,
  request,
}) => {
  const { timezone } = await me(request);
  await answerLog(page, LINES);
  await openLog(page);
  await levelButton(page, "Warnings and errors").click();

  const downloading = page.waitForEvent("download");
  const before = downloadName(Date.now(), timezone);
  await page.getByRole("button", { name: "Download" }).click();
  const download = await downloading;
  const after = downloadName(Date.now(), timezone);

  expect(download.suggestedFilename()).toMatch(/^worktimer_log_\d{4}-\d{2}-\d{2}_\d{4}\.txt$/);
  expect([before, after]).toContain(download.suggestedFilename());
  expect(readFileSync(await download.path(), "utf8")).toBe(
    "2026-12-23 15:20:06  WARNING   Database  Slow query: 1.8 s (a report for 2026)\n" +
      "2026-12-23 15:20:05  ERROR     DevOps    Acme Jira: work item ACME-118 not found (404)\n" +
      "2026-12-23 15:20:03  WARNING   DevOps    Acme Jira: the token expires in 12 days\n",
  );
});

test.describe("at a phone's width", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("a long message wraps, and nothing is wider than the screen", async ({ page }) => {
    const long = line(7, "ERROR", "DevOps", `Acme Jira: ${"x".repeat(300)} and then some words`);
    await answerLog(page, [...LINES, long]);
    await openLog(page);

    for (const item of await logRegion(page).locator("[data-seq]").all()) {
      const box = await item.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    }
    const longRow = await row(page, long).boundingBox();
    expect(longRow!.height).toBeGreaterThan(60); // wrapped onto several lines
    for (const control of [
      page.getByRole("group", { name: "Level" }),
      page.getByRole("combobox", { name: "Source" }),
      page.getByRole("searchbox", { name: "Search the log" }),
      page.getByRole("button", { name: "Pause" }),
      page.getByRole("button", { name: "Download" }),
      page.getByRole("button", { name: "Clear" }),
      countLine(page),
    ]) {
      const box = await control.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    }
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(width).toBeLessThanOrEqual(390);
  });
});
