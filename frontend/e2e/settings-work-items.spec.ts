/**
 * Settings › Work items at /next/settings/work-items (spec next-ui-build-8
 * D15, D2, D10; ticket 16): the Form defaults card opens on the user's first
 * tracker and All types, as NiceGUI's card does; a default saved there is
 * kept after a reload, and NiceGUI's Settings shows it, both apps reading and
 * writing the one tracker_defaults.yml through src/work_item_settings.py; a
 * connected tracker's type offers its own columns, and a Jira tracker shows
 * neither Initial board column nor Branch name template; and at a phone's
 * width the card and each of its fields are the screen's whole width, nothing
 * wider than it.
 *
 * The specs share one database and one settings folder: the save is on the
 * seed's Company DevOps, a tracker no customer uses, so no add form reads its
 * defaults, and each test puts them back afterwards, through the API.
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { discardRunningTimers, noUpdateBadge } from "./global-setup";

type Settings = components["schemas"]["FormDefaultsSettings"];
type Defaults = components["schemas"]["FormDefaults"];

const PATH = "/api/settings/work-items/form-defaults";

/** The seed's trackers, by name: the first (both cards open on it), Jira and the Demo's. */
const DEVOPS = "Company DevOps";
const JIRA = "Company Jira";
const DEMO = "Demo tracker";

/** What the test saves for Company DevOps, All types. */
const SAVED = {
  state: "Active",
  priority: "1",
  source: "Email",
  contact: "Kim Contact",
  branch: "feat/{{id}}-{{title}}",
};

async function formDefaults(request: APIRequestContext): Promise<Settings> {
  const response = await request.get(PATH);
  if (!response.ok()) throw new Error(`${PATH} answered ${response.status()}`);
  return (await response.json()) as Settings;
}

/** Company DevOps's All types defaults as they were before the test. */
let original: Defaults;

test.beforeEach(async ({ page, request }) => {
  await noUpdateBadge(page);
  await discardRunningTimers(request);
  const settings = await formDefaults(request);
  original = settings.trackers.find((t) => t.tracker === DEVOPS)!.types[0].defaults;
});

test.afterEach(async ({ request }) => {
  const response = await request.put(PATH, { data: { tracker: DEVOPS, type: "*", ...original } });
  if (!response.ok()) throw new Error(`${PATH} answered ${response.status()}`);
});

/** The open section: the region its heading names. */
function section(page: Page) {
  return page.getByRole("region", { name: "Work items", exact: true });
}

function card(page: Page) {
  return section(page).getByRole("region", { name: "Form defaults", exact: true });
}

/** A notification (the shell's toasts are list items named by their text). */
function notification(page: Page, text: string) {
  return page.getByRole("listitem", { name: text });
}

/** A select or a free-entry field (both comboboxes), by its label. */
function combobox(where: Locator, name: string) {
  return where.getByRole("combobox", { name, exact: true });
}

function textbox(where: Locator, name: string) {
  return where.getByRole("textbox", { name, exact: true });
}

async function openWorkItems(page: Page): Promise<Locator> {
  await page.goto("/next/settings/work-items");
  await expect(section(page).getByRole("heading", { level: 2 })).toHaveText("Work items");
  await expect(section(page)).toContainText("Form defaults, templates, contacts");
  const defaults = card(page);
  await expect(combobox(defaults, "Tracker")).toBeVisible();
  return defaults;
}

/** The texts a native select offers, in order. */
async function optionTexts(select: Locator): Promise<string[]> {
  return select.locator("option").allTextContents();
}

/** Expects the fields to show what the test saved. */
async function expectSaved(defaults: Locator): Promise<void> {
  await expect(combobox(defaults, "State")).toHaveValue(SAVED.state);
  await expect(combobox(defaults, "Priority")).toHaveValue(SAVED.priority);
  await expect(combobox(defaults, "Source")).toHaveValue(SAVED.source);
  await expect(textbox(defaults, "Contact person")).toHaveValue(SAVED.contact);
  await expect(textbox(defaults, "Branch name template")).toHaveValue(SAVED.branch);
}

