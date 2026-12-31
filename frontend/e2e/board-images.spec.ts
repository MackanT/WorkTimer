/**
 * The tracker's images in the update drawer at /next/board (spec
 * next-ui-build-8 D14; tickets 09 and 10), on the seed's Demo trackers:
 *
 * - the image the Demo's Webshop holds from the start (src/trackers/demo.py,
 *   SEEDED_IMAGE, a 64 × 40 PNG at a URL of Azure DevOps' shape under
 *   https://demo.invalid) shows in its feature's description Preview and in
 *   its one comment, drawn from the app's proxy (GET
 *   /api/work-item-images/attachment?url=, through the user's own Demo
 *   connection) and loaded, not broken;
 * - an image pasted into the Write box and one chosen through Insert image go
 *   to the Webshop at once, on the item (POST /api/work-item-images with its
 *   id, nothing staged), each into the text at the cursor as
 *   ![image](<the tracker's URL>), and both show in the Preview, loaded from
 *   the proxy.
 *
 * Feature #112 ("Search suggestions") holds the seeded image, and is opened
 * from the Hierarchy (a Feature has no card on the Board's working level).
 * Nothing here changes it: the images inserted are discarded, never saved (the
 * Demo keeps their uploads in memory, which nothing lists), and no other spec
 * reads its description or comments.
 */
import { expect, test, type Locator, type Page, type Response } from "@playwright/test";
import type { components } from "../src/api/schema";
import { noUpdateBadge } from "./global-setup";

type BoardTabs = components["schemas"]["BoardTabs"];
type WorkItemDetail = components["schemas"]["WorkItemDetail"];

const WEBSHOP = "Demo Webshop · Webshop";

/** How long the trackers may take to connect and finish a sync. */
const SYNC_TIMEOUT = 45_000;

/** The feature whose description and comment show the image (demo.py's SEEDED_IMAGE_ITEM). */
const FEATURE = { id: 112, title: "Search suggestions" };

/** The seeded image's URL in the text (demo.py's SEEDED_IMAGE_URL). */
const IMAGE_URL = "https://demo.invalid/_apis/wit/attachments/5eeded00-0000-4000-8000-000000000112";

/** Where the drawer draws it from: the app's proxy. */
const PROXIED = `/api/work-item-images/attachment?url=${encodeURIComponent(IMAGE_URL)}`;

/** The seeded PNG's size (demo.py's `_png(64, 40, …)`). */
const SIZE = { width: 64, height: 40 };

/** A made-up 24 × 16 PNG, sky blue, to paste and insert. */
const NEW_IMAGE = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABgAAAAQCAIAAACDRijCAAAAGklEQVR42mOw2PuDKohh1KBRg0YNGjWIMgQAQ1rjn7" +
    "ky93oAAAAASUVORK5CYII=",
  "base64",
);
const NEW_SIZE = { width: 24, height: 16 };

/** An upload's URL as the Demo's Webshop answers it: Azure DevOps' shape. */
const UPLOADED = /^https:\/\/demo\.invalid\/_apis\/wit\/attachments\/[0-9a-f-]{36}$/;

/** Where the drawer draws a tracker's image from: the app's proxy. */
function proxied(url: string): string {
  return `/api/work-item-images/attachment?url=${encodeURIComponent(url)}`;
}

test.beforeEach(async ({ page }) => {
  await noUpdateBadge(page);
});

