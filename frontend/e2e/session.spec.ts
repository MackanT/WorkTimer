/**
 * An expired sign-in (spec next-ui-build-1, decision 15): once Cloudflare
 * Access's session ends, an API call is answered by Access, with a redirect to
 * its login page on another origin, instead of by WorkTimer. The tab then
 * shows one "Signed out — reload" banner and sends no more requests, and
 * Reload brings the page back. Here the redirect replaces the app's answers
 * through route interception.
 */
import { expect, test, type Page } from "@playwright/test";
import { noUpdateBadge } from "./global-setup";

/** Like the URL an expired Access session redirects an API call to. */
const ACCESS_LOGIN =
  "https://worktimer-demo.cloudflareaccess.com/cdn-cgi/access/login/worktimer.example.invalid" +
  "?kid=made-up&redirect_url=%2Fapi%2Ftime";

const SIGNED_OUT = "Signed out — reload";

test.beforeEach(async ({ page }) => {
  await noUpdateBadge(page);
});

async function openTimeTracker(page: Page) {
  await page.goto("/next/time");
  await expect(page.getByRole("heading", { name: "Time Tracker" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Granvik Logistik" })).toBeVisible();
}

test("an API call redirected to the Access login signs the tab out until it reloads", async ({
  page,
}) => {
  await openTimeTracker(page);
  await expect(page.getByText(SIGNED_OUT)).toHaveCount(0);

  let answered = 0;
  await page.route("**/api/**", async (route) => {
    answered += 1;
    await route.fulfill({ status: 302, headers: { location: ACCESS_LOGIN } });
  });
  await page.getByRole("tab", { name: "Week" }).click();

  const banner = page.getByText(SIGNED_OUT);
  await expect(banner).toBeVisible();
  await expect(banner).toHaveCount(1);
  // No request leaves the tab any more: not another span's, not a poll's.
  const before = answered;
  await page.getByRole("tab", { name: "Month" }).click();
  await page.waitForTimeout(1_500);
  expect(answered).toBe(before);
  await expect(banner).toHaveCount(1);

  // Signed in again (Access would have sent the browser through its login).
  await page.unroute("**/api/**");
  await page.getByRole("button", { name: "Reload" }).click();
  await expect(page.getByRole("region", { name: "Granvik Logistik" })).toBeVisible();
  await expect(page.getByText(SIGNED_OUT)).toHaveCount(0);
});

test("Access's login page answered in place of JSON signs the tab out too", async ({ page }) => {
  await openTimeTracker(page);

  await page.route("**/api/time**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><title>Sign in ・ Cloudflare Access</title>",
    }),
  );
  await page.getByRole("tab", { name: "Week" }).click();

  await expect(page.getByText(SIGNED_OUT)).toBeVisible();
});
