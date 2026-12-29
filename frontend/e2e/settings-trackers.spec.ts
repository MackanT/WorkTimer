/**
 * Settings › Trackers at /next/settings/trackers (spec next-ui-build-5 D12,
 * ticket 07): the tracker list, a row opening its tracker drawer and Add
 * tracker an empty one, each closing back to the section with no back arrow,
 * a tracker added showing in the list; Sync now and Full sync on the seed's
 * Demo tracker, each reading "Syncing…" / "Syncing everything…" while it runs,
 * notified when done, with its time updated (each sync told from those before
 * it by its time against the click's, ticket 16); the Work item settings' link to
 * the old Settings on its Trackers tab; and the section at a phone's width.
 *
 * The specs share one seeded database: the tracker added here is this spec's
 * own (a made-up name and site, on no customer, so no connection is ever made
 * to it), deleted again through the API at the end. The Demo tracker, on the
 * seed's Demo Webshop and Demo Helpdesk, is the one the syncs run on: made-up
 * items in memory.
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { noUpdateBadge } from "./global-setup";

type Tracker = components["schemas"]["Tracker"];
type SyncStatus = components["schemas"]["SyncStatus"];

const RESTARTS = " · your tracker connection restarts";

/** How long the trackers may take to connect and finish a sync (a restart's included). */
const SYNC_TIMEOUT = 45_000;

test.beforeEach(async ({ page }) => {
  await noUpdateBadge(page);
});

/** Settings › Trackers, open: the section (the region its heading names). */
async function openTrackers(page: Page): Promise<Locator> {
  await page.goto("/next/settings/trackers");
  const section = page.getByRole("region", { name: "Trackers", exact: true });
  await expect(section.getByRole("heading", { level: 2 })).toHaveText("Trackers");
  return section;
}

/** One of the section's cards, by its heading. */
function card(section: Locator, name: string): Locator {
  return section.getByRole("region", { name, exact: true });
}

/** A notification (the shell's toasts are list items named by their text). */
function notification(page: Page, text: string): Locator {
  return page.getByRole("listitem", { name: text });
}

/** The user's trackers (GET /api/trackers). */
async function trackers(request: APIRequestContext): Promise<Tracker[]> {
  const response = await request.get("/api/trackers");
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { trackers: Tracker[] }).trackers;
}

/** A tracker of this spec's own deleted again, if it is still there. */
async function deleteTracker(request: APIRequestContext, name: string) {
  if (!(await trackers(request)).some((tracker) => tracker.name === name)) return;
  const response = await request.post(`/api/trackers/${encodeURIComponent(name)}/delete`, {
    data: {},
  });
  expect(response.ok()).toBe(true);
}

/** The sync's status (GET /api/tracker/sync). */
async function syncStatus(request: APIRequestContext): Promise<SyncStatus> {
  const response = await request.get("/api/tracker/sync");
  expect(response.ok()).toBe(true);
  return (await response.json()) as SyncStatus;
}

/**
 * The second a click counts from (ms), taken once the clock is past the second
 * of each of `status`'s times. The API keeps them to the second (D7), and the
 * Demo tracker can sync within one: a sync started after this ends in a later
 * second than any of them, so its result and its stamp are told apart from
 * those before by their time, however fast it runs. (The app runs on this
 * machine's clock.)
 */
async function aNewSecond(page: Page, status: SyncStatus): Promise<number> {
  const times = [status.last_sync, status.last_full_sync, status.last_result?.finished_at];
  const latest = Math.max(0, ...times.map((time) => (time ? Date.parse(time) : 0)));
  const wait = latest + 1_000 - Date.now();
  if (wait > 0) await page.waitForTimeout(wait);
  return Math.floor(Date.now() / 1_000) * 1_000;
}

/** `iso` (an API time, to the second) as ms. */
function msOf(iso: string | null | undefined): number {
  expect(iso).toBeTruthy();
  return Date.parse(iso!);
}

