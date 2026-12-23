/**
 * The Export drawer on /next/reports (spec next-ui-build-4 D11, ticket 07):
 * the toolbar's Export opens it as the page stands. From Month with one
 * customer selected it opens on that month with that customer's projects
 * ticked; from another period on last month, all ticked. Excel and PDF
 * download under the names the API gives (Content-Disposition), and the
 * drawer stays open. At a phone's width it covers the screen.
 *
 * The seed's entries go back about three months on weekdays, and other specs
 * rename and disable customers: what the drawer should show is read from
 * GET /api/reports and GET /api/exports/tree themselves.
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import type { components } from "../src/api/schema";
import { noUpdateBadge } from "./global-setup";

type ExportTree = components["schemas"]["ExportTree"];
type ExportCustomer = components["schemas"]["ExportCustomer"];
type Report = components["schemas"]["Report"];

test.beforeEach(async ({ page }) => {
  await noUpdateBadge(page);
});

async function json<T>(response: Awaited<ReturnType<APIRequestContext["get"]>>): Promise<T> {
  if (!response.ok()) {
    throw new Error(`${response.url()} answered ${response.status()}: ${await response.text()}`);
  }
  return (await response.json()) as T;
}

/** A month's report, `offset` months back (GET /api/reports). */
async function monthReport(request: APIRequestContext, offset: number): Promise<Report> {
  return json<Report>(await request.get("/api/reports", { params: { period: "month", offset } }));
}

/** The Export drawer's tree of `month`; without one, last month's (GET /api/exports/tree). */
async function exportTree(request: APIRequestContext, month?: string): Promise<ExportTree> {
  return json<ExportTree>(
    await request.get("/api/exports/tree", month ? { params: { month } } : undefined),
  );
}

/**
 * A month the page can show from Month (`offset` back) with time for two
 * customers or more, and one of them that the customer list offers: this
 * month, or, early in a month that has no time yet, the one two back (the
 * seed's entries cover it whole, and it is not last month, where the drawer
 * opens anyway).
 */
async function monthWithCustomers(request: APIRequestContext) {
  for (const offset of [0, -2]) {
    const shown = await monthReport(request, offset);
    const month = shown.range.start.slice(0, 7);
    const tree = await exportTree(request, month);
    const offered = new Set(shown.customers.filter((c) => c.enabled).map((c) => c.id));
    const customer = tree.customers.find((c) => offered.has(c.id));
    if (customer && tree.customers.length > 1) return { offset, month, customer, tree };
  }
  throw new Error("No month with time for two customers in the seeded data");
}

/** The name in a Content-Disposition, filename* first (RFC 6266). */
function dispositionName(header: string | undefined): string {
  const extended = /filename\*=UTF-8''([^;\s]+)/i.exec(header ?? "");
  if (extended) return decodeURIComponent(extended[1]);
  return /filename="([^"]*)"/.exec(header ?? "")?.[1] ?? "";
}

/** The name the API gives the file of these projects in the month. */
async function apiName(
  request: APIRequestContext,
  kind: "excel" | "pdf",
  month: string,
  projectIds: number[],
): Promise<string> {
  const response = await request.post(`/api/exports/${kind}`, {
    data: { month, project_ids: projectIds },
  });
  expect(response.ok()).toBe(true);
  return dispositionName(response.headers()["content-disposition"]);
}

function projectIds(customers: readonly ExportCustomer[]): number[] {
  return customers.flatMap((customer) => customer.projects.map((project) => project.id));
}

function drawerOf(page: Page): Locator {
  return page.getByRole("dialog", { name: "Export a month", exact: true });
}

/** Opens Reports and waits for its report. */
async function openReports(page: Page): Promise<void> {
  await page.goto("/next/reports");
  await expect(page.getByRole("group", { name: "Total hours", exact: true })).toBeVisible();
}

/** Clicks `button`, and answers the file it downloads: its name and bytes. */
async function download(page: Page, button: Locator): Promise<{ name: string; bytes: Buffer }> {
  const downloading = page.waitForEvent("download");
  await button.click();
  const file = await downloading;
  return { name: file.suggestedFilename(), bytes: readFileSync(await file.path()) };
}

