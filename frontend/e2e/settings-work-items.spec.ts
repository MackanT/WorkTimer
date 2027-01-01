/**
 * Settings › Work items at /next/settings/work-items (spec next-ui-build-8
 * D15, D2, D10; ticket 16): the Form defaults card opens on the user's first
 * tracker and All types, as NiceGUI's card does; a default saved there is
 * kept after a reload, and NiceGUI's Settings shows it, both apps reading and
 * writing the one tracker_defaults.yml through src/work_item_settings.py; two
 * tabs saving different fields of one entry both keep theirs, each save
 * sending only the fields it changed (spec D21 Q21); a connected tracker's
 * type offers its own columns, and a Jira tracker says Status for State (its
 * status is its board column, D21 Q23) and shows neither Initial board column
 * nor Branch name template; and at a phone's width the card and each of its
 * fields are the screen's whole width, nothing wider than it.
 *
 * The Description templates card (ticket 17): a level's template saved is
 * there after a reload, an edit not saved is kept while another level shows,
 * and Reset to the shipped one asks first, then puts the shipped one back; at
 * a phone's width its text box is the card's whole width.
 *
 * The Contacts and assignees card (ticket 18), on the seed's first customer
 * linked to a tracker (Demo Helpdesk, by name: every customer's sort order is
 * the same), one of the Demo tracker's: a contact and an
 * assignee added (by Add and by Enter), the assignee made the default
 * assignee, both kept after a reload, then removed, which clears the default;
 * Fetch members listing the Demo's three people, the assignee already there
 * ticked and locked, and Import selected adding the ticked ones, which
 * NiceGUI's Settings shows too; and at a phone's width the card and the
 * dialog inside the screen.
 *
 * The specs share one database and one settings folder: the form-defaults
 * save is on the seed's Company DevOps, a tracker no customer uses, so no add
 * form reads its defaults; the template saved is Feature's, which no other
 * spec reads. The contacts are read by the add form and the update drawer
 * (board-add, board-update: the e2e user starts with none), so every tracker
 * customer's lists and default assignee are put back as they were. Each test
 * puts back what it changed afterwards, through the API.
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { discardRunningTimers, noUpdateBadge } from "./global-setup";

type Settings = components["schemas"]["FormDefaultsSettings"];
type Defaults = components["schemas"]["FormDefaults"];
type Templates = components["schemas"]["DescriptionTemplates"];
type ContactsSettings = components["schemas"]["ContactsSettings"];
type People = components["schemas"]["CustomerPeople"];

const PATH = "/api/settings/work-items/form-defaults";
const TEMPLATES = "/api/settings/work-items/templates";
const CONTACTS = "/api/settings/work-items/contacts";
const PEOPLE = `${CONTACTS}/people`;
const DEFAULT_ASSIGNEE = `${CONTACTS}/default-assignee`;

/** The Demo tracker's people (src/trackers/demo.py's PEOPLE), as Fetch members lists them. */
const DEMO_PEOPLE = ["Alex Demo", "Robin Demo", "Sam Demo"];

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

/** The Contacts and assignees card's customers (without customer_id), or one's lists. */
async function contacts(
  request: APIRequestContext,
  customerId?: number,
): Promise<ContactsSettings> {
  const response = await request.get(CONTACTS, {
    params: customerId === undefined ? {} : { customer_id: customerId },
  });
  if (!response.ok()) throw new Error(`${CONTACTS} answered ${response.status()}`);
  return (await response.json()) as ContactsSettings;
}

/** One customer's lists and default assignee as the API answers them now. */
async function people(request: APIRequestContext, customerId: number): Promise<People> {
  return (await contacts(request, customerId)).people!;
}

function ok(response: { ok(): boolean; status(): number }, path: string): void {
  if (!response.ok()) throw new Error(`${path} answered ${response.status()}`);
}

