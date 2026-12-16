# WorkTimer's new front end

React 19, TypeScript, Vite, Fluent UI v9, TanStack Query and react-router, over the typed API at
`/api` in the same FastAPI app. The pages move here one at a time and are tried at `/next/...`
while NiceGUI keeps serving the rest. The app serves `/api` and `/next` only with the switch on,
`WORKTIMER_NEXT_UI=1`; without it neither exists. The owner's specs (`new-frontend/decisions.md`,
`next-ui-build-1/spec.md`) hold the decisions.

Node 22 (`.nvmrc`) and npm, with the committed `package-lock.json`.

## Run it locally

1. The app, from source, with the switch on (`.env.template` sets `WORKTIMER_NEXT_UI=1`). From
   the repo root, as in CLAUDE.md's "Running locally":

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

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` | Vite's dev server on http://localhost:5173/next/ |
| `npm run build` | The production build in `dist/` (base `/next/`) |
| `npm run lint` | ESLint |
| `npm run typecheck` | TypeScript, strict |
| `npm test` | Vitest, once |
| `npm run gen:api` | `openapi.json` → `src/api/schema.d.ts` |

The front end's check, run before a commit:

```sh
cd frontend && npm ci && npm run lint && npm run typecheck && npm test && npm run build
```
