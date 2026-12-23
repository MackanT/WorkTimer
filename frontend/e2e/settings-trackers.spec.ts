/**
 * Settings › Trackers at /next/settings/trackers (spec next-ui-build-5). A
 * placeholder until ticket 07, which replaces it with the section's own
 * tests: for now the section opens, under its title and description.
 */
import { expect, test } from "@playwright/test";
import { noUpdateBadge } from "./global-setup";

test.beforeEach(async ({ page }) => {
  await noUpdateBadge(page);
});

test("Trackers opens at its address", async ({ page }) => {
  await page.goto("/next/settings/trackers");

  const section = page.getByRole("region", { name: "Trackers", exact: true });
  await expect(section.getByRole("heading", { level: 2 })).toHaveText("Trackers");
  await expect(section).toContainText("Tracker connections and sync");
});
