/**
 * Settings › Data › Import time from Excel at /next/settings/data (spec
 * next-ui-build-6 D4, D5; ticket 08): rows pasted for two customers, one of
 * the seed's (Granvik Logistik) and a new one (Nordvik Konsult), show their
 * columns, preview and customers; the new one unticked, Import adds the
 * other's entries, which the API then lists, and Earlier imports shows the
 * import; its Undo asks in an alert dialog and removes them, and the row says
 * "Undone". At a phone's width the preview and the customers grid scroll
 * sideways inside the card, and the Undo dialog fits the screen.
 *
 * The pasted days are long past and carry a comment of the test's own, so no
 * other spec's numbers see them, and none is "already here". The new customer
 * is never imported, so it is never created; and whatever a test imported is
 * undone after it (afterEach), so the account is as it was for the next spec.
 */
import { expect, test, type APIRequestContext, type Page, type Response } from "@playwright/test";
import type { components } from "../src/api/schema";
import { noUpdateBadge, projectId } from "./global-setup";

type Customers = components["schemas"]["Customers"];
type EarlierImport = components["schemas"]["EarlierImport"];
type PasteImported = components["schemas"]["PasteImported"];
type ProjectEntries = components["schemas"]["ProjectEntries"];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const HEADER = ["Date", "Customer", "Project", "Hours", "Comment"];
const FIRST = "2025-11-03";
const LAST = "2025-11-05";

/** A few rows for two customers: the seed's Granvik Logistik, and a new one. */
function pasteFor(comment: string): string {
  return [
    HEADER,
    [FIRST, "Granvik Logistik", "Support", "2.5", comment],
    ["2025-11-04", "Nordvik Konsult", "Audit", "4", comment],
    [LAST, "Granvik Logistik", "Route planning", "1.5", comment],
  ]
    .map((row) => row.join("\t"))
    .join("\n");
}

/** The imports a test made: undone after it, if they are not. */
const made: string[] = [];

test.beforeEach(async ({ page }) => {
  await noUpdateBadge(page);
});

test.afterEach(async ({ request }) => {
  const listed = await earlierImports(request);
  for (const batch of made.splice(0)) {
    if (listed.some((m) => m.batch === batch && !m.undone)) {
      const response = await request.post(`/api/data/paste/imports/${batch}/undo`);
      expect(response.ok()).toBe(true);
    }
  }
});

async function json<T>(response: Awaited<ReturnType<APIRequestContext["get"]>>): Promise<T> {
  if (!response.ok()) {
    throw new Error(`${response.url()} answered ${response.status()}: ${await response.text()}`);
  }
  return (await response.json()) as T;
}

async function earlierImports(request: APIRequestContext): Promise<EarlierImport[]> {
  return json<EarlierImport[]>(await request.get("/api/data/paste/imports"));
}

/** A seeded project's entries on the pasted days that carry `comment`. */
async function pastedEntries(
  request: APIRequestContext,
  project: string,
  comment: string,
): Promise<ProjectEntries["entries"]> {
  const id = await projectId(request, "Granvik Logistik", project);
  const { entries } = await json<ProjectEntries>(
    await request.get(`/api/projects/${id}/entries`, { params: { start: FIRST, end: LAST } }),
  );
  return entries.filter((entry) => entry.comment === comment);
}

async function customerNames(request: APIRequestContext): Promise<string[]> {
  return (await json<Customers>(await request.get("/api/customers"))).customers.map((c) => c.name);
}

/**
 * When an import was made, as its row shows it: the API's time in the user's
 * zone, "2 Nov 2026, 10:31".
 */
function when(earlier: EarlierImport): string {
  const [, year, month, day, hour, minute] = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(
    earlier.imported,
  )!;
  return `${Number(day)} ${MONTHS[Number(month) - 1]} ${year}, ${hour}:${minute}`;
}

function card(page: Page) {
  return page.getByRole("region", { name: "Import time from Excel", exact: true });
}

function pasteBox(page: Page) {
  return card(page).getByRole("textbox", { name: "Paste rows copied from Excel" });
}

function preview(page: Page) {
  return card(page).getByRole("table", { name: "The paste's first rows" });
}

function customers(page: Page) {
  return card(page).getByRole("table", { name: "Customers in the paste" });
}

