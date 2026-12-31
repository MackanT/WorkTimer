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
 * The Description templates card (ticket 17): a level's template saved is
 * there after a reload, an edit not saved is kept while another level shows,
 * and Reset to the shipped one asks first, then puts the shipped one back; at
 * a phone's width its text box is the card's whole width.
 *
 * The specs share one database and one settings folder: the form-defaults
 * save is on the seed's Company DevOps, a tracker no customer uses, so no add
 * form reads its defaults; the template saved is Feature's, which no other
 * spec reads. Each test puts back what it changed afterwards, through the
 * API.
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { discardRunningTimers, noUpdateBadge } from "./global-setup";

type Settings = components["schemas"]["FormDefaultsSettings"];
type Defaults = components["schemas"]["FormDefaults"];
type Templates = components["schemas"]["DescriptionTemplates"];

const PATH = "/api/settings/work-items/form-defaults";
const TEMPLATES = "/api/settings/work-items/templates";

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

async function templates(request: APIRequestContext): Promise<Templates> {
  const response = await request.get(TEMPLATES);
  if (!response.ok()) throw new Error(`${TEMPLATES} answered ${response.status()}`);
  return (await response.json()) as Templates;
}

/** One level's template as the API answers it now. */
async function template(request: APIRequestContext, level: string) {
  return (await templates(request)).levels.find((one) => one.level === level)!;
}

/** Company DevOps's All types defaults as they were before the test. */
let original: Defaults;
/** The description templates as they were before the test. */
let originalTemplates: Templates;

test.beforeEach(async ({ page, request }) => {
  await noUpdateBadge(page);
  await discardRunningTimers(request);
  const settings = await formDefaults(request);
  original = settings.trackers.find((t) => t.tracker === DEVOPS)!.types[0].defaults;
  originalTemplates = await templates(request);
});

test.afterEach(async ({ request }) => {
  const response = await request.put(PATH, { data: { tracker: DEVOPS, type: "*", ...original } });
  if (!response.ok()) throw new Error(`${PATH} answered ${response.status()}`);
  // Each level changed back: the shipped one by a reset, the user's own by saving it again.
  const now = await templates(request);
  for (const before of originalTemplates.levels) {
    const after = now.levels.find((one) => one.level === before.level);
    if (after && after.text === before.text && after.shipped === before.shipped) continue;
    const back = before.shipped
      ? await request.post(`${TEMPLATES}/reset`, { data: { level: before.level } })
      : await request.put(TEMPLATES, { data: { level: before.level, text: before.text } });
    if (!back.ok()) throw new Error(`${TEMPLATES} answered ${back.status()}`);
  }
});

/** The open section: the region its heading names. */
function section(page: Page) {
  return page.getByRole("region", { name: "Work items", exact: true });
}

function card(page: Page) {
  return section(page).getByRole("region", { name: "Form defaults", exact: true });
}

function templatesCard(page: Page) {
  return section(page).getByRole("region", { name: "Description templates", exact: true });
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

/** The templates card, its levels loaded. */
async function openTemplates(page: Page): Promise<Locator> {
  await openWorkItems(page);
  const templates = templatesCard(page);
  await expect(combobox(templates, "Level")).toBeVisible();
  return templates;
}

test("a template saved is there after a reload, and an edit not saved waits on its level", async ({
  page,
  request,
}) => {
  const feature = await template(request, "Feature");
  const epic = await template(request, "Epic");
  const saved = "## What it does\n**Source:** {{source}}\n\n## Done when\n";
  const draft = "## Epic, not saved\n";
  const templates = await openTemplates(page);
  const level = combobox(templates, "Level");
  const box = textbox(templates, "Template");
  const save = templates.getByRole("button", { name: "Save template" });
  const reset = templates.getByRole("button", { name: "Reset to the shipped one" });

  await level.selectOption("Feature");
  await expect(box).toHaveValue(feature.text);
  await expect(save).toBeDisabled();
  await box.fill(saved);
  await expect(save).toBeEnabled();

  // Another level: its own text; Feature's edit waits, its level marked.
  await level.selectOption("Epic");
  await expect(box).toHaveValue(epic.text);
  await expect(save).toBeDisabled();
  expect(await optionTexts(level)).toContain("Feature (not saved)");
  await box.fill(draft);

  // Back on Feature: the edit as it was. Only Feature is saved.
  await level.selectOption("Feature");
  await expect(box).toHaveValue(saved);
  await save.click();

  await expect(
    notification(page, "Feature template saved. New work items use it."),
  ).toBeVisible();
  await expect(save).toBeDisabled();
  await expect(reset).toBeEnabled();
  expect(await template(request, "Feature")).toEqual({
    level: "Feature",
    text: saved,
    shipped: false,
  });
  expect(await template(request, "Epic")).toEqual(epic);
  expect(await optionTexts(level)).toContain("Epic (not saved)");

  // A reload: the saved one is there, the edit not saved gone.
  await page.reload();
  const reloaded = templatesCard(page);
  await combobox(reloaded, "Level").selectOption("Feature");
  await expect(textbox(reloaded, "Template")).toHaveValue(saved);
  await combobox(reloaded, "Level").selectOption("Epic");
  await expect(textbox(reloaded, "Template")).toHaveValue(epic.text);
});

test("Reset to the shipped one asks first, then puts the shipped one back", async ({
  page,
  request,
}) => {
  // The shipped one: what a reset answers. Then the user's own for Feature.
  const answer = await request.post(`${TEMPLATES}/reset`, { data: { level: "Feature" } });
  expect(answer.ok()).toBe(true);
  const shipped = (await answer.json()) as Templates["levels"][number];
  expect(shipped.shipped).toBe(true);
  const own = "## Our own feature\n";
  const put = await request.put(TEMPLATES, { data: { level: "Feature", text: own } });
  expect(put.ok()).toBe(true);
  const templates = await openTemplates(page);
  const box = textbox(templates, "Template");
  const reset = templates.getByRole("button", { name: "Reset to the shipped one" });

  await combobox(templates, "Level").selectOption("Feature");
  await expect(box).toHaveValue(own);
  await reset.click();
  const confirm = page.getByRole("alertdialog", { name: "Reset the Feature template?" });
  await expect(confirm).toContainText("It goes back to the one WorkTimer ships with.");

  // Cancel: nothing changes.
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(box).toHaveValue(own);
  expect((await template(request, "Feature")).text).toBe(own);

  await reset.click();
  await confirm.getByRole("button", { name: "Reset", exact: true }).click();

  await expect(notification(page, "Feature template reset.")).toBeVisible();
  await expect(confirm).toHaveCount(0);
  await expect(box).toHaveValue(shipped.text);
  await expect(reset).toBeDisabled();
  await expect(templates.getByRole("button", { name: "Save template" })).toBeDisabled();
  expect(await template(request, "Feature")).toEqual(shipped);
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

  test("the templates card is inside the screen, its text box the card's whole width", async ({
    page,
  }) => {
    const templates = await openTemplates(page);

    const box = (await templates.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    // The card's width less its padding (18 px) and border (1 px), as the Level field is at most.
    const text = (await templates.locator(".fui-Textarea").boundingBox())!;
    expect(Math.abs(text.x - (box.x + 19))).toBeLessThan(1);
    expect(Math.abs(text.width - (box.width - 38))).toBeLessThan(1);
    const level = (await templates.locator(".fui-Field").first().boundingBox())!;
    expect(level.x + level.width).toBeLessThanOrEqual(box.x + box.width - 19 + 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
  });
});
