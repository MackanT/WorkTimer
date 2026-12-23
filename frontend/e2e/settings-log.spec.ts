/**
 * Settings › Log at /next/settings/log (spec next-ui-build-5). A
 * placeholder until ticket 08, which replaces it with the section's own
 * tests: for now the section opens, under its title and description.
 */
import { expect, test } from "@playwright/test";
import { noUpdateBadge } from "./global-setup";

test.beforeEach(async ({ page }) => {
  await noUpdateBadge(page);
});

test("Log opens at its address", async ({ page }) => {
  await page.goto("/next/settings/log");

  const section = page.getByRole("region", { name: "Log", exact: true });
  await expect(section.getByRole("heading", { level: 2 })).toHaveText("Log");
  await expect(section).toContainText("What WorkTimer did for you, live");
});