test("from Month with one customer selected, the drawer opens on that month with that customer", async ({
  page,
  request,
}) => {
  const { offset, month, customer, tree } = await monthWithCustomers(request);
  await openReports(page);
  for (let step = 0; step > offset; step--) {
    await page.getByRole("button", { name: "Previous month" }).click();
  }
  await page.getByRole("button", { name: "Customers: All customers" }).click();
  const list = page.getByRole("group", { name: "Customers" });
  await list.getByRole("checkbox", { name: customer.name, exact: true }).check();
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("button", { name: `Customers: ${customer.name}` })).toBeVisible();
  await expect(page.locator("[aria-busy='true']")).toHaveCount(0);

  await page.getByRole("button", { name: "Export", exact: true }).click();

  const drawer = drawerOf(page);
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("combobox", { name: "Month" })).toHaveValue(month);
  for (const other of tree.customers) {
    const box = drawer.getByRole("checkbox", { name: other.name, exact: true });
    if (other.id === customer.id) await expect(box).toBeChecked();
    else await expect(box).not.toBeChecked();
  }
  // That customer's box and its projects', no others.
  await expect(drawer.getByRole("checkbox", { checked: true })).toHaveCount(
    1 + customer.projects.length,
  );
  await expect(drawer.getByRole("button", { name: "Excel" })).toBeEnabled();

  // Closing after a change just closes it.
  await drawer.getByRole("checkbox", { name: customer.name, exact: true }).uncheck();
  await expect(drawer.getByRole("button", { name: "Excel" })).toBeDisabled();
  await drawer.getByRole("button", { name: "Close", exact: true }).click();
  await expect(drawer).toBeHidden();
});

test("the Excel and the PDF download under the API's names, and the drawer stays open", async ({
  page,
  request,
}) => {
  const lastMonth = await exportTree(request);
  expect(lastMonth.customers.length).toBeGreaterThan(1);
  const all = projectIds(lastMonth.customers);
  const [first] = lastMonth.customers;
  await openReports(page);
  // From Week the drawer opens on last month, all ticked.
  await page.getByRole("tab", { name: "Week" }).click();

  await page.getByRole("button", { name: "Export", exact: true }).click();

  const drawer = drawerOf(page);
  await expect(drawer.getByRole("combobox", { name: "Month" })).toHaveValue(lastMonth.month);
  await expect(drawer.getByRole("checkbox", { checked: false })).toHaveCount(0);
  await expect(drawer.getByRole("checkbox")).toHaveCount(lastMonth.customers.length + all.length);

  const excel = await download(page, drawer.getByRole("button", { name: "Excel" }));
  expect(excel.name).toBe(await apiName(request, "excel", lastMonth.month, all));
  expect(excel.name).toMatch(/\.xlsx$/);
  expect(excel.bytes.subarray(0, 2).toString()).toBe("PK");
  await expect(drawer).toBeVisible();

  // Every customer: their PDFs in one zip.
  const zip = await download(page, drawer.getByRole("button", { name: "PDF" }));
  expect(zip.name).toBe(await apiName(request, "pdf", lastMonth.month, all));
  expect(zip.name).toMatch(/\.zip$/);
  expect(zip.bytes.subarray(0, 2).toString()).toBe("PK");

  // One customer: its PDF.
  for (const other of lastMonth.customers.slice(1)) {
    await drawer.getByRole("checkbox", { name: other.name, exact: true }).uncheck();
  }
  const pdf = await download(page, drawer.getByRole("button", { name: "PDF" }));
  expect(pdf.name).toBe(await apiName(request, "pdf", lastMonth.month, projectIds([first])));
  expect(pdf.name).toMatch(/\.pdf$/);
  expect(pdf.bytes.subarray(0, 4).toString()).toBe("%PDF");
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("button", { name: "PDF" })).toBeEnabled();
});

test("the drawer covers the screen at a phone's width", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openReports(page);

  await page.getByRole("button", { name: "Export", exact: true }).click();

  const drawer = drawerOf(page);
  await expect(drawer).toBeVisible();
  // Once it has slid in from the right: the whole width.
  await expect.poll(async () => await drawer.boundingBox()).toMatchObject({ x: 0, width: 390 });
  await expect(drawer.getByRole("combobox", { name: "Month" })).toBeInViewport();
  await expect(drawer.getByRole("button", { name: "Excel" })).toBeInViewport();
  await expect(drawer.getByRole("button", { name: "PDF" })).toBeInViewport();
  const width = await drawer.evaluate((element) => element.scrollWidth);
  expect(width).toBeLessThanOrEqual(390);
  await drawer.getByRole("button", { name: "Close", exact: true }).click();
  await expect(drawer).toBeHidden();
});
