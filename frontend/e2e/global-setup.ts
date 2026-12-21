/**
 * Playwright's global setup (spec next-ui-build-1 B12): a fresh database of
 * made-up data and the app on it, for every run.
 *
 * Everything happens under the lock every Postgres test session takes,
 * `flock /tmp/worktimer-pg.lock` as pytest's runs (CLAUDE.md, Checks), held
 * until the run ends: scripts/seed_demo.py --fresh drops and seeds `wt_e2e`,
 * then the app starts on it from source (`uv run -m main`) with the new front
 * end and the Demo tracker (WORKTIMER_NEXT_UI=1, WORKTIMER_DEMO=1), on a free
 * port, serving frontend/dist (`npm run e2e` builds it first). A test session
 * holding the lock makes this wait; one asking for it waits for this run.
 *
 * The database is the one pytest's server holds (WORKTIMER_TEST_PG_URL, a
 * postgresql:// URL of its admin role; else the dev Postgres). The app logs in
 * as that role and acts as the app's own, worktimer_app (libpq's `options=-c
 * role=...`): row-level security applies as on a server, and no role's
 * password changes. Its data folder (the token key the seed encrypted the
 * Demo tracker's placeholder with), user 1's settings and NiceGUI's storage are
 * in a temporary folder, removed afterwards with the app's log, app.log.
 *
 * The tests reach the app at `baseURL` (playwright.config.ts), from
 * WORKTIMER_E2E_URL, which this sets. Their browser starts from the state in
 * WORKTIMER_E2E_STATE (playwright.config.ts's `storageState`), a file this
 * writes in the temporary folder: the token warning (spec next-ui-build-3,
 * ticket 07) marked as shown today, so the seed's trackers, whose tokens
 * expire soon (C12), cover nothing in the other specs; the warning's own tests
 * start without it (trackers.spec.ts). The mark is the user's date when the
 * run starts: a run that goes past their midnight shows the warning again.
 * The end of this file holds what the specs share: the API calls that set a
 * test's timers up.
 */
import type { APIRequestContext, Page } from "@playwright/test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { components } from "../src/api/schema";

/** The lock pytest's sessions and this run share (CLAUDE.md, Checks). */
export const PG_LOCK = "/tmp/worktimer-pg.lock";

/** The database the run seeds anew (scripts/seed_demo.py's --fresh takes only this one). */
export const E2E_DATABASE = "wt_e2e";

/** Where the tests find the app: http://127.0.0.1:<port>. */
export const URL_VARIABLE = "WORKTIMER_E2E_URL";

/** The browser state the tests start from: a Playwright storage state file. */
export const STATE_VARIABLE = "WORKTIMER_E2E_STATE";

/**
 * The token warning's key, `<this>.<user_key>`, holding the user's date it was
 * hidden on (src/time/TokenWarning.tsx's TRACKERS_WARNED_KEY).
 */
const TRACKERS_WARNED_KEY = "worktimer.trackers.warned";

const REPO = fileURLToPath(new URL("../..", import.meta.url));

/** pytest's default (tests/conftest.py): the dev Postgres's admin. */
const ADMIN_URL =
  process.env.WORKTIMER_TEST_PG_URL ?? "postgresql://postgres:worktimer-dev@127.0.0.1:5432/postgres";

/** How long the app may take to answer, waiting for the lock included. */
const READY_TIMEOUT_MS = 15 * 60_000;
const STOP_TIMEOUT_MS = 15_000;

