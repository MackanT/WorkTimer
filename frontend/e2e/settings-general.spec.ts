/**
 * Settings › General at /next/settings/general (spec next-ui-build-5). A
 * placeholder until ticket 06, which replaces it with the section's own
 * tests: for now the section opens, under its title and description.
 */
import { expect, test } from "@playwright/test";
import { noUpdateBadge } from "./global-setup";

test.beforeEach(async ({ page }) => {
  await noUpdateBadge(page);
});

test("General opens at its address", async ({ page }) => {
  await page.goto("/next/settings/general");

  const section = page.getByRole("region", { name: "General", exact: true });
  await expect(section.getByRole("heading", { level: 2 })).toHaveText("General");
  await expect(section).toContainText("Time zone, targets and the accent colour");
});
