/**
 * Settings › Help at /next/settings/help (spec next-ui-build-5). A
 * placeholder until ticket 09, which replaces it with the section's own
 * tests: for now the section opens, under its title and description.
 */
import { expect, test } from "@playwright/test";
import { noUpdateBadge } from "./global-setup";

test.beforeEach(async ({ page }) => {
  await noUpdateBadge(page);
});

test("Help opens at its address", async ({ page }) => {
  await page.goto("/next/settings/help");

  const section = page.getByRole("region", { name: "Help", exact: true });
  await expect(section.getByRole("heading", { level: 2 })).toHaveText("Help");
  await expect(section).toContainText("Guides, shortcuts, changelog and version");
});