/** The run's database as the admin role; with `role`, acting as that role. */
function databaseUrl(role?: string): string {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${E2E_DATABASE}`;
  // %20, not "+": libpq decodes only percent escapes.
  url.search = role ? `?options=${encodeURIComponent(`-c role=${role}`)}` : "";
  return url.toString();
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** The app's settings: single-user and quiet, whatever a .env says (load_dotenv overrides nothing set). */
function appEnvironment(run: string, port: number): NodeJS.ProcessEnv {
  return {
    ...process.env,
    DATABASE_URL: databaseUrl("worktimer_app"),
    DATABASE_URL_READONLY: databaseUrl("worktimer_readonly"),
    HOST: "127.0.0.1",
    PORT: String(port),
    WORKTIMER_NEXT_UI: "1",
    WORKTIMER_DEMO: "1",
    WORKTIMER_AUTH: "",
    WORKTIMER_TEST_COPY: "",
    WORKTIMER_OWNER_EMAIL: "",
    HEALTHCHECK_APP_URL: "",
    DEBUG_MODE: "false",
    // An absolute DB_NAME names the data folder: its token key is the seed's.
    DB_NAME: join(run, "data", "worktimer.db"),
    WORKTIMER_SETTINGS_DIR: join(run, "settings"),
    NICEGUI_STORAGE_PATH: join(run, "nicegui"),
  };
}

/** Seed, then serve: one shell under the lock, so the lock is held as long as the app runs. */
const SEED_AND_SERVE =
  'uv run --frozen scripts/seed_demo.py --fresh --database-url "$1" --data-dir "$2"' +
  " && exec uv run --frozen -m main";

function lockIsTaken(): boolean {
  return spawnSync("flock", ["-n", PG_LOCK, "true"]).status === 1;
}

function exited(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once("exit", () => resolve());
  });
}

/** SIGTERM to the whole group (flock, the shell, uv, the app), SIGKILL if it lingers. */
async function stop(child: ChildProcess): Promise<void> {
  const group = -(child.pid ?? 0);
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(group, name);
    } catch {
      // gone already
    }
  };
  signal("SIGTERM");
  const timer = setTimeout(() => signal("SIGKILL"), STOP_TIMEOUT_MS);
  await exited(child);
  clearTimeout(timer);
}

function tail(log: string): string {
  try {
    return readFileSync(log, "utf8").split("\n").slice(-40).join("\n");
  } catch {
    return "(no log)";
  }
}

async function waitUntilReady(base: string, child: ChildProcess, log: string): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`The seed or the app stopped (exit ${child.exitCode}):\n${tail(log)}`);
    }
    try {
      const response = await fetch(`${base}/healthz`);
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`The app did not answer within ${READY_TIMEOUT_MS / 60_000} minutes:\n${tail(log)}`);
}

/**
 * Writes the browser state the tests start from to `path`: the token warning
 * hidden today for the user (/api/me: their key, and today in their zone).
 */
async function writeStartState(base: string, path: string): Promise<void> {
  const response = await fetch(`${base}/api/me`);
  if (!response.ok) throw new Error(`/api/me answered ${response.status}: ${await response.text()}`);
  const me = (await response.json()) as components["schemas"]["Me"];
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: me.timezone }).format(new Date());
  const state = {
    cookies: [],
    origins: [
      {
        origin: base,
        localStorage: [{ name: `${TRACKERS_WARNED_KEY}.${me.user_key}`, value: today }],
      },
    ],
  };
  writeFileSync(path, JSON.stringify(state, null, 2));
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  const run = mkdtempSync(join(tmpdir(), "worktimer-e2e-"));
  const log = join(run, "app.log");
  const state = join(run, "storage-state.json");
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;

  if (lockIsTaken()) console.log(`Waiting for ${PG_LOCK}: a Postgres test session holds it`);
  const output = openSync(log, "a");
  const child = spawn(
    "flock",
    [PG_LOCK, "sh", "-c", SEED_AND_SERVE, "seed-and-serve", databaseUrl(), join(run, "data")],
    {
      cwd: REPO,
      env: appEnvironment(run, port),
      detached: true, // its own process group, stopped as one
      stdio: ["ignore", output, output],
    },
  );
  closeSync(output);

  const teardown = async () => {
    await stop(child);
    rmSync(run, { recursive: true, force: true });
  };
  try {
    await waitUntilReady(base, child, log);
    const page = await fetch(`${base}/next/time`);
    if (!page.ok) throw new Error(`/next/time answered ${page.status}: ${await page.text()}`);
    await writeStartState(base, state);
  } catch (error) {
    await teardown();
    throw error;
  }
  process.env[URL_VARIABLE] = base;
  process.env[STATE_VARIABLE] = state;
  return teardown;
}

// ── For the specs ───────────────────────────────────────────────────────────

export type TimeView = components["schemas"]["TimeView"];
export type RunningTimer = components["schemas"]["RunningTimer"];

/** The owner's update badge asks GitHub through the app: a spec answers it "none" itself. */
export async function noUpdateBadge(page: Page): Promise<void> {
  await page.route("**/api/update", (route) => route.fulfill({ json: { available: false } }));
}

async function json<T>(response: Awaited<ReturnType<APIRequestContext["get"]>>): Promise<T> {
  if (!response.ok()) {
    throw new Error(`${response.url()} answered ${response.status()}: ${await response.text()}`);
  }
  return (await response.json()) as T;
}

/** GET /api/time for a span or a range, as the Time Tracker asks it. */
export async function timeView(
  request: APIRequestContext,
  params: { span: string } | { start: string; end: string },
): Promise<TimeView> {
  return json<TimeView>(await request.get("/api/time", { params }));
}

/** The id of one of the seeded projects (scripts/seed_demo.py). */
export async function projectId(
  request: APIRequestContext,
  customer: string,
  project: string,
): Promise<number> {
  const view = await timeView(request, { span: "Day" });
  const found = view.customers
    .find((c) => c.name === customer)
    ?.projects.find((p) => p.name === project);
  if (!found) throw new Error(`No project ${customer} / ${project} in the seeded data`);
  return found.id;
}

/** Start a project's timer through the API: now, or at `startedAt` (a device's time). */
export async function startTimer(
  request: APIRequestContext,
  project: number,
  startedAt?: Date,
): Promise<RunningTimer> {
  const data = { project_id: project, device_time: startedAt?.toISOString() ?? null };
  return json<RunningTimer>(await request.post("/api/timers/start", { data }));
}

/** The running timers (GET /api/timers). */
export async function runningTimers(request: APIRequestContext): Promise<RunningTimer[]> {
  return (await json<{ timers: RunningTimer[] }>(await request.get("/api/timers"))).timers;
}

/** Delete every running timer: a test that counts on none starts with this. */
export async function discardRunningTimers(request: APIRequestContext): Promise<void> {
  for (const timer of await runningTimers(request)) {
    await json(await request.post("/api/timers/discard", { data: { project_id: timer.project_id } }));
  }
}
