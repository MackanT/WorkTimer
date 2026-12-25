/**
 * Edit order on /next/time (spec next-ui-build-2, ticket 09; decision 35):
 * "Edit order" in the toolbar turns edit mode on; the cards move with ← / →,
 * the projects with ↑ / ↓ and on desktop by dragging within their card, and
 * "Sort by use (60 days)" puts a card's most used projects first. "Save
 * order" saves every position: after a reload the cards are in that order.
 * "Cancel" throws the changes away. At phone width there are the arrows only.
 * Meanwhile nothing but the order changes: the ⋮ menus, "Add project" and the
 * dashed "Add customer" card are disabled (spec C18).
 *
 * The specs share one seeded database: each test here puts the order back as
 * it found it, through PUT /api/order, so the other specs find the Time
 * Tracker in its usual order. No timer runs, so the hours "Sort by use" sorts
 * by hold still.
 */
import { expect, test, type Page } from "@playwright/test";
import { discardRunningTimers, noUpdateBadge, timeView, type TimeView } from "./global-setup";

/** Seeded with three projects, which no other spec changes. */
const GRANVIK = "Granvik Logistik";
/** Seeded with four projects, with time on them over the last 60 days. */
const SOLBERGA = "Solberga Energi";

/** The order the Time Tracker had when the test began. */
let before: TimeView;

test.beforeEach(async ({ page, request }) => {
  await noUpdateBadge(page);
  await discardRunningTimers(request);
  before = await timeView(request, { span: "Day" });
});

test.afterEach(async ({ request }) => {
  const response = await request.put("/api/order", { data: orderOf(before) });
  expect(response.ok()).toBe(true);
});

/** A view's order as PUT /api/order takes it. */
function orderOf(view: TimeView) {
  return {
    customers: view.customers.map((customer) => customer.id),
    projects: Object.fromEntries(
      view.customers.map((customer) => [customer.id, customer.projects.map((p) => p.id)]),
    ),
  };
}

/** The customers' names in the view's order. */
function names(view: TimeView): string[] {
  return view.customers.map((customer) => customer.name);
}

/** A customer of the view's. */
function customerOf(view: TimeView, customer: string): TimeView["customers"][number] {
  const found = view.customers.find((c) => c.name === customer);
  if (!found) throw new Error(`No customer ${customer} on the Time Tracker`);
  return found;
}

/** A customer's projects' names in the view's order. */
function projectNames(view: TimeView, customer: string): string[] {
  return customerOf(view, customer).projects.map((project) => project.name);
}

async function openTimeTracker(page: Page) {
  await page.goto("/next/time");
  await expect(page.getByRole("region", { name: GRANVIK })).toBeVisible();
}

