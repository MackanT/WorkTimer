/**
 * Settings › General at /next/settings/general (spec next-ui-build-5 D1, D4–D6,
 * D11; ticket 06): a time zone picked is saved at once and the Time Tracker
 * follows it; a target of 0 is saved and Reports shows "No target"; Warn after
 * is saved and a running timer past it warns at once; an accent picked is
 * saved, recolours the rail's marker, and is kept after a reload, also before
 * /api/me answers; and at a phone's width nothing is wider than the screen.
 *
 * The specs share one database and one settings folder: each test reads the
 * general settings first and puts them back afterwards, through the API.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { rangeLabel } from "../src/time/format";
import { discardRunningTimers, noUpdateBadge, projectId, startTimer } from "./global-setup";

type General = components["schemas"]["GeneralSettings"];

const HOUR_MS = 3_600_000;

/** Where this browser keeps the accent it last showed (App.tsx's ACCENT_KEY). */
const ACCENT_KEY = "worktimer.accent";

async function generalSettings(request: APIRequestContext): Promise<General> {
  const response = await request.get("/api/settings/general");
  if (!response.ok()) throw new Error(`/api/settings/general answered ${response.status()}`);
  return (await response.json()) as General;
}

async function put(request: APIRequestContext, path: string, data: object): Promise<void> {
  const response = await request.put(path, { data });
  if (!response.ok()) throw new Error(`${path} answered ${response.status()}`);
}

let original: General;

test.beforeEach(async ({ page, request }) => {
  await noUpdateBadge(page);
  await discardRunningTimers(request);
  original = await generalSettings(request);
});

test.afterEach(async ({ request }) => {
  await discardRunningTimers(request);
  await put(request, "/api/settings/timezone", { timezone: original.timezone });
  await put(request, "/api/settings/time", {
    target_hours_per_day: original.target_hours_per_day,
    target_percent: original.target_percent,
    long_timer_hours: original.long_timer_hours,
  });
  await put(request, "/api/settings/accent", { accent: original.accent });
});

/** One of General's cards, by its heading. */
function card(page: Page, name: string) {
  return page.getByRole("region", { name, exact: true });
}

/** A notification (the shell's toasts are list items named by their text). */
function notification(page: Page, text: string) {
  return page.getByRole("listitem", { name: text });
}

function rail(page: Page) {
  return page.getByRole("navigation", { name: "Main" });
}

/** Today in `zone`, YYYY-MM-DD. */
function todayIn(zone: string): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: zone }).format(new Date());
}

/** The hour in `zone` at `instant` (ms), HH. */
function hourIn(zone: string, instant: number): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    hourCycle: "h23",
  }).format(new Date(instant));
}

async function openGeneral(page: Page) {
  await page.goto("/next/settings/general");
  await expect(card(page, "Accent colour")).toBeVisible();
}

test("a time zone picked is saved at once, and the Time Tracker follows it", async ({
  page,
  request,
}) => {
  // 25 hours apart, so one of them is on another day than the user's zone.
  const zone = ["Pacific/Kiritimati", "Pacific/Pago_Pago"].find(
    (name) => todayIn(name) !== todayIn(original.timezone),
  )!;
  const dateRange = page.getByRole("button", { name: /^Date range:/ });
  await page.goto("/next/time");
  const before = todayIn(original.timezone);
  await expect(dateRange).toHaveAccessibleName(
    `Date range: ${rangeLabel({ start: before, end: before })}`,
  );
  await rail(page).getByRole("link", { name: "Settings", exact: true }).click();
  const zoneCard = card(page, "Time zone");
  const select = zoneCard.getByLabel("Your time zone");
  await expect(select).toHaveValue(original.timezone);
  await expect(zoneCard).toContainText(
    new RegExp(
      "Your days, weeks, reports and exports follow it\\. There it's \\d\\d:\\d\\d on " +
        "\\w+day \\d{1,2} \\w+\\. Saved as soon as you pick one\\.",
    ),
  );
  const loaded = await page.evaluate(() => performance.timeOrigin);

  await select.selectOption(zone);

  await expect(notification(page, `Time zone saved: ${zone}`)).toBeVisible();
  expect((await generalSettings(request)).timezone).toBe(zone);
  // The time there now: that zone's hour (or the one before, just past the hour).
  const shownHour = async () =>
    /There it's (\d\d):/.exec((await zoneCard.textContent()) ?? "")?.[1];
  await expect
    .poll(async () => {
      const hours = [hourIn(zone, Date.now()), hourIn(zone, Date.now() - 60_000)];
      return hours.includes((await shownHour()) ?? "");
    })
    .toBe(true);

  await rail(page).getByRole("link", { name: "Time Tracker" }).click();
  const today = todayIn(zone);
  await expect(dateRange).toHaveAccessibleName(
    `Date range: ${rangeLabel({ start: today, end: today })}`,
  );
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(loaded); // no page load
});