/** Today in the user's zone, YYYY-MM-DD. */
async function today(request: APIRequestContext): Promise<string> {
  const { timezone } = (await (await request.get("/api/me")).json()) as { timezone: string };
  return new Intl.DateTimeFormat("sv-SE", { timeZone: timezone }).format(new Date());
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** A sync's time as the card shows it: "Today, 15:40", or "Monday 21 December, 09:12". */
function syncText(iso: string, day: string): string {
  const [date, time] = [iso.slice(0, 10), iso.slice(11, 16)];
  if (date === day) return `Today, ${time}`;
  const [year, month, dayOfMonth] = date.split("-").map(Number);
  const weekday = WEEKDAYS[new Date(Date.UTC(year, month - 1, dayOfMonth)).getUTCDay()];
  const yearText = day.startsWith(`${year}-`) ? "" : ` ${year}`;
  return `${weekday} ${dayOfMonth} ${MONTHS[month - 1]}${yearText}, ${time}`;
}

/** The Sync card's value for `term` (Last sync, Last full sync). */
function shownTime(sync: Locator, term: string): Locator {
  return sync
    .locator("dt", { hasText: new RegExp(`^${term}$`) })
    .locator("xpath=following-sibling::dd[1]");
}

/** A row's second line: "Demo · 2 customers", as the list counts the customers on it. */
function whereText(tracker: Tracker): string {
  const count = tracker.customers.length;
  const customers = count ? `${count} ${count === 1 ? "customer" : "customers"}` : "no customers";
  const address = tracker.type === "demo" ? [] : [tracker.address];
  const type = { devops: "Azure DevOps", jira: "Jira", demo: "Demo" }[tracker.type];
  return [type, ...address, customers].join(" · ");
}

test("the list shows the user's trackers; a row opens its drawer, which closes back to the section", async ({
  page,
  request,
}) => {
  const section = await openTrackers(page);
  const connections = card(section, "Tracker connections");
  const list = connections.getByRole("list", { name: "Trackers" });
  // Each of the user's trackers, in the API's order, with its type, address and customers.
  const listed = await trackers(request);
  expect(listed.map((tracker) => tracker.name)).toEqual(
    expect.arrayContaining(["Demo tracker", "Company Jira", "Company DevOps"]),
  );
  await expect(list.getByRole("listitem")).toHaveCount(listed.length);
  for (const tracker of listed) {
    await expect(list.getByRole("button", { name: tracker.name, exact: true })).toContainText(
      whereText(tracker),
    );
  }
  // The seed's Company Jira expires in 5 days: red, with its warning sign.
  const jira = list.getByRole("button", { name: "Company Jira", exact: true });
  await expect(jira).toContainText("Token expires in 5 days");
  await expect(jira.locator("[data-level]")).toHaveAttribute("data-level", "critical");
  await expect(connections).toContainText(
    "The same list and drawer as Manage trackers on a customer's form.",
  );

  await list.getByRole("button", { name: "Demo tracker", exact: true }).click();

  const update = page.getByRole("dialog", { name: "Update tracker" });
  await expect(update.getByRole("textbox", { name: "Name" })).toHaveValue("Demo tracker");
  // Opened from no other form: no back arrow.
  await expect(update.getByRole("button", { name: /^Back/ })).toHaveCount(0);
  await update.getByRole("button", { name: "Close" }).click();
  await expect(update).toBeHidden();
  await expect(page).toHaveURL(/\/next\/settings\/trackers$/);
  await expect(list.getByRole("button", { name: "Demo tracker", exact: true })).toBeVisible();
});

test("Add tracker opens an empty drawer; Cancel closes it, and a tracker added shows in the list", async ({
  page,
  request,
}) => {
  const name = "Merlin Jira";
  const section = await openTrackers(page);
  const connections = card(section, "Tracker connections");
  const add = page.getByRole("dialog", { name: "Add tracker" });
  try {
    await connections.getByRole("button", { name: "Add tracker", exact: true }).click();
    await expect(add.getByRole("textbox", { name: "Name" })).toHaveValue("");
    await expect(add.getByRole("button", { name: /^Back/ })).toHaveCount(0);
    await add.getByRole("button", { name: "Cancel" }).click();
    await expect(add).toBeHidden();

    await connections.getByRole("button", { name: "Add tracker", exact: true }).click();
    await add.getByRole("textbox", { name: "Name" }).fill(name);
    await add.getByRole("button", { name: "Jira", exact: true }).click();
    await add.getByRole("textbox", { name: "Site" }).fill("merlin.invalid");
    await add.getByRole("textbox", { name: "Account email" }).fill("you@example.invalid");
    await add.getByLabel("API token").fill("made-up-token");
    await add.getByRole("button", { name: "Add", exact: true }).click();

    await expect(notification(page, `${name} added${RESTARTS}`)).toBeVisible();
    await expect(add).toBeHidden();
    await expect(connections.getByRole("button", { name, exact: true })).toContainText(
      "Jira · merlin.invalid · no customers",
    );
    expect((await trackers(request)).map((tracker) => tracker.name)).toContain(name);
  } finally {
    await deleteTracker(request, name);
  }
});

test("Sync now and Full sync each read Syncing… while they run, then notify, their times updated", async ({
  page,
  request,
}) => {
  const day = await today(request);
  const section = await openTrackers(page);
  const sync = card(section, "Sync");
  const syncNow = sync.getByRole("button", { name: /^(Sync now|Syncing…)$/ });
  const fullSync = sync.getByRole("button", { name: /^(Full sync|Syncing everything…)$/ });
  await expect(sync).toContainText(
    "Sync now gets the latest changes from your trackers. " +
      "Full sync fetches every work item again, and takes longer.",
  );
  // Connected, its first sync done (the card follows them by itself).
  await expect(syncNow).toBeEnabled({ timeout: SYNC_TIMEOUT });
  await expect(fullSync).toBeEnabled();
  const before = await syncStatus(request);
  expect(before).toMatchObject({ state: "ready", running: false });
  const clicked = await aNewSecond(page, before);

  await syncNow.click();

  await expect(syncNow).toHaveText("Syncing…");
  await expect(syncNow).toBeDisabled();
  await expect(fullSync).toHaveText("Full sync");
  await expect(fullSync).toBeDisabled();
  await expect(notification(page, "Sync done")).toBeVisible({ timeout: SYNC_TIMEOUT });
  await expect(syncNow).toHaveText("Sync now");
  await expect(syncNow).toBeEnabled();
  const synced = await syncStatus(request);
  // It ran after the click: its result and its Last sync are from the click's second on.
  expect(synced.last_result).toMatchObject({ full: false, ok: true, message: "Sync done" });
  expect(msOf(synced.last_result?.finished_at)).toBeGreaterThanOrEqual(clicked);
  expect(msOf(synced.last_sync)).toBeGreaterThanOrEqual(clicked);
  await expect(shownTime(sync, "Last sync")).toHaveText(syncText(synced.last_sync!, day));
  const fullClicked = await aNewSecond(page, synced);

  await fullSync.click();

  await expect(fullSync).toHaveText("Syncing everything…");
  await expect(fullSync).toBeDisabled();
  await expect(syncNow).toBeDisabled();
  await expect(notification(page, "Full sync done")).toBeVisible({ timeout: SYNC_TIMEOUT });
  await expect(fullSync).toHaveText("Full sync");
  await expect(fullSync).toBeEnabled();
  const full = await syncStatus(request);
  expect(full.last_result).toMatchObject({ full: true, ok: true, message: "Full sync done" });
  expect(msOf(full.last_result?.finished_at)).toBeGreaterThanOrEqual(fullClicked);
  expect(msOf(full.last_full_sync)).toBeGreaterThanOrEqual(fullClicked);
  await expect(shownTime(sync, "Last full sync")).toHaveText(syncText(full.last_full_sync!, day));
  await expect(shownTime(sync, "Last sync")).toHaveText(syncText(full.last_sync!, day));
});

test("Work item settings' link loads the old Settings on its Trackers tab", async ({ page }) => {
  const section = await openTrackers(page);
  const workItems = card(section, "Work item settings");
  await expect(workItems).toContainText(
    "Form defaults, description templates, contacts, assignees and tags move here with " +
      "the Board. Until then they're in the old Settings.",
  );
  const link = workItems.getByRole("link", { name: "Open the old Settings" });
  await expect(link).toHaveAttribute("href", "/settings?tab=devops");
  const loaded = await page.evaluate(() => performance.timeOrigin);

  await link.click();

  await expect(page).toHaveURL(/\/settings\?tab=devops$/);
  expect(await page.evaluate(() => performance.timeOrigin)).not.toBe(loaded);
});

test.describe("at a phone's width", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the cards fit the screen, nothing past its edges", async ({ page }) => {
    const section = await openTrackers(page);
    const connections = card(section, "Tracker connections");
    await expect(
      connections.getByRole("button", { name: "Demo tracker", exact: true }),
    ).toBeVisible();
    await expect(card(section, "Sync").getByRole("button", { name: "Full sync" })).toBeVisible();
    await expect(
      card(section, "Work item settings").getByRole("link", { name: "Open the old Settings" }),
    ).toBeVisible();

    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    // No element past the screen's left or right edge, and none that scrolls
    // sideways or clips its content (but the rows' names and lines, which end
    // in "…" by design, as in the drawer).
    const problems = await section.evaluate((root) => {
      const screenWidth = root.ownerDocument.documentElement.clientWidth;
      const found: string[] = [];
      for (const element of [root, ...root.querySelectorAll("*")]) {
        const box = element.getBoundingClientRect();
        if (box.width === 0 || box.height === 0) continue;
        const name = `<${element.tagName.toLowerCase()}> "${(element.textContent ?? "").trim().slice(0, 40)}"`;
        if (box.left < -0.5 || box.right > screenWidth + 0.5) found.push(`${name} past the screen`);
        const style = getComputedStyle(element);
        const clips = style.overflowX !== "visible" && style.textOverflow !== "ellipsis";
        if (clips && element.scrollWidth > element.clientWidth + 1) found.push(`${name} cut off`);
      }
      return found;
    });
    expect(problems).toEqual([]);

    // A row's drawer covers the screen, and closes back to the section.
    await connections.getByRole("button", { name: "Demo tracker", exact: true }).click();
    const update = page.getByRole("dialog", { name: "Update tracker" });
    await expect.poll(async () => await update.boundingBox()).toMatchObject({ x: 0, width: 390 });
    await update.getByRole("button", { name: "Cancel" }).click();
    await expect(update).toBeHidden();
    await expect(connections).toBeVisible();
  });
});