function customerRow(page: Page, name: string) {
  return customers(page).getByRole("row").filter({ hasText: name });
}

function earlierList(page: Page) {
  return card(page).getByRole("list", { name: "Earlier imports" });
}

/** A notification (the shell's toasts are list items named by their text). */
function notification(page: Page, text: string) {
  return page.getByRole("listitem", { name: text });
}

async function openData(page: Page) {
  await page.goto("/next/settings/data");
  await expect(card(page).getByRole("heading", { level: 3 })).toHaveText("Import time from Excel");
}

/** Pastes `text` and waits for its customers. */
async function paste(page: Page, text: string) {
  await pasteBox(page).fill(text);
  await expect(customers(page)).toBeVisible();
}

/** Unticks the new customer and imports the rest: the import's answer. */
async function importGranvik(page: Page): Promise<PasteImported> {
  await card(page).getByRole("checkbox", { name: "Import Nordvik Konsult" }).uncheck();
  const answered = page.waitForResponse(
    (response: Response) =>
      new URL(response.url()).pathname === "/api/data/paste/import" &&
      response.request().method() === "POST",
  );
  await card(page).getByRole("button", { name: "Import 2 entries" }).click();
  const response = await answered;
  expect(response.status()).toBe(200);
  const imported = (await response.json()) as PasteImported;
  made.push(imported.batch);
  return imported;
}

test("rows pasted for two customers import the ticked one's, and Undo removes them", async ({
  page,
  request,
}) => {
  const comment = "Pasted in the Excel import's e2e";
  await openData(page);
  await expect(card(page).getByRole("link", { name: "How it works" })).toHaveAttribute(
    "href",
    "/next/settings/help/excel_import",
  );
  await expect(pasteBox(page)).toHaveAttribute(
    "placeholder",
    "Select your table in Excel, header row included, copy it and paste it here",
  );

  await paste(page, pasteFor(comment));

  // Its header and columns, guessed, over the preview.
  await expect(
    card(page).getByRole("checkbox", { name: "The first row is a header" }),
  ).toBeChecked();
  const fields = ["date", "customer", "project", "hours", "comment"];
  for (const [i, field] of fields.entries()) {
    await expect(card(page).getByRole("combobox", { name: `Column ${i + 1} is` })).toHaveValue(
      field,
    );
  }
  await expect(preview(page).getByRole("row")).toHaveCount(5); // the selects, the header, 3 rows
  await expect(preview(page).getByRole("row").nth(1)).toHaveText(HEADER.join(""));
  await expect(preview(page).getByRole("row").nth(2)).toContainText("Granvik Logistik");
  await expect(card(page)).toContainText("No problems found.");
  // The customers: the seed's, and the new one with its rate and Active.
  const granvik = customerRow(page, "Granvik Logistik");
  await expect(granvik).toContainText("Already here · 2 projects");
  await expect(granvik).toContainText("3 – 5 Nov 2025");
  await expect(granvik).toContainText("Support, Route planning");
  await expect(granvik).toContainText("Its own rate");
  await expect(granvik.getByRole("textbox")).toHaveCount(0);
  const nordvik = customerRow(page, "Nordvik Konsult");
  await expect(nordvik).toContainText("New customer · 1 project");
  await expect(nordvik).toContainText("4 Nov 2025");
  await expect(nordvik).toContainText("Audit (new)");
  await expect(
    nordvik.getByRole("textbox", { name: "Hourly rate for Nordvik Konsult" }),
  ).toBeVisible();
  await expect(nordvik).toContainText("SEK");
  // Its time is long past: it would start not Active.
  await expect(
    nordvik.getByRole("checkbox", { name: "Make Nordvik Konsult active" }),
  ).not.toBeChecked();
  for (const name of ["Granvik Logistik", "Nordvik Konsult"]) {
    await expect(card(page).getByRole("checkbox", { name: `Import ${name}` })).toBeChecked();
  }
  await expect(card(page).getByRole("button", { name: "Import 3 entries" })).toBeEnabled();

  const imported = await importGranvik(page);

  expect(imported.imported).toBe(2);
  expect(imported.customers).toEqual([]);
  await expect(
    notification(page, "Imported 2 entries. Undo is under Earlier imports."),
  ).toBeVisible();
  // The card is empty again.
  await expect(pasteBox(page)).toHaveValue("");
  await expect(customers(page)).toHaveCount(0);
  // The entries are there, and the unticked customer was not created.
  const support = await pastedEntries(request, "Support", comment);
  expect(support.map((e) => [e.start_local, e.end_local, e.hours])).toEqual([
    [`${FIRST} 08:00:00`, `${FIRST} 10:30:00`, 2.5],
  ]);
  expect(await pastedEntries(request, "Route planning", comment)).toHaveLength(1);
  expect(await customerNames(request)).not.toContain("Nordvik Konsult");
  // Earlier imports lists it at the top: its date, entries, days (Granvik's
  // two, 3 and 5 Nov) and customers.
  const earlier = (await earlierImports(request))[0];
  expect(earlier).toMatchObject({
    batch: imported.batch,
    entries: 2,
    first: FIRST,
    last: LAST,
    customers: 1,
    undone: false,
  });
  const row = earlierList(page).getByRole("listitem").first();
  await expect(row).toContainText(`${when(earlier)} · 2 entries · 3 – 5 Nov 2025 · 1 customer`);
  await expect(row.locator("time")).toHaveAttribute("datetime", earlier.imported);

  await row.getByRole("button", { name: `Undo the import of ${when(earlier)}` }).click();

  const dialog = page.getByRole("alertdialog", { name: `Undo the import of ${when(earlier)}?` });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(
    "Its 2 time entries are removed. Customers and projects it created stay — disable them if " +
      "you don't need them.",
  );
  // It closes only with Cancel or Undo import.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Undo import" }).click();

  await expect(dialog).toBeHidden();
  await expect(notification(page, "Import undone: 2 entries removed.")).toBeVisible();
  await expect(row).toContainText("Undone");
  await expect(row.getByRole("button")).toHaveCount(0);
  expect(await pastedEntries(request, "Support", comment)).toEqual([]);
  expect(await pastedEntries(request, "Route planning", comment)).toEqual([]);
  expect((await earlierImports(request))[0]).toMatchObject({
    batch: imported.batch,
    entries: 0,
    undone: true,
  });
});

