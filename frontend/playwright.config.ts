import { defineConfig, devices } from "@playwright/test";
import { STATE_VARIABLE, URL_VARIABLE } from "./e2e/global-setup";

/**
 * Playwright (spec next-ui-build-1 B12): `npm run e2e` builds the front end
 * and proves, in Chromium, what /next/time and its shell do, against the app
 * on a fresh database of made-up data (e2e/global-setup.ts seeds it and starts
 * the app, under the Postgres tests' lock).
 *
 * One app on one database, whose running timers the specs start and stop: the
 * tests run one at a time.
 */
export default defineConfig({
  testDir: "./e2e",
  globalSetup: "./e2e/global-setup.ts",
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  // The HTML report (playwright-report/) is what CI keeps of a failed run.
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    // Set by the global setup, before the workers load this file again.
    baseURL: process.env[URL_VARIABLE],
    storageState: process.env[STATE_VARIABLE],
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
