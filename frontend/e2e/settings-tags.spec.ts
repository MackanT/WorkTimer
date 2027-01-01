/**
 * Settings › Tags at /next/settings/tags (spec next-ui-build-8 D16, D2, D10;
 * ticket 19): the user's tags by name; Add tag (a name another tag has, case
 * aside, refused before it is sent), an edit with a rename, a delete and the
 * reset to the shipped tags, each asked first where it drops something; and
 * NiceGUI's Settings, on its Tags tab, shows each change, both apps reading
 * and writing the one devops_tags.yml through src/work_item_settings.py. At
 * a phone's width the tags are a list and the drawer the whole screen,
 * nothing wider than it.
 *
 * The specs share one database and one settings folder, and the add form's
 * (board-add.spec.ts) read the user's tags: each test puts them back as they
 * were before it (the seed's: the shipped five), through the API.
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import type { components } from "../src/api/schema";
import { discardRunningTimers, noUpdateBadge } from "./global-setup";

type Tag = components["schemas"]["Tag"];

const PATH = "/api/settings/tags";

/** config/devops_tags.yml.template's tags, by name: what the table shows after a reset. */
const SHIPPED_BY_NAME = ["Bug", "Change Request", "Estimate", "Feature", "New"];

async function answered<T>(response: Awaited<ReturnType<APIRequestContext["get"]>>): Promise<T> {
  if (!response.ok()) {
    throw new Error(`${response.url()} answered ${response.status()}: ${await response.text()}`);
  }
  return (await response.json()) as T;
}

async function tags(request: APIRequestContext): Promise<Tag[]> {
  return answered<Tag[]>(await request.get(PATH));
}

/** Puts the tags back as `wanted` has them: the shipped ones, else each added again in turn. */
async function restore(request: APIRequestContext, wanted: Tag[]): Promise<void> {
  let now = await answered<Tag[]>(await request.post(`${PATH}/reset`));
  if (JSON.stringify(now) === JSON.stringify(wanted)) return;
  for (const tag of now) await answered(await request.delete(PATH, { params: { name: tag.name } }));
  for (const tag of wanted) now = await answered<Tag[]>(await request.post(PATH, { data: tag }));
  expect(now).toEqual(wanted);
}

/** The tags as they were before the test. */
let original: Tag[];

test.beforeEach(async ({ page, request }) => {
  await noUpdateBadge(page);
  await discardRunningTimers(request);
  original = await tags(request);
});

test.afterEach(async ({ request }) => {
  await restore(request, original);
});

function section(page: Page) {
  return page.getByRole("region", { name: "Tags", exact: true });
}

function card(page: Page) {
  return section(page).getByRole("region", { name: "Your tags", exact: true });
}

/** A notification (the shell's toasts are list items named by their text). */
function notification(page: Page, text: string) {
  return page.getByRole("listitem", { name: text });
}

async function openTags(page: Page): Promise<Locator> {
  await page.goto("/next/settings/tags");
  await expect(section(page).getByRole("heading", { level: 2 })).toHaveText("Tags");
  await expect(section(page)).toContainText("Tags offered on a new work item");
  const tagsCard = card(page);
  await expect(tagsCard.getByRole("button", { name: "Add tag" })).toBeEnabled();
  return tagsCard;
}

/** A desktop's table, by name. */
function table(where: Locator) {
  return where.getByRole("table", { name: "Your tags, by name" });
}

/** The table's rows below its header: each its name, icon's name and colour's name. */
async function rows(where: Locator): Promise<string[][]> {
  const shown: string[][] = [];
  for (const row of await table(where).locator("tbody tr").all()) {
    shown.push((await row.locator("td").allInnerTexts()).slice(0, 3).map((text) => text.trim()));
  }
  return shown;
}

/** The names the table lists, in order. */
async function names(where: Locator): Promise<string[]> {
  return table(where).locator("tbody tr td:first-child").allInnerTexts();
}

function drawer(page: Page, title: string) {
  return page.getByRole("dialog", { name: title });
}

function nameField(where: Locator) {
  return where.getByRole("textbox", { name: /^Name/ });
}

/**
 * NiceGUI's Settings, on its Tags tab: the tab's panel, its table of the tags
 * loaded (the table sits above the "Work-item tags" card, not in it).
 */
async function niceGuiTags(page: Page): Promise<Locator> {
  await page.goto("/settings?tab=tags");
  const old = page.locator(".q-tab-panel").filter({ hasText: "Work-item tags" });
  await expect(old.locator("table.q-table")).toBeVisible();
  return old;
}

