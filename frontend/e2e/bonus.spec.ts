/**
 * The Bonus drawer on /next/time (spec next-ui-build-3, ticket 09; decision
 * 42): the "10 %" button beside the Bonus switch opens it, with the current
 * bonus and its history. Change bonus from a past day says what saving
 * re-prices as you type, asks first, and the cards show the new bonus with
 * the switch on; ✕ removes the change after asking, and the cards show the
 * bonus they had. At phone width the drawer covers the screen.
 *
 * The specs share one seeded database, and the bonus is the user's own, for
 * every customer: the test leaves the seed's bonus as it was (8 % from 182
 * days ago, 10 % from 60 days ago; scripts/seed_demo.py), as customers.spec.ts
 * counts on its 10 %. It removes its change in the drawer, and its `finally`
 * removes one a failure left behind through the API. The customer whose card
 * it reads is its own (a made-up name), disabled again at the end, so the
 * other specs find the Time Tracker as seeded.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { noUpdateBadge, startTimer, timeView } from "./global-setup";

type Bonus = components["schemas"]["Bonus"];
type CustomerSummary = components["schemas"]["CustomerSummary"];

test.beforeEach(async ({ page }) => {
  await noUpdateBadge(page);
});

async function openTimeTracker(page: Page) {
  await page.goto("/next/time");
  await expect(page.getByRole("region", { name: "Granvik Logistik" })).toBeVisible();
}

/** A card's total: its projects' hours, or with Bonus their bonus. */
function total(page: Page, customer: string) {
  return page
    .getByRole("region", { name: customer, exact: true })
    .locator(":scope > div > span")
    .last();
}

/**
 * A notification shown while a drawer stays open: the toast is drawn above it,
 * but the modal drawer hides the rest of the page from the accessibility tree
 * (customers.spec.ts finds it so too).
 */
function notificationBehind(page: Page, text: RegExp) {
  return page.getByRole("listitem", { name: text, includeHidden: true });
}

/** The user's bonus (GET /api/bonus). */
async function bonus(request: APIRequestContext): Promise<Bonus> {
  const response = await request.get("/api/bonus");
  expect(response.ok()).toBe(true);
  return (await response.json()) as Bonus;
}

/** Every customer of the user's, enabled or not (GET /api/customers). */
async function customers(request: APIRequestContext): Promise<CustomerSummary[]> {
  const response = await request.get("/api/customers");
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { customers: CustomerSummary[] }).customers;
}

/** Today in the user's zone, YYYY-MM-DD. */
async function today(request: APIRequestContext): Promise<string> {
  const { timezone } = (await (await request.get("/api/me")).json()) as { timezone: string };
  return new Intl.DateTimeFormat("sv-SE", { timeZone: timezone }).format(new Date());
}

/** Days from a `YYYY-MM-DD` day, as one. */
function addDays(day: string, days: number): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-11-05" → "5 Nov 2026", as the drawer shows days. */
function dayText(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  return `${date} ${MONTHS[month - 1]} ${year}`;
}

/**
 * A customer of this spec's own at 1 000 SEK/h from 20 days ago, with a
 * project and one entry of two hours, logged through a timer started ten days
 * ago and stopped two hours later (customers.spec.ts's). The entry's day.
 */
async function customerWithEntry(request: APIRequestContext, name: string): Promise<string> {
  const added = await request.post("/api/customers", {
    data: { name, wage: 1000, valid_from: addDays(await today(request), -20) },
  });
  expect(added.status()).toBe(201);
  const id = ((await added.json()) as { id: number }).id;
  const project = await request.post("/api/projects", {
    data: { customer_id: id, name: "Audit", work_item_id: null },
  });
  expect(project.status()).toBe(201);
  const started = new Date(Date.now() - 10 * 24 * 3_600_000);
  const timer = await startTimer(request, ((await project.json()) as { id: number }).id, started);
  const stopped = await request.post("/api/timers/stop", {
    data: {
      project_id: timer.project_id,
      device_time: new Date(started.getTime() + 2 * 3_600_000).toISOString(),
    },
  });
  expect(stopped.ok()).toBe(true);
  return timer.start_local.slice(0, 10);
}

/** The customer off the Time Tracker again, if it is on it: as seeded for the other specs. */
async function disableAgain(request: APIRequestContext, name: string) {
  const found = (await customers(request)).find((c) => c.name === name);
  if (!found?.enabled) return;
  const response = await request.post(`/api/customers/${found.id}/disable`, { data: {} });
  expect(response.ok()).toBe(true);
}

/** The customer's bonus on `day`, as the Time Tracker shows it (GET /api/time). */
async function bonusOn(request: APIRequestContext, customer: string, day: string) {
  const view = await timeView(request, { start: day, end: day });
  return view.customers.find((c) => c.name === customer)?.projects[0]?.bonus;
}