test("a default saved is there after a reload, and NiceGUI's Settings shows it", async ({
  page,
  request,
}) => {
  // The first tracker by name: the one both cards open on.
  expect((await formDefaults(request)).trackers[0].tracker).toBe(DEVOPS);
  const defaults = await openWorkItems(page);
  await expect(combobox(defaults, "Tracker")).toHaveValue(DEVOPS);
  await expect(combobox(defaults, "Work item type")).toHaveValue("*");
  // Not connected: its tracker type's own levels (Azure DevOps' Agile, as NiceGUI's card lists them).
  expect(await optionTexts(combobox(defaults, "Work item type"))).toEqual([
    "All types",
    "Epic",
    "Feature",
    "User Story",
  ]);
  const save = defaults.getByRole("button", { name: "Save defaults" });
  await expect(save).toBeDisabled();

  // Not connected (no customer uses it): State and Source take what is typed.
  await combobox(defaults, "State").fill(SAVED.state);
  await page.keyboard.press("Escape");
  await combobox(defaults, "Priority").selectOption(SAVED.priority);
  await combobox(defaults, "Source").fill(SAVED.source);
  await page.keyboard.press("Escape");
  await textbox(defaults, "Contact person").fill(SAVED.contact);
  await textbox(defaults, "Branch name template").fill(SAVED.branch);
  await expect(defaults).toContainText("Not saved yet.");
  await save.click();

  await expect(notification(page, `Defaults saved for ${DEVOPS} (All types)`)).toBeVisible();
  await expect(save).toBeDisabled();
  expect(
    (await formDefaults(request)).trackers.find((t) => t.tracker === DEVOPS)!.types[0].defaults,
  ).toEqual({
    state: SAVED.state,
    priority: Number(SAVED.priority),
    column: null,
    source: SAVED.source,
    contact_person: SAVED.contact,
    branch_template: SAVED.branch,
  });

  await page.reload();
  const reloaded = card(page);
  await expect(combobox(reloaded, "Tracker")).toHaveValue(DEVOPS);
  await expectSaved(reloaded);

  // NiceGUI's Settings, on its Trackers tab: its card opens on the same tracker and All types.
  // (Its State shows only a state among the connected ones it offers: none here.)
  await page.goto("/settings");
  const old = page.locator(".q-card").filter({ hasText: "Work-item form defaults" });
  await expect(old).toContainText(DEVOPS);
  await expect(old.getByLabel("Source")).toHaveValue(SAVED.source);
  await expect(old.getByLabel("Contact person")).toHaveValue(SAVED.contact);
  await expect(old.getByLabel("Branch name template")).toHaveValue(SAVED.branch);
});

test("a type offers its own columns, and a Jira tracker shows no column nor branch template", async ({
  page,
}) => {
  const defaults = await openWorkItems(page);

  // The Demo's User Story: the Webshop's board columns (it asks again while the Demo connects).
  await combobox(defaults, "Tracker").selectOption(DEMO);
  await combobox(defaults, "Work item type").selectOption("User Story");
  const column = combobox(defaults, "Initial board column");
  await expect(column).toBeVisible();
  await expect
    .poll(() => optionTexts(column))
    .toEqual(["No default", "New", "Active", "Resolved", "Closed"]);
  await expect(textbox(defaults, "Branch name template")).toBeVisible();

  await combobox(defaults, "Tracker").selectOption(JIRA);
  await expect(combobox(defaults, "Work item type")).toHaveValue("*");
  await expect(combobox(defaults, "State")).toBeVisible();
  await expect(combobox(defaults, "Initial board column")).toHaveCount(0);
  await expect(textbox(defaults, "Branch name template")).toHaveCount(0);
  await expect(defaults.getByRole("button", { name: "Save defaults" })).toBeDisabled();
});

test.describe("at a phone's width", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the card and each of its fields are the screen's whole width", async ({ page }) => {
    const defaults = await openWorkItems(page);

    const box = (await defaults.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    // One field a row, each the card's width less its padding (18 px) and border (1 px).
    const fields = defaults.locator(".fui-Field");
    expect(await fields.count()).toBeGreaterThanOrEqual(6);
    for (const field of await fields.all()) {
      const one = (await field.boundingBox())!;
      expect(Math.abs(one.x - (box.x + 19))).toBeLessThan(1);
      expect(Math.abs(one.width - (box.width - 38))).toBeLessThan(1);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
  });
});