test("a tag added, renamed and deleted, NiceGUI's Tags tab showing each change", async ({
  page,
  request,
}) => {
  const tagsCard = await openTags(page);
  await expect.poll(() => names(tagsCard)).toEqual(SHIPPED_BY_NAME);
  expect((await rows(tagsCard))[0]).toEqual(["Bug", "Bug", "#b71c1c"]);

  // Add tag: another tag's name, case aside, is refused before it is sent.
  await tagsCard.getByRole("button", { name: "Add tag" }).click();
  const add = drawer(page, "Add a tag");
  await nameField(add).fill("bug");
  await expect(add.getByRole("alert")).toHaveText("A tag named 'bug' already exists.");
  await expect(add.getByRole("button", { name: "Save" })).toBeDisabled();
  await nameField(add).fill("Customer request");
  await add.getByRole("group", { name: "Icon" }).getByRole("button", { name: "Person" }).click();
  await add.getByRole("group", { name: "Colour" }).getByRole("button", { name: "Rose" }).click();
  const preview = add.getByRole("group", { name: "On a work item" });
  await expect(preview).toContainText("Customer request");
  await expect(preview.locator("svg")).toHaveAttribute("data-icon", "person");
  await add.getByRole("button", { name: "Save" }).click();

  await expect(notification(page, "Tag Customer request saved")).toBeVisible();
  await expect(add).toHaveCount(0);
  await expect
    .poll(() => names(tagsCard))
    .toEqual(["Bug", "Change Request", "Customer request", "Estimate", "Feature", "New"]);
  expect((await rows(tagsCard))[2]).toEqual(["Customer request", "Person", "Rose"]);
  // Saved after the others, as NiceGUI's Add tag saves one.
  expect((await tags(request)).at(-1)).toEqual({
    name: "Customer request",
    icon: "person",
    color: "#fb7185",
  });
  let old = await niceGuiTags(page);
  await expect(old).toContainText("Customer request");
  await expect(old).toContainText("#fb7185");

  // An edit with a rename: in its place, its icon and colour kept.
  const renamed = await openTags(page);
  await renamed.getByRole("button", { name: "Edit Customer request" }).click();
  const edit = drawer(page, "Edit Customer request");
  await expect(nameField(edit)).toHaveValue("Customer request");
  await expect(edit.getByRole("button", { name: "Save" })).toBeDisabled();
  await nameField(edit).fill("Client request");
  await edit.getByRole("button", { name: "Save" }).click();

  await expect(notification(page, "Renamed Customer request to Client request")).toBeVisible();
  await expect
    .poll(() => names(renamed))
    .toEqual(["Bug", "Change Request", "Client request", "Estimate", "Feature", "New"]);
  expect((await tags(request)).at(-1)).toEqual({
    name: "Client request",
    icon: "person",
    color: "#fb7185",
  });
  old = await niceGuiTags(page);
  await expect(old).toContainText("Client request");
  await expect(old).not.toContainText("Customer request");

  // Delete asks first.
  const deleting = await openTags(page);
  await deleting.getByRole("button", { name: "Delete Client request" }).click();
  const question = page.getByRole("alertdialog", { name: "Delete Client request?" });
  await expect(question).toContainText(
    "Work items that have it keep it in their tracker. New work items no longer offer it.",
  );
  await question.getByRole("button", { name: "Delete" }).click();

  await expect(notification(page, "Deleted Client request")).toBeVisible();
  await expect(question).toHaveCount(0);
  await expect.poll(() => names(deleting)).toEqual(SHIPPED_BY_NAME);
  old = await niceGuiTags(page);
  await expect(old).toContainText("Bug");
  await expect(old).not.toContainText("Client request");
});

test("Reset to the shipped tags asks, naming the five, then puts them back", async ({
  page,
  request,
}) => {
  // The user's own: Bug gone, a Spike of their own.
  await answered(await request.delete(PATH, { params: { name: "Bug" } }));
  await answered(await request.post(PATH, { data: { name: "Spike", icon: "code" } }));
  const tagsCard = await openTags(page);
  await expect
    .poll(() => names(tagsCard))
    .toEqual(["Change Request", "Estimate", "Feature", "New", "Spike"]);
  let old = await niceGuiTags(page);
  await expect(old).toContainText("Spike");

  const reset = await openTags(page);
  await reset.getByRole("button", { name: "Reset to the shipped tags" }).click();
  const question = page.getByRole("alertdialog", { name: "Reset to the shipped tags?" });
  await expect(question).toContainText(
    "Your tags are replaced by the five WorkTimer ships with: Bug, Feature, Estimate, " +
      "Change Request and New.",
  );
  await question.getByRole("button", { name: "Reset tags" }).click();

  await expect(notification(page, "Tags reset")).toBeVisible();
  await expect.poll(() => names(reset)).toEqual(SHIPPED_BY_NAME);
  expect((await tags(request)).map((tag) => tag.name)).toEqual([
    "Bug",
    "Feature",
    "Estimate",
    "Change Request",
    "New",
  ]);
  old = await niceGuiTags(page);
  await expect(old).toContainText("Bug");
  await expect(old).not.toContainText("Spike");
});

test.describe("at a phone's width", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the tags are a list, and the drawer is the whole screen", async ({ page }) => {
    const tagsCard = await openTags(page);

    await expect(table(tagsCard)).toHaveCount(0);
    const list = tagsCard.getByRole("list", { name: "Your tags, by name" });
    await expect(list.getByRole("listitem")).toHaveCount(SHIPPED_BY_NAME.length);
    await expect(list.getByRole("listitem").first()).toContainText("Bug");
    const box = (await tagsCard.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    for (const item of await list.getByRole("listitem").all()) {
      const one = (await item.boundingBox())!;
      expect(one.x + one.width).toBeLessThanOrEqual(box.x + box.width);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );

    await list.getByRole("button", { name: "Edit Bug" }).click();
    const edit = drawer(page, "Edit Bug");
    await expect(nameField(edit)).toHaveValue("Bug");
    await expect.poll(async () => await edit.boundingBox()).toMatchObject({ x: 0, width: 390 });
    await edit.getByRole("button", { name: "Close" }).click();
    await expect(edit).toHaveCount(0);
  });
});