test.describe("at a phone's width", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the preview and the grid scroll sideways inside the card, and Undo's dialog fits", async ({
    page,
    request,
  }) => {
    await openData(page);
    await paste(page, pasteFor("Pasted in the Excel import's e2e at a phone's width"));

    const box = (await card(page).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    for (const table of [preview(page), customers(page)]) {
      const scroll = table.locator("xpath=..");
      const sizes = await scroll.evaluate((element) => ({
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        overflowX: getComputedStyle(element).overflowX,
      }));
      expect(sizes.overflowX).toBe("auto");
      expect(sizes.scrollWidth).toBeGreaterThan(sizes.clientWidth);
      const scrollBox = (await scroll.boundingBox())!;
      expect(scrollBox.x + scrollBox.width).toBeLessThanOrEqual(box.x + box.width);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    for (const name of ["Start over", "Import 3 entries"]) {
      const button = (await card(page).getByRole("button", { name }).boundingBox())!;
      expect(button.x + button.width).toBeLessThanOrEqual(box.x + box.width);
    }

    const imported = await importGranvik(page);
    const earlier = (await earlierImports(request)).find((m) => m.batch === imported.batch)!;
    await earlierList(page)
      .getByRole("listitem")
      .first()
      .getByRole("button", { name: `Undo the import of ${when(earlier)}` })
      .click();

    const dialog = page.getByRole("alertdialog", { name: `Undo the import of ${when(earlier)}?` });
    await expect(dialog).toBeVisible();
    const dialogBox = (await dialog.boundingBox())!;
    expect(dialogBox.x).toBeGreaterThanOrEqual(0);
    expect(dialogBox.x + dialogBox.width).toBeLessThanOrEqual(390);
    expect(dialogBox.y).toBeGreaterThanOrEqual(0);
    expect(dialogBox.y + dialogBox.height).toBeLessThanOrEqual(844);
    for (const name of ["Cancel", "Undo import"]) {
      const button = (await dialog.getByRole("button", { name, exact: true }).boundingBox())!;
      expect(button.x + button.width).toBeLessThanOrEqual(390);
    }

    await dialog.getByRole("button", { name: "Undo import" }).click();
    await expect(notification(page, "Import undone: 2 entries removed.")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
  });
});