async function startEditing(page: Page) {
  await page.getByRole("button", { name: "Edit order" }).click();
  await expect(page.getByRole("button", { name: "Save order" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel" })).toBeVisible();
}

function card(page: Page, customer: string) {
  return page.getByRole("region", { name: customer });
}

function projectRow(page: Page, customer: string, project: string) {
  return card(page, customer)
    .getByRole("listitem")
    .filter({ has: page.getByTitle(project, { exact: true }) });
}

/** The cards' names, in the page's order. */
function cardNames(page: Page) {
  return page.getByRole("heading", { level: 2 });
}

/** A card's project names, top row first. */
function rowNames(page: Page, customer: string) {
  return card(page, customer).locator("li > span[title]");
}

/** A notification (the shell's toasts are list items named by their text). */
function notification(page: Page, text: string) {
  return page.getByRole("listitem", { name: text });
}

async function saveOrder(page: Page) {
  await page.getByRole("button", { name: "Save order" }).click();
  await expect(notification(page, "Order saved")).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit order" })).toBeVisible();
}

/** `items` with the one at `index` swapped with the one after it. */
function swapped<T>(items: T[], index: number): T[] {
  const next = [...items];
  [next[index], next[index + 1]] = [next[index + 1], next[index]];
  return next;
}

test("moves a card and a project, saves, and the order is there after a reload", async ({
  page,
  request,
}) => {
  const [first, second] = names(before);
  const granvik = projectNames(before, GRANVIK);
  await openTimeTracker(page);
  await startEditing(page);
  await expect(page.getByRole("button", { name: `Move ${first} left` })).toBeDisabled();
  await expect(page.getByRole("button", { name: `Move ${granvik[0]} up` })).toBeDisabled();
  // No box starts a timer meanwhile.
  for (const box of await card(page, GRANVIK).getByRole("checkbox").all()) {
    await expect(box).toBeDisabled();
  }

  await page.getByRole("button", { name: `Move ${first} right` }).click();
  await projectRow(page, GRANVIK, granvik[1])
    .getByRole("button", { name: `Move ${granvik[1]} up` })
    .click();

  const cards = swapped(names(before), 0);
  const rows = swapped(granvik, 0);
  await expect(cardNames(page)).toHaveText(cards);
  await expect(rowNames(page, GRANVIK)).toHaveText(rows);
  expect(names(await timeView(request, { span: "Day" }))).toEqual(names(before)); // not yet saved

  await saveOrder(page);

  await expect(cardNames(page)).toHaveText(cards);
  const saved = await timeView(request, { span: "Day" });
  expect(names(saved).slice(0, 2)).toEqual([second, first]);
  expect(projectNames(saved, GRANVIK)).toEqual(rows);
  await page.reload();
  await expect(cardNames(page)).toHaveText(cards);
  await expect(rowNames(page, GRANVIK)).toHaveText(rows);
});

test("Sort by use (60 days) puts the most used projects first, and Save order keeps it", async ({
  page,
  request,
}) => {
  const solberga = customerOf(before, SOLBERGA);
  const response = await request.get(`/api/customers/${solberga.id}/usage`);
  expect(response.ok()).toBe(true);
  const usage = (await response.json()) as { projects: { project_id: number; hours: number }[] };
  const hours = new Map(usage.projects.map((p) => [p.project_id, p.hours]));
  // Most used first; a stable sort, so those without time keep their order at the bottom.
  const expected = [...solberga.projects]
    .sort((a, b) => (hours.get(b.id) ?? 0) - (hours.get(a.id) ?? 0))
    .map((project) => project.name);
  await openTimeTracker(page);
  await startEditing(page);

  await card(page, SOLBERGA).getByRole("button", { name: "Sort by use (60 days)" }).click();

  await expect(notification(page, "Sorted by use: Save order keeps it")).toBeVisible();
  await expect(rowNames(page, SOLBERGA)).toHaveText(expected);
  await saveOrder(page);
  await page.reload();
  await expect(rowNames(page, SOLBERGA)).toHaveText(expected);
  expect(projectNames(await timeView(request, { span: "Day" }), SOLBERGA)).toEqual(expected);
});

test("Cancel throws the changes away", async ({ page, request }) => {
  const [first] = names(before);
  const granvik = projectNames(before, GRANVIK);
  await openTimeTracker(page);
  await startEditing(page);
  await page.getByRole("button", { name: `Move ${first} right` }).click();
  await page.getByRole("button", { name: `Move ${granvik[0]} down` }).click();
  await expect(cardNames(page)).toHaveText(swapped(names(before), 0));

  await page.getByRole("button", { name: "Cancel" }).click();

  await expect(page.getByRole("button", { name: "Edit order" })).toBeVisible();
  await expect(cardNames(page)).toHaveText(names(before));
  await expect(rowNames(page, GRANVIK)).toHaveText(granvik);
  await page.reload();
  await expect(cardNames(page)).toHaveText(names(before));
  expect(orderOf(await timeView(request, { span: "Day" }))).toEqual(orderOf(before));
});

test("only the order changes: the menus and the add buttons are disabled, and say why", async ({
  page,
}) => {
  const granvik = projectNames(before, GRANVIK);
  await openTimeTracker(page);
  await startEditing(page);
  const disabled = [
    card(page, GRANVIK).getByRole("button", { name: `${GRANVIK} menu` }),
    projectRow(page, GRANVIK, granvik[0]).getByRole("button", { name: `${granvik[0]} menu` }),
    card(page, GRANVIK).getByRole("button", { name: "Add project" }),
    page.getByRole("button", { name: "Add customer", exact: true }),
  ];

  for (const each of disabled) {
    await expect(each).toBeDisabled();
    await expect(each).toHaveAttribute("title", "Not while editing the order");
    await each.click({ force: true }); // a click on it anyway
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }

  // The order still moves, and Cancel ends edit mode with everything enabled again.
  await page.getByRole("button", { name: `Move ${granvik[0]} down` }).click();
  await expect(rowNames(page, GRANVIK)).toHaveText(swapped(granvik, 0));
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("button", { name: "Edit order" })).toBeVisible();
  for (const each of disabled) await expect(each).toBeEnabled();
  await disabled[0].click();
  await expect(page.getByRole("menu")).toBeVisible();
});

test("a row drags within its card, with the keyboard and the mouse", async ({ page, request }) => {
  const granvik = projectNames(before, GRANVIK);
  await openTimeTracker(page);
  await startEditing(page);

  // The keyboard: pick the top row up at its grip, one place down, drop it,
  // each key once the one before has been heard (as a person presses them).
  const grip = card(page, GRANVIK).getByRole("button", { name: `Drag ${granvik[0]}` });
  const said = card(page, GRANVIK).getByRole("status");
  await grip.focus();
  await page.keyboard.press("Space");
  await expect(grip).toHaveAttribute("aria-pressed", "true");
  // The first ↓ only once the drag takes keys. @dnd-kit's KeyboardSensor adds
  // its keydown listener in a setTimeout after Space (KeyboardSensor.attach()
  // in node_modules/@dnd-kit/core), and Chrome can run a key before a timer that
  // waits, so under load a ↓ pressed at once was lost. The row over its own
  // place shows the rows measured; a timer set in the page now runs after the
  // sensor's (timers of one delay run in the order they were set), so then the
  // sensor listens, and the ↓ is pressed once.
  await expect(said).toHaveText(`${granvik[0]} is at position 1 of 3.`);
  await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve)));
  await page.keyboard.press("ArrowDown");
  await expect(said).toHaveText(`${granvik[0]} is at position 2 of 3.`);
  await page.keyboard.press("Space");
  await expect(said).toHaveText(`${granvik[0]} was dropped at position 2 of 3.`);
  const once = swapped(granvik, 0);
  await expect(rowNames(page, GRANVIK)).toHaveText(once);

  // The mouse: the bottom row from anywhere on it onto the top one.
  const from = projectRow(page, GRANVIK, once[2]).getByTitle(once[2], { exact: true });
  const to = await projectRow(page, GRANVIK, once[0]).boundingBox();
  const start = await from.boundingBox();
  if (!start || !to) throw new Error("The rows are not on the page");
  await page.mouse.move(start.x + 10, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.x + 10, start.y + start.height / 2 - 10, { steps: 4 });
  await page.mouse.move(start.x + 10, to.y + to.height / 4, { steps: 12 });
  await page.mouse.up();
  const twice = [once[2], once[0], once[1]];
  await expect(rowNames(page, GRANVIK)).toHaveText(twice);
  // @dnd-kit swallows clicks for 50 ms after a drop (the click that ends a drag
  // is no click on what lies under it): a person's next click comes later.
  await page.waitForTimeout(100);

  await saveOrder(page);
  expect(projectNames(await timeView(request, { span: "Day" }), GRANVIK)).toEqual(twice);
});

test("at phone width the arrows move the projects, and there is nothing to drag", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const granvik = projectNames(before, GRANVIK);
  await openTimeTracker(page);
  await startEditing(page);
  await expect(page.getByRole("button", { name: "Save order" })).toBeInViewport();

  await expect(card(page, GRANVIK).getByRole("button", { name: /^Drag / })).toHaveCount(0);
  const down = card(page, GRANVIK).getByRole("button", { name: `Move ${granvik[0]} down` });
  await down.scrollIntoViewIfNeeded();
  await expect(down).toBeInViewport();
  const row = await projectRow(page, GRANVIK, granvik[0]).boundingBox();
  expect(row && row.x >= 0 && row.x + row.width <= 390).toBe(true);
  await down.click();
  await expect(rowNames(page, GRANVIK)).toHaveText(swapped(granvik, 0));

  await saveOrder(page);
  expect(projectNames(await timeView(request, { span: "Day" }), GRANVIK)).toEqual(
    swapped(granvik, 0),
  );
});
