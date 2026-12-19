# WorkTimer's new front end

React 19, TypeScript, Vite, Fluent UI v9, TanStack Query and react-router, over the typed API at
`/api` in the same FastAPI app. The pages move here one at a time and are tried at `/next/...`
while NiceGUI keeps serving the rest. The app serves `/api` and `/next` only with the switch on,
`WORKTIMER_NEXT_UI=1`; without it neither exists. The owner's specs (`new-frontend/decisions.md`,
`next-ui-build-1/spec.md`) hold the decisions.

Node 22 (`.nvmrc`) and npm, with the committed `package-lock.json`.

## Run it locally

1. The app, from source, with the switch on: uncomment `# WORKTIMER_NEXT_UI=1` in your `.env`
   (copied from `.env.template`, which ships it commented out). From the repo root, as in
   CLAUDE.md's "Running locally":

   ```sh
   docker compose up -d postgres
   docker compose stop worktimer-pg   # if the whole stack runs: it holds port 8080
   uv run -m main                     # http://localhost:8080, with .env's DATABASE_URL
   ```

2. The front end on Vite's dev server, which reloads as you edit and passes `/api` on to the app
   on port 8080:

   ```sh
   cd frontend
   npm ci
   npm run dev                        # http://localhost:5173/next/
   ```

Locally the app is single-user, so every request is user 1, the owner. `npm run build` writes
`dist/`, which the app itself serves at http://localhost:8080/next/ (without a build, `/next`
answers 503 with how to make one). The Docker image builds its own.

## The API's types

`src/api/schema.d.ts` is generated: never edit it. When the API changes, regenerate both files
and commit them with the change (a pytest test fails when `openapi.json` is out of date):

```sh
uv run -m src.api.openapi          # from the repo root: writes frontend/openapi.json
cd frontend && npm run gen:api     # openapi.json → src/api/schema.d.ts
```

`src/api/client.ts` is typed by it: `api.get("/api/me")` answers a `Me`, and a path, parameter or
body the API doesn't have is a type error. An error answer becomes an `ApiError` whose message is
fit for a notification.

## Signed out

On the server Cloudflare Access signs people in. When its session expires, an API call gets a
redirect to Access's login page, or the page itself, instead of an answer; the app answers 401
without a sign-in. `src/api/session.ts` takes any of these as the tab signed out: one "Signed out
— reload" banner with a Reload button, and no more requests. A query that polls uses
`refetchInterval: pollWhileSignedIn(ms)`, so it stops too.

## End-to-end tests

Playwright drives the built front end in Chromium against the real app, on made-up data
(`e2e/`). It needs the dev Postgres and, once per machine, Playwright's Chromium:

```sh
docker compose up -d postgres      # from the repo root
cd frontend
npx playwright install chromium    # once; on a bare Linux, --with-deps
npm run e2e                        # builds dist/, then runs every spec
```

Each run starts afresh (`e2e/global-setup.ts`): under the lock pytest's Postgres sessions take,
`flock /tmp/worktimer-pg.lock` (CLAUDE.md, Checks), it drops and seeds the database `wt_e2e`
with `scripts/seed_demo.py --fresh`, then starts the app from source on it, with
`WORKTIMER_NEXT_UI=1` and the Demo tracker (`WORKTIMER_DEMO=1`), on a free port, serving
`dist/`. The lock is held until the run ends, so a run and a pytest session wait for each other.
The server is pytest's, `WORKTIMER_TEST_PG_URL` (its admin role), else the dev Postgres. The
app's data folder, settings and NiceGUI storage live in a temporary folder that goes with the
run; a failed test leaves its trace in `test-results/` and the report in `playwright-report/`
(`npx playwright show-report`).

| Spec | What it covers |
|---|---|
| `shell.spec.ts` | The rail's collapse remembered, where each entry leads, Data Input's links, a 390 px phone: top bar, drawer, one column |
| `time.spec.ts` | Each span's totals equal the API's, a custom range, Bonus per currency |
| `timers.spec.ts` | Starting by ticking, ticking in the row and the rail, the stop dialog (move, own stop time, comment, Store to tracker on the Demo tracker, Delete, Cancel), a long timer: red and one warning |
| `session.spec.ts` | An API call answered by Cloudflare Access's login page: the "Signed out — reload" banner |

The same made-up data, for trying the app by hand on a database of its own (refused when the
database has time entries, users who signed in or customers; it is created and migrated when
missing):

```sh
uv run scripts/seed_demo.py --database-url postgresql://postgres:worktimer-dev@127.0.0.1:5432/wt_demo
```

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` | Vite's dev server on http://localhost:5173/next/ |
| `npm run build` | The production build in `dist/` (base `/next/`) |
| `npm run lint` | ESLint |
| `npm run typecheck` | TypeScript, strict |
| `npm test` | Vitest, once |
| `npm run e2e` | The build, then Playwright's end-to-end tests (above) |
| `npm run gen:api` | `openapi.json` → `src/api/schema.d.ts` |

The front end's check, run before a commit:

```sh
cd frontend && npm ci && npm run lint && npm run typecheck && npm test && npm run build
```