/** Puts a customer's lists and default assignee back as `before` had them. */
async function putPeopleBack(request: APIRequestContext, before: People): Promise<void> {
  const id = before.customer_id;
  const now = await people(request, id);
  for (const field of ["contacts", "assignees"] as const) {
    if (JSON.stringify(now[field]) === JSON.stringify(before[field])) continue;
    for (const name of now[field]) {
      ok(await request.delete(PEOPLE, { params: { customer_id: id, field, name } }), PEOPLE);
    }
    if (before[field].length > 0) {
      ok(
        await request.post(PEOPLE, { data: { customer_id: id, field, names: before[field] } }),
        PEOPLE,
      );
    }
  }
  if ((await people(request, id)).default_assignee !== before.default_assignee) {
    ok(
      await request.put(DEFAULT_ASSIGNEE, {
        data: { customer_id: id, name: before.default_assignee },
      }),
      DEFAULT_ASSIGNEE,
    );
  }
}

/** Company DevOps's All types defaults as they were before the test. */
let original: Defaults;
/** The description templates as they were before the test. */
let originalTemplates: Templates;
/** Each tracker customer's lists and default assignee as they were before the test. */
let originalPeople: People[];

test.beforeEach(async ({ page, request }) => {
  await noUpdateBadge(page);
  await discardRunningTimers(request);
  const settings = await formDefaults(request);
  original = settings.trackers.find((t) => t.tracker === DEVOPS)!.types[0].defaults;
  originalTemplates = await templates(request);
  originalPeople = [];
  for (const customer of (await contacts(request)).customers) {
    originalPeople.push(await people(request, customer.customer_id));
  }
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
  for (const before of originalPeople) await putPeopleBack(request, before);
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

function contactsCard(page: Page) {
  return section(page).getByRole("region", { name: "Contacts and assignees", exact: true });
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

test("two tabs saving different fields of one entry both keep theirs", async ({
  page,
  context,
  request,
}) => {
  // Connected: neither card asks again by itself (it does every 2 s while the trackers connect),
  // so the second tab still shows the entry from before the first tab's save.
  await expect.poll(async () => (await formDefaults(request)).state).not.toBe("connecting");
  const first = await openWorkItems(page);
  const otherPage = await context.newPage();
  await noUpdateBadge(otherPage);
  const other = await openWorkItems(otherPage);
  for (const defaults of [first, other]) {
    await expect(combobox(defaults, "Tracker")).toHaveValue(DEVOPS);
    await expect(combobox(defaults, "State")).toHaveValue(original.state ?? "");
    await expect(combobox(defaults, "Priority")).toHaveValue(String(original.priority ?? ""));
  }
  const saved = `Defaults saved for ${DEVOPS} (All types)`;

  // The first tab saves a State.
  await combobox(first, "State").fill(SAVED.state);
  await page.keyboard.press("Escape");
  await first.getByRole("button", { name: "Save defaults" }).click();
  await expect(notification(page, saved)).toBeVisible();

  // The other, still showing the State from before, saves a Priority alone.
  await expect(combobox(other, "State")).toHaveValue(original.state ?? "");
  await combobox(other, "Priority").selectOption(SAVED.priority);
  await other.getByRole("button", { name: "Save defaults" }).click();
  await expect(notification(otherPage, saved)).toBeVisible();
  // It shows the entry as saved: the first tab's State kept, with its Priority.
  await expect(combobox(other, "State")).toHaveValue(SAVED.state);
  await expect(combobox(other, "Priority")).toHaveValue(SAVED.priority);
  expect(
    (await formDefaults(request)).trackers.find((t) => t.tracker === DEVOPS)!.types[0].defaults,
  ).toEqual({ ...original, state: SAVED.state, priority: Number(SAVED.priority) });
  await otherPage.close();

  await page.reload();
  const reloaded = card(page);
  await expect(combobox(reloaded, "State")).toHaveValue(SAVED.state);
  await expect(combobox(reloaded, "Priority")).toHaveValue(SAVED.priority);
});

test("a type offers its own columns; a Jira tracker says Status, with no column nor branch template", async ({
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
  // Not every one of its customers' status is its column (the Webshop has its own): State.
  await expect(combobox(defaults, "State")).toBeVisible();

  // Jira, no customer connected: its status is its board column, so "Status", as the add form.
  await combobox(defaults, "Tracker").selectOption(JIRA);
  await expect(combobox(defaults, "Work item type")).toHaveValue("*");
  await expect(combobox(defaults, "Status")).toBeVisible();
  await expect(combobox(defaults, "State")).toHaveCount(0);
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

/** The contacts card, the first customer's lists loaded. */
async function openContacts(page: Page): Promise<Locator> {
  await openWorkItems(page);
  const card = contactsCard(page);
  await expect(combobox(card, "Default assignee")).toBeVisible();
  return card;
}

/** One of the card's lists: the group its label names. */
function list(card: Locator, name: "Contacts" | "Assignees") {
  return card.getByRole("group", { name, exact: true });
}

/**
 * The names a list shows as chips, in order (each chip's ✕ is "Remove <name>"),
 * as a screen reader finds them: none while a dialog keeps the page aria-hidden.
 */
async function chips(group: Locator): Promise<string[]> {
  const labels = await group
    .getByRole("button", { name: /^Remove / })
    .evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label") ?? ""));
  return labels.map((label) => label.replace(/^Remove /, ""));
}

/** The seed's first customer linked to a tracker (both apps' cards open on it), with no people yet. */
async function firstCustomer(request: APIRequestContext) {
  const customer = (await contacts(request)).customers[0];
  expect(customer.tracker).toBe(DEMO);
  // The e2e user starts with no contacts (board-update.spec.ts counts on it).
  expect(await people(request, customer.customer_id)).toMatchObject({
    contacts: [],
    assignees: [],
    default_assignee: null,
  });
  return customer;
}

test("a contact and an assignee added, the default chosen, then removed, which clears it", async ({
  page,
  request,
}) => {
  const customer = await firstCustomer(request);
  const card = await openContacts(page);
  await expect(combobox(card, "Customer")).toHaveValue(String(customer.customer_id));
  const contactsList = list(card, "Contacts");
  const assignees = list(card, "Assignees");
  const defaultAssignee = combobox(card, "Default assignee");
  await expect(contactsList).toContainText("None added yet.");
  await expect(assignees).toContainText("None added yet.");
  await expect(textbox(assignees, "Add to Assignees")).toHaveAttribute(
    "placeholder",
    `Name or e-mail, as ${DEMO} knows them`,
  );
  // No Add customer, Delete customer or Reset contacts (decision 57's Q2, Q3).
  await expect(card.getByRole("button", { name: /customer|reset/i })).toHaveCount(0);

  await textbox(contactsList, "Add to Contacts").fill("Kim Contact");
  await contactsList.getByRole("button", { name: "Add", exact: true }).click();
  await expect(contactsList.getByRole("button", { name: "Remove Kim Contact" })).toBeVisible();
  await expect(textbox(contactsList, "Add to Contacts")).toHaveValue("");
  await textbox(assignees, "Add to Assignees").fill("Alex Demo");
  await page.keyboard.press("Enter");
  await expect(assignees.getByRole("button", { name: "Remove Alex Demo" })).toBeVisible();

  expect(await optionTexts(defaultAssignee)).toEqual(["None", "Alex Demo"]);
  await defaultAssignee.selectOption("Alex Demo");
  await expect(
    notification(page, `Default assignee saved for ${customer.customer}.`),
  ).toBeVisible();
  expect(await people(request, customer.customer_id)).toMatchObject({
    contacts: ["Kim Contact"],
    assignees: ["Alex Demo"],
    default_assignee: "Alex Demo",
  });

  // A reload: all of it kept.
  await page.reload();
  const reloaded = contactsCard(page);
  await expect(combobox(reloaded, "Default assignee")).toHaveValue("Alex Demo");
  await expect.poll(() => chips(list(reloaded, "Contacts"))).toEqual(["Kim Contact"]);
  await expect.poll(() => chips(list(reloaded, "Assignees"))).toEqual(["Alex Demo"]);

  // The default assignee removed from the Assignees: no default.
  await list(reloaded, "Assignees").getByRole("button", { name: "Remove Alex Demo" }).click();
  await expect(notification(page, "Removed Alex Demo.")).toBeVisible();
  await expect(combobox(reloaded, "Default assignee")).toHaveValue("");
  expect(await optionTexts(combobox(reloaded, "Default assignee"))).toEqual(["None"]);
  await list(reloaded, "Contacts").getByRole("button", { name: "Remove Kim Contact" }).click();
  await expect(notification(page, "Removed Kim Contact.")).toBeVisible();
  await expect(list(reloaded, "Contacts")).toContainText("None added yet.");
  await expect(list(reloaded, "Assignees")).toContainText("None added yet.");
  expect(await people(request, customer.customer_id)).toMatchObject({
    contacts: [],
    assignees: [],
    default_assignee: null,
  });
});

test("Fetch members lists the Demo's people, the assignee already there locked, and imports the ticked", async ({
  page,
  request,
}) => {
  const customer = await firstCustomer(request);
  ok(
    await request.post(PEOPLE, {
      data: { customer_id: customer.customer_id, field: "assignees", names: ["Robin Demo"] },
    }),
    PEOPLE,
  );
  const card = await openContacts(page);
  const assignees = list(card, "Assignees");
  await expect.poll(() => chips(assignees)).toEqual(["Robin Demo"]);

  await assignees.getByRole("button", { name: "Fetch members" }).click();
  const dialog = page.getByRole("dialog", { name: `Members of ${DEMO}` });
  await expect(dialog).toContainText(`Tick the ones to add as assignees for ${customer.customer}.`);
  const boxes = dialog.getByRole("checkbox");
  await expect(boxes).toHaveCount(DEMO_PEOPLE.length);
  for (const name of DEMO_PEOPLE) {
    await expect(dialog.getByRole("checkbox", { name })).toBeVisible();
  }
  const robin = dialog.getByRole("checkbox", { name: "Robin Demo" });
  await expect(robin).toBeChecked();
  await expect(robin).toBeDisabled();
  await expect(dialog).toContainText("Added already");
  const importSelected = dialog.getByRole("button", { name: "Import selected" });
  await expect(importSelected).toBeDisabled();

  await dialog.getByRole("checkbox", { name: "Alex Demo" }).check();
  await dialog.getByRole("checkbox", { name: "Sam Demo" }).check();
  await importSelected.click();

  await expect(notification(page, "Imported 2 member(s)")).toBeVisible();
  await expect(dialog).toHaveCount(0);
  // Polled: Fluent's focus manager gives the page back to a screen reader a moment after.
  await expect.poll(() => chips(assignees)).toEqual(["Robin Demo", "Alex Demo", "Sam Demo"]);
  expect((await people(request, customer.customer_id)).assignees).toEqual([
    "Robin Demo",
    "Alex Demo",
    "Sam Demo",
  ]);

  // Again: every one of them an assignee now, nothing to import.
  await assignees.getByRole("button", { name: "Fetch members" }).click();
  await expect(boxes).toHaveCount(DEMO_PEOPLE.length);
  for (const name of DEMO_PEOPLE) {
    await expect(dialog.getByRole("checkbox", { name })).toBeDisabled();
  }
  await expect(importSelected).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);

  // NiceGUI's Settings, on its Trackers tab: its contacts card opens on the same customer.
  await page.goto("/settings");
  const old = page.locator(".q-card").filter({ hasText: "Assignees (email)" });
  for (const name of DEMO_PEOPLE) await expect(old).toContainText(name);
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

  test("the contacts card and its Fetch members dialog are inside the screen", async ({ page }) => {
    const card = await openContacts(page);

    const box = (await card.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    // Each field and input inside the card, less its padding (18 px) and border (1 px).
    for (const field of await card.locator(".fui-Field, .fui-Input").all()) {
      const one = (await field.boundingBox())!;
      expect(one.x).toBeGreaterThanOrEqual(box.x + 19 - 1);
      expect(one.x + one.width).toBeLessThanOrEqual(box.x + box.width - 19 + 1);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );

    await list(card, "Assignees").getByRole("button", { name: "Fetch members" }).click();
    const dialog = page.getByRole("dialog", { name: `Members of ${DEMO}` });
    await expect(dialog.getByRole("checkbox")).toHaveCount(DEMO_PEOPLE.length);
    // The screen's width less 12 px each side.
    const surface = (await dialog.boundingBox())!;
    expect(surface.x).toBeGreaterThanOrEqual(12 - 1);
    expect(surface.x + surface.width).toBeLessThanOrEqual(390 - 12 + 1);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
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