test("Change bonus from a past day re-prices the cards, and ✕ removes the change", async ({
  page,
  request,
}) => {
  const seeded = await bonus(request);
  expect(seeded.current?.percent).toBe(10); // the seed's
  const since = seeded.current?.valid_from ?? "";
  const name = "Solberg Revision";
  const day = await customerWithEntry(request, name);
  try {
    // Two hours at 1 000 SEK/h, the seed's 10 % bonus on it.
    expect(await bonusOn(request, name, day)).toBe(200);
    await openTimeTracker(page);
    await page.getByRole("tab", { name: "All-Time" }).click();
    await page.getByRole("switch", { name: "Bonus" }).check();
    await expect(total(page, name)).toHaveText("200 SEK");

    await page.getByRole("button", { name: "Bonus 10 %: change it" }).click();
    const drawer = page.getByRole("dialog", { name: "Bonus", exact: true });
    await expect(drawer).toContainText(`10 % since ${dayText(since)}`);
    const history = drawer.getByRole("table", { name: "History" });
    await expect(history.getByRole("row")).toHaveCount(3); // the header, then two periods

    await drawer.getByRole("button", { name: "Change bonus" }).click();
    await drawer.getByRole("spinbutton", { name: "New bonus" }).fill("15");
    await drawer.getByLabel("From").fill(day);
    // Every customer's time from then: this spec's entry first, the seed's after it.
    await expect(drawer.getByRole("status")).toHaveText(
      new RegExp(
        `^Saving re-prices \\d+ entr(y|ies) \\(${dayText(day)}( – [^)]+)?\\): \\+.* SEK.* bonus\\.$`,
      ),
    );

    await drawer.getByRole("button", { name: "Save" }).click();
    const question = drawer.getByRole("alertdialog", { name: "Change your bonus to 15 %?" });
    await expect(question).toContainText(`New bonus15 % from ${dayText(day)}`);
    await expect(question).toContainText(
      "Reports and the Time Tracker show the new amounts, also for time already invoiced.",
    );
    await question.getByRole("button", { name: "Change bonus" }).click();

    await expect(
      notificationBehind(page, new RegExp(`^Bonus 15 % from ${dayText(day)} saved · \\d+ entr`)),
    ).toBeVisible();
    await expect(drawer).toBeVisible(); // saved; the drawer stays open
    await expect(history.getByRole("row")).toHaveCount(4);
    await expect(history.getByRole("row").nth(1)).toHaveText(`${dayText(day)}NEWNow15 %`);
    await expect(history.getByRole("row").nth(2)).toHaveText(
      `${dayText(since)}CHANGED${dayText(addDays(day, -1))}10 %`,
    );
    await expect(drawer).toContainText(`15 % since ${dayText(day)}`);
    await drawer.getByRole("button", { name: "Close", exact: true }).last().click();
    await expect(drawer).toBeHidden();

    // The cards loaded again: 15 % of two hours at 1 000 SEK/h, as the API has it.
    await expect(total(page, name)).toHaveText("300 SEK");
    expect(await bonusOn(request, name, day)).toBe(300);

    await page.getByRole("button", { name: "Bonus 15 %: change it" }).click();
    await drawer
      .getByRole("button", { name: `Remove the bonus change on ${dayText(day)}` })
      .click();
    const removing = drawer.getByRole("alertdialog", {
      name: `Remove the bonus change on ${dayText(day)}?`,
    });
    await expect(removing).toContainText(`From ${dayText(day)}10 %, the earlier bonus`);
    await removing.getByRole("button", { name: "Remove" }).click();

    await expect(
      notificationBehind(page, new RegExp(`^Bonus change on ${dayText(day)} removed · \\d+ entr`)),
    ).toBeVisible();
    await expect(drawer).toBeVisible(); // removed at once; the drawer stays open
    await expect(history.getByRole("row")).toHaveCount(3);
    await expect(drawer).toContainText(`10 % since ${dayText(since)}`);
    expect(await bonus(request)).toEqual(seeded);
    await drawer.getByRole("button", { name: "Close", exact: true }).last().click();
    await expect(drawer).toBeHidden();
    await expect(total(page, name)).toHaveText("200 SEK");
    await expect(page.getByRole("button", { name: "Bonus 10 %: change it" })).toBeVisible();
  } finally {
    // A change a failure left behind: removed, so the other specs find the seed's bonus.
    if ((await bonus(request)).periods.some((p) => p.valid_from === day)) {
      const removed = await request.post("/api/bonus/remove", { data: { valid_from: day } });
      expect(removed.ok()).toBe(true);
    }
    await disableAgain(request, name);
  }
});

test("the Bonus drawer covers the screen at phone width", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openTimeTracker(page);

  await page.getByRole("button", { name: "Bonus 10 %: change it" }).click();
  const drawer = page.getByRole("dialog", { name: "Bonus", exact: true });
  await expect(drawer).toBeVisible();

  // Once it has slid in from the right: the whole width.
  await expect.poll(async () => await drawer.boundingBox()).toMatchObject({ x: 0, width: 390 });
  await expect(drawer.getByRole("table", { name: "History" })).toBeInViewport();
  await drawer.getByRole("button", { name: "Change bonus" }).click();
  await expect(drawer.getByRole("spinbutton", { name: "New bonus" })).toBeInViewport();
  await expect(drawer.getByLabel("From")).toBeInViewport();
  await drawer.getByRole("button", { name: "Keep the bonus" }).click();
  await drawer.getByRole("button", { name: "Close", exact: true }).last().click();
  await expect(drawer).toBeHidden();
});