test("a target of 0 is saved, and Reports shows No target", async ({ page, request }) => {
  await openGeneral(page);
  const time = card(page, "Time and targets");
  const hours = time.getByLabel("Target hours per day", { exact: true });
  const save = time.getByRole("button", { name: "Save", exact: true });
  const undo = time.getByRole("button", { name: "Undo changes" });
  await expect(hours).toHaveValue(String(original.target_hours_per_day));
  await expect(save).toBeDisabled();
  await expect(undo).toBeDisabled();
  await expect(time).toContainText("Your working day, for the target. 0 means no target.");

  await hours.fill("25");
  await expect(time).toContainText("Enter a number from 0 to 24.");
  await expect(save).toBeDisabled();
  await expect(undo).toBeEnabled();
  await hours.fill("0");
  await expect(save).toBeEnabled();
  await save.click();

  await expect(notification(page, "Saved. Reports use the new targets at once.")).toBeVisible();
  await expect(save).toBeDisabled();
  await expect(hours).toHaveValue("0");
  expect((await generalSettings(request)).target_hours_per_day).toBe(0);

  await rail(page).getByRole("link", { name: "Reports" }).click();
  await expect(page.getByRole("group", { name: "Of target", exact: true })).toHaveText(
    "Of targetNo target",
  );
});

test("Warn after is saved, and a running timer past it warns at once", async ({
  page,
  request,
}) => {
  const support = await projectId(request, "Granvik Logistik", "Support");
  await startTimer(request, support, new Date(Date.now() - 2 * HOUR_MS));
  await openGeneral(page);
  const timer = rail(page).getByRole("list", { name: "Running timers" }).getByRole("timer");
  await expect(timer).toBeVisible();
  await expect(timer).not.toHaveAccessibleName(/running too long$/);
  const time = card(page, "Time and targets");
  const warn = time.getByLabel("Warn after", { exact: true });

  await warn.fill("1");
  await time.getByRole("button", { name: "Save", exact: true }).click();

  await expect(notification(page, "Saved. Reports use the new targets at once.")).toBeVisible();
  expect((await generalSettings(request)).long_timer_hours).toBe(1);
  await expect(timer).toHaveAccessibleName(/running too long$/);

  await page.reload();
  await expect(warn).toHaveValue("1");
});

test("an accent picked is kept after a reload, and the rail's marker is in it", async ({
  page,
}) => {
  const [name, colour] =
    original.accent === "violet" ? ["Teal", "rgb(45, 212, 191)"] : ["Violet", "rgb(167, 139, 250)"];
  await openGeneral(page);
  const swatches = page.getByRole("group", { name: "Accent colour" });
  const picked = swatches.getByRole("button", { name, exact: true });
  await expect(swatches.getByRole("button")).toHaveCount(7);
  await expect(swatches.locator("[aria-pressed='true']")).toHaveCount(1);
  await expect(picked).toHaveAttribute("aria-pressed", "false");
  // The rail's selected entry, Settings, and its marker at its left edge.
  const settings = rail(page).getByRole("link", { name: "Settings", exact: true });
  await expect(settings).toHaveAttribute("aria-current", "page");
  const marker = () =>
    settings.evaluate((element) => getComputedStyle(element, "::before").backgroundColor);
  expect(await marker()).not.toBe(colour);

  await picked.click();

  await expect(notification(page, `Accent colour: ${name}. Saved for you.`)).toBeVisible();
  await expect(picked).toHaveAttribute("aria-pressed", "true");
  await expect(swatches.locator("[aria-pressed='true']")).toHaveCount(1);
  await expect.poll(marker).toBe(colour);
  expect(await page.evaluate((key) => localStorage.getItem(key), ACCENT_KEY)).toBe(
    name.toLowerCase(),
  );

  // Reloaded, with /api/me held: the accent this browser showed last, at once.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/me", async (route) => {
    await held;
    await route.continue();
  });
  await page.reload();
  await expect(settings).toBeVisible();
  expect(await marker()).toBe(colour);
  release();

  await expect(picked).toHaveAttribute("aria-pressed", "true");
  await expect.poll(marker).toBe(colour);
});

test.describe("at a phone's width", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the three cards fit the screen, the swatches wrapping", async ({ page }) => {
    await openGeneral(page);

    for (const name of ["Time zone", "Time and targets", "Accent colour"]) {
      const box = await card(page, name).boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    }
    const swatches = card(page, "Accent colour").getByRole("group", { name: "Accent colour" });
    for (const swatch of await swatches.getByRole("button").all()) {
      const box = await swatch.boundingBox();
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    }
    for (const label of ["Your time zone", "Target hours per day", "Target %", "Warn after"]) {
      const box = await page.getByLabel(label, { exact: true }).boundingBox();
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
  });
});