/** Opens the feature's drawer from its row on Webshop's Hierarchy, loaded. */
async function openFeature(page: Page): Promise<Locator> {
  await page.goto("/next/board/hierarchy");
  await expect(page.getByRole("heading", { level: 1, name: "Board" })).toBeVisible();
  const tabs = page.getByRole("tablist", { name: "Board" });
  await expect(tabs).toBeVisible({ timeout: SYNC_TIMEOUT });
  const tab = tabs.getByRole("tab", { name: WEBSHOP, exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  const row = page
    .getByRole("region", { name: "Hierarchy", exact: true })
    .locator(`[data-item="${FEATURE.id}"]`);
  await row.getByRole("button", { name: FEATURE.title, exact: true }).click();
  const opened = page.getByRole("dialog", { name: FEATURE.title, exact: true });
  await expect(opened).toBeVisible();
  await expect(opened.getByRole("combobox", { name: "Priority" })).toBeEnabled();
  return opened;
}

/** The image drawn from the proxy and loaded: its own size, so not the broken-image box. */
async function expectLoaded(image: Locator, src = PROXIED, size = SIZE) {
  await expect(image).toBeVisible();
  await expect(image).toHaveAttribute("src", src);
  await expect
    .poll(() =>
      image.evaluate((element: HTMLImageElement) => ({
        complete: element.complete,
        width: element.naturalWidth,
        height: element.naturalHeight,
      })),
    )
    .toEqual({ complete: true, ...size });
}

function footer(opened: Locator) {
  return opened.locator(".fui-DrawerFooter");
}

/** An image upload's answer (POST /api/work-item-images). */
function isUpload(response: Response): boolean {
  const request = response.request();
  return request.method() === "POST" && new URL(request.url()).pathname === "/api/work-item-images";
}

/** The URL an upload answered, after checking it went on the feature at once. */
async function uploaded(response: Response, customer: number): Promise<string> {
  expect(response.status()).toBe(201);
  const query = Object.fromEntries(new URL(response.request().url()).searchParams);
  expect(query).toMatchObject({ customer_id: String(customer), item_id: String(FEATURE.id) });
  expect(query.stage).toBeUndefined();
  const { url } = (await response.json()) as { url: string };
  expect(url).toMatch(UPLOADED);
  return url;
}

test("the seeded image shows in the feature's Preview and in its comment", async ({ page }) => {
  // Every load of it, from the Preview's and the comment's image alike.
  const answers: { status: number; type: string | undefined }[] = [];
  page.on("response", (response) => {
    if (new URL(response.url()).pathname === "/api/work-item-images/attachment") {
      answers.push({ status: response.status(), type: response.headers()["content-type"] });
    }
  });

  const opened = await openFeature(page);

  // The text keeps the tracker's URL: Write shows it as written.
  const box = opened.getByRole("textbox", { name: "Description" });
  await expect.poll(() => box.inputValue()).toContain(`![image](${IMAGE_URL})`);

  // Preview: the image from the proxy, loaded.
  const description = opened.getByRole("tablist", { name: "Description" });
  await description.getByRole("tab", { name: "Preview" }).click();
  const preview = opened.locator("[data-preview]");
  await expect(preview).toContainText("The list as sketched:");
  await expectLoaded(preview.getByRole("img", { name: "image" }));

  // The comment: the same image, from the proxy, loaded.
  const comments = opened.getByRole("region", { name: "Comments", exact: true });
  const comment = comments.getByRole("listitem").filter({ hasText: "The sketch from the review:" });
  await expect(comment).toHaveCount(1);
  await comment.scrollIntoViewIfNeeded();
  await expectLoaded(comment.getByRole("img", { name: "image" }));

  // Each load answered the PNG itself.
  expect(answers.length).toBeGreaterThan(0);
  for (const answer of answers) expect(answer).toEqual({ status: 200, type: "image/png" });

  // Nothing changed: Cancel closes at once.
  await opened.getByRole("button", { name: "Cancel" }).click();
  await expect(opened).toHaveCount(0);
});

test("an image pasted and one inserted go on the item, and show in the Preview", async ({
  page,
  request,
}) => {
  const tabs = (await (await request.get("/api/board")).json()) as BoardTabs;
  const shop = tabs.tabs.find((tab) => tab.key === WEBSHOP)!.customer_id;
  const opened = await openFeature(page);
  const box = opened.getByRole("textbox", { name: "Description" });
  await expect.poll(() => box.inputValue()).toContain(`![image](${IMAGE_URL})`);
  const before = await box.inputValue();

  // Pasted at the end of the text, as a screenshot is: an image file and no text.
  await box.click();
  await box.press("Control+End");
  const pasting = page.waitForResponse(isUpload);
  await box.evaluate((element, base64) => {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "image.png", { type: "image/png" }));
    element.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
    );
  }, NEW_IMAGE.toString("base64"));
  const pasted = await uploaded(await pasting, shop);
  await expect.poll(() => box.inputValue()).toBe(`${before}\n![image](${pasted})`);
  await expect(footer(opened)).toContainText("Update sends only: Description.");

  // Chosen through Insert image: after the pasted one, where the cursor was left.
  const choosing = page.waitForEvent("filechooser");
  await opened.getByRole("button", { name: "Insert image" }).click();
  const inserting = page.waitForResponse(isUpload);
  await (await choosing).setFiles({ name: "sketch.png", mimeType: "image/png", buffer: NEW_IMAGE });
  const inserted = await uploaded(await inserting, shop);
  expect(inserted).not.toBe(pasted);
  await expect
    .poll(() => box.inputValue())
    .toBe(`${before}\n![image](${pasted})\n![image](${inserted})`);

  // Preview: both from the proxy and loaded, after the seeded one.
  const description = opened.getByRole("tablist", { name: "Description" });
  await description.getByRole("tab", { name: "Preview" }).click();
  const images = opened.locator("[data-preview]").getByRole("img", { name: "image" });
  await expect(images).toHaveCount(3);
  await expectLoaded(images.nth(0));
  await expectLoaded(images.nth(1), proxied(pasted), NEW_SIZE);
  await expectLoaded(images.nth(2), proxied(inserted), NEW_SIZE);

  // Discarded: the item's description is as it was.
  await opened.getByRole("button", { name: "Cancel" }).click();
  await opened
    .getByRole("alertdialog", { name: "Discard unsaved changes?" })
    .getByRole("button", { name: "Discard" })
    .click();
  await expect(opened).toHaveCount(0);
  const detail = (await (await request.get(`/api/work-items/${shop}/${FEATURE.id}`)).json()) as
    WorkItemDetail;
  expect(detail.description).toBe(before);
});
