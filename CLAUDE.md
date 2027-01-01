# WorkTimer — Claude context

WorkTimer is a NiceGUI web app for tracking time against customers and projects, billing it (wage
and bonus per entry, totals per currency) and working on Azure DevOps and Jira Cloud items (Board,
Hierarchy). One codebase on Postgres runs in two modes: **hosted** for about 7 users on the owner's
VPS behind Cloudflare Access, and **single-user** on someone's own machine with Docker Compose.

The repo is public (the update check reads it from raw GitHub without a token): secrets, hostnames
and anyone's data stay out of tracked files.

The owner's specs live outside this repo, in `../specs/WorkTimer/` next to the main checkout: one
folder per planned piece of work (`release-6-4-0/`, `new-frontend/`), each with its decisions. The
v6 design is docs/v6_plan.md (schema naming: §4), its build history docs/v6_implementation.md.

## Modes and sign-in

The mode is a setting, never a fork, and **tenancy** is always on: both modes run every statement
as one user under row-level security (docs/v6_plan.md §2).

- **Single-user** (`WORKTIMER_AUTH` unset): no login, every request is **user 1** (`'local'`).
  It refuses to start on a database people have signed in to (`globals._shared_pools_for`),
  except the server's test copy: `WORKTIMER_TEST_COPY=1` (exactly 1; `AuthConfig.test_copy`, set
  only by scripts/test-copy.sh) starts it anyway as user 1, with a warning in the log.
- **Hosted** (`WORKTIMER_AUTH=cloudflare-access` with `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD`):
  `cloudflared` (compose profile `hosted`) connects out to Cloudflare, Access logs people in, and
  the app verifies the Access JWT itself (src/auth.py); a request without a valid one gets "Not
  signed in". A first sign-in creates the user (`app_sign_in`, keyed by the IdP subject).
- **Owner takeover:** the first sign-in with `WORKTIMER_OWNER_EMAIL` takes over user 1's data, once
  (migration 0004). User 1 is the owner in both modes: owner-only features, such as the update
  badge, check `core.user_key == LOCAL_USER`.
- A page's user is resolved once per tab by `AppCore.get_or_initialize()`. A plain HTTP endpoint
  (`@app.get` / `@app.post`) takes it from `globals.signed_in_user(request)` and answers 401 on
  `None`, caps uploads (images: 10 MB) and returns files through `http_safety.file_response`.
  `http_safety.install` refuses cross-site requests that change state.

## Data: Postgres with row-level security

- The app requires `DATABASE_URL` (role `worktimer_app`) and exits without it.
  `DATABASE_URL_READONLY` (`worktimer_readonly`) runs the query editor's SELECTs.
- **Tenancy lives in one place:** every statement runs inside `Pools.transaction(user_key)`
  (src/pg_connection.py), which sets `app.user_id` for that transaction; row-level security
  compares each row's `fk_user` with it. Call sites neither filter by user nor set it
  (tests/test_architecture.py).
- The data layer is `PgDatabase` (src/pg_database.py), one per user per process, shared by that
  user's tabs. Pages call it as `await core.query_engine.function_db("method", ...)` (a worker
  thread) and get pandas frames back. SQL on WorkTimer's tables lives only in the data layer
  (same test file).
- Stored in UTC, handed out as the user's local `YYYY-MM-DD HH:MM:SS`. Each entry keeps the local
  date it was logged on. The duration is exact, cost is rounded once to öre, and money is totalled
  per currency, never across currencies.
- src/database.py (SQLite) only reads 5.x files for the importer (Settings → Import,
  src/importer.py, src/importer_v5.py); the app's own data is always in Postgres.

## Migrations

`migrations/NNNN_name.sql`, applied in order by src/migrator.py as the admin role (compose's
one-shot `migrate` service, or `DATABASE_URL_ADMIN=… python -m src.migrator`); a deploy runs the
pending ones. Read migrations/README.md before writing one: an applied file is frozen
(checksummed), and a new user-data table needs `fk_user`, forced row-level security, the `tenant`
policy and its own grants. tests/test_schema_v1.py fails a table that misses one.

## Tabs, users and their state

- **`AppCore`** (src/core/app.py): one per browser tab (NiceGUI client), acting as one `user_key`
  for its whole life; `await AppCore.get_or_initialize()`. Mutable state lives on it, or in a
  module-level dict keyed by user key.
- **One tracker engine per user** (`_tracker_engines` in src/core/app.py, a `TrackerEngine` from
  src/globals.py), shared by their tabs. The first tab connects within `TRACKER_CONNECT_TIMEOUT`
  (30 s, connecting only); the first sync then runs as a background task (`engine.syncing`: the
  Board shows "Syncing…"). Each user syncs hourly at their own minute and in full nightly in their
  own slot between 02:00 and 04:00. At most `SYNC_SLOTS` syncs (`TRACKER_SYNC_CONCURRENCY`,
  default 2) run at once across all users. A start that times out or fails pauses that user's
  starts for 60 s (`tracker_paused`), the API's and their tabs' alike, besides each tab's own 60 s
  cooldown. Adding a tracker customer calls `core.force_tracker_reinit()`, which ends the pause,
  as the new app's Try again does (`POST /api/tracker/connect`, below).
- **Per-user files:** `user_paths.user_dir(data_dir, key)` is `data/` for user 1 and
  `data/users/<key>/` for everyone else: notes and their images, backups, settings. The files
  Settings writes (`ConfigLoader.USER_FILES`: time_settings.yml, the theme, appearance.yml, …)
  are per user, created from the shared templates; config/ holds what ships. Under Docker
  `data/` is the host's `data-pg/`, and user 1's settings sit in `data-pg/config`
  (`WORKTIMER_SETTINGS_DIR`).
- **The time settings** (config_ui.yml's `time_settings` with the user's time_settings.yml over
  it: the targets, Warn after, rounding, currency) are read and written only through
  `src/time_settings.py`, by both apps and the API. `read(loader)` takes the loader's current
  block, never a tab's `core.ui_config`, which a reload of any file merged into it orphans; a
  missing value is the default (8, 100, 9) and 0 stays 0 (no target, no warning). `save(loader,
  values)` merges into the file, keeps every other key and reloads the loader, so every tab and
  the API read the new values at once.
- **appearance.yml** holds the new front end's accent (`accent: amber`), read and written by
  `src/appearance.py` straight from disk, as src/tracker_defaults.py does its file
  (`ConfigLoader.READ_WHEN_USED`). NiceGUI never reads it.
- **The user's log** (src/core/events.py): each user's last 2,000 lines, shared by NiceGUI's Log
  page and `GET /api/log`. Make a user's logger with `events.user_logger(name, user_key)`
  (`<name>.user<key>`), which attaches its one `UserLogHandler` the first time: each line enters
  the user's buffer once, with a process-wide rising `seq` (what `/api/log?after=` asks after),
  whether or not a tab is open. A bare `logging.getLogger` leaves the logger without it until
  something else sets it up. Each tab's `EventBusLogHandler` only feeds that tab's live lines. In
  single-user mode the root logger has one more for user 1 (`attach_root_log`), which skips the
  records a per-user logger stored already. main.py's `start_server_log` attaches the console's
  handler at startup in both modes, and that root buffer handler in single-user mode only, so
  module and library lines, and a user logger's warnings, are printed (`docker logs`) with no tab
  open, and in single-user mode kept too; a tab adds neither again. With several users the root
  logger feeds no buffer. NiceGUI's Log page shows each line's time, and names its download, on
  the user's clock (`line_text(item, core.timezone)` and `log_file_name` in src/pages/log.py), as
  `/api/log` does. Its new lines come live through the tab's event bus, which runs `on_new_log`
  outside every NiceGUI slot, so it asks the log widget's own client whether the tab is still
  there, never `context.client`. A live line is skipped only as the live copy of one the history
  has just shown: `push_history` counts each (timestamp, logger, message) it pushed
  (`from_history`, a Counter: the time has whole seconds), a matching live line takes one count,
  and every other line shows, an identical one in the same second included. Clear Log empties
  the counter.
- **Browser preferences:** `app.storage.user` belongs to the browser, not the person, so every key
  goes through `user_paths.pref_key(core.user_key, name)`. `app.storage.general` is process-wide.

## The clock and time zones

Each user has a zone (`users.timezone`, default Europe/Stockholm, set in Settings), loaded into
`core.timezone`. **Calendar time** (today, date presets, form defaults, the midnight refresh, the
date an entry belongs to) comes from `clock.now_local(core.timezone)` /
`clock.today_local(core.timezone)`, with the zone passed down explicitly: a helper gets the date or
the zone from its caller, never from a global or context variable. **Technical timing**
(schedulers, cache ages, cooldowns, file stamps) keeps the server's clock through the standard
library. tests/test_architecture.py enforces this in pages, UI, core and helpers. Tests freeze time
by patching `clock.now_local`; CI runs in UTC against a Stockholm user, so a test that compares
with a bare `datetime.now()` fails there.

## NiceGUI patterns

- NiceGUI stays on 2.x (`<3`) until the new front end replaces it.
- **The shell** (`_setup_spa_shell` in src/pages/root.py) builds the nav bar, the command palette
  (Ctrl+K), the running-timer check every minute (a red pill past `time_settings.long_timer_hours`,
  each warning once per timer; the decision is src/timers.py, the shell only shows it), the update
  badge, the post-update popup, the browser-zone notice and the token-expiry warnings, then
  `ui.sub_pages` with one route per page. A new page goes into that map, `_SPA_ROUTES` and the
  navigation in config/config_ui.yml. "Data Input" opens entity dialogs (src/pages/add_data.py),
  not a page.
- **From a background task or thread**, reach the UI through `core.event_bus.emit(...)` /
  `core.event_bus.notify(...)`. `core._setup_page_timers("page", *fns)` replaces a page's previous
  background tasks.
- **Forms** are declared in config/config_ui.yml and built by src/ui/dynamic_widgets.py
  (docs/DYNAMIC_WIDGETS.md).
- **Logic goes into the data layer or a plain module, and the page only shows it.** src/exports.py
  is the model: no UI code, Reports hands its bytes to `ui.download`. Moving a page to the new
  front end then moves only its UI.
- Layout CSS is `_LAYOUT_CSS` in root.py (`--wt-nav-h`, `--wt-toolbar-h`); page bodies carry the
  `wt-page-content` class.

## The new front end: `/api` and `/next`

- **The switch** is `WORKTIMER_NEXT_UI=1`, exactly "1" (`src.api.enabled()`). Off, `main.py`
  installs neither `/api` nor `/next`: everything new hangs on the switch, and only fixes in shared
  code reach the NiceGUI pages. On, NiceGUI's nav gains "<page> (new)" after each page that has
  moved ("Time Tracker (new)", "Board (new)", "Reports (new)", "Settings (new)": `NEXT_PAGES` in
  src/ui/elements.py). "Board (new)" shows only with a tracker connection, as NiceGUI's Board
  does; the new rail's Board always shows. The new rail is NiceGUI's navigation without Data
  Input, Log and Documentation, which only NiceGUI has: the Time Tracker's forms cover Data Input
  in the new app, and Settings holds the Log and the docs (tests/test_api_shell.py compares the
  two).
  `.env.template` ships it commented out (own installs copy that file): developers uncomment it in
  their `.env`. The test copy (`test-copy.sh` writes it) and the e2e tests set it themselves, and
  it is unset on live until 7.0.0.
- **`src/api/`** is a typed JSON API in the same FastAPI app, one `APIRouter` per area
  (`routes_*.py`). A route takes `CurrentUser` (deps.py): the user from
  `globals.signed_in_user(request)`, 401 without one, with their shared `PgDatabase` (`await
  user.call("method", ...)`); owner = user 1. The pages' cross-site guard covers it. Pandas stays
  inside `src/api`: routes map the data layer's frames to Pydantic models (models.py), and data-layer
  methods written for the API return typed rows. Return a 404 as a `JSONResponse`; a raised one
  becomes NiceGUI's HTML page. Calendar time is decided here, in the user's zone
  (`helpers.get_range_for`, `clock.today_local`): the browser gets dates, and a running timer's
  start as epoch seconds to tick from. Logic both front ends need lives in plain modules
  (`src/tracker_options.py`; the Board's `src/board_data.py`, `src/work_tree.py` and
  `src/work_items.py`, which NiceGUI's Board, Hierarchy and update dialog draw on too;
  `core.app.tracker_engine_for` gives a user's tracker engine without a tab).
  `src/report_data.py` is the plain module behind `/api/reports`, as src/exports.py is behind the
  exports: no UI and no FastAPI, the route hands it the range and the data layer's typed rows, and
  it computes the report. The API never waits for a tracker to connect:
  `start_tracker_engine_in_background` starts it and `/api/tracker/options` answers `syncing`
  meanwhile; a stop's "Store to tracker" uses only a ready engine.
- **`/api/data`** (src/api/routes_data.py, Settings › Data; its docstring has the details):
  - the backups: `GET` and `POST /api/data/backups` (the list, Back up now), and `GET
    /api/data/backups/{name}`, the download, which serves only a name `list_backups` gives this
    user (anything else, a path included, is 404);
  - Restore: `GET /api/data/backups/{name}/restore` (the preview) and `POST`, which takes a
    `before-restore` backup, runs `importer.load(replace=True)` and restarts the user's tracker
    engine in the background. It restores the database only: notes, settings files and
    `users.timezone` stay;
  - the account import: `POST /api/data/import` (the upload, answering its preview), `POST
    /api/data/import/confirm {replace}` (through `importer.load_with_backup`, then a zip's files
    through `import_bundle.place_files`, both shared with NiceGUI's import) and `DELETE
    /api/data/import` (Cancel);
  - the Excel paste import, stateless (the page sends the text every time and the server parses
    it again, never trusting entries from the page): `POST /api/data/paste/check` and
    `/paste/import`, `GET /api/data/paste/imports` and `POST
    /api/data/paste/imports/{batch}/undo`. The text takes at most 5,000,000 characters
    (`models.MAX_PASTE_CHARS`, the validation's 422). `paste_import.read_table`, shared with
    NiceGUI's Excel import, refuses more than 20,000 rows (`MAX_ROWS`) or 100 columns with
    something in them (`MAX_COLUMNS`, checked as each row is read), and turns csv's errors (a
    cell over its field limit, as a stray `"` makes, or a lone carriage return) into a
    ValueError: a 422 with its message from the API, a message under the paste in NiceGUI.

  One import, restore, paste import or Undo runs at a time per user, in both apps: the guard is
  src/services/replacing.py's `guarded`, which NiceGUI's Import, Excel import and Undo take too.
  It holds until the work ends, even when the request is cancelled (the work runs as its own
  shielded task). A second gets 409 "An import or restore is already running"; NiceGUI warns
  with it.
- **The upload slot:** the account import's file waits in `routes_data.UPLOAD_ROOT/<key>/upload`
  (`<system temp>/worktimer-imports`, this OS user's own: 0700, no symlink, checked), outside the
  data folder, so neither the backups folder, the daily archive nor the test copy holds it. One
  per user: a new upload replaces it, and an import or Cancel empties it. A file over 95 MB
  (`importer.UPLOAD_MAX_BYTES`) gets 413 before more than that is stored. A file waits 30 minutes
  (`UPLOAD_EXPIRY_SECONDS`) by its mtime, the server's clock, so a restart keeps the count;
  expired files are swept at the start of any import request and at each upload's expiry.
  Confirm then answers 410 "The file has expired: choose it again.", or 404 "No file is
  waiting", as with no file, once a restart has forgotten the expiry (it is kept in memory).
- **`/api/board` and `/api/work-items`** (src/api/routes_board.py and routes_work_items.py; their
  docstrings have the details): the Board's tabs, items and tree, and one item's detail, Update
  (PATCH sends only the keys present; `""` clears the assignee or the description), move,
  comments and Open in tracker. They act through the plain modules on the user's engine and never
  wait for it to connect. Their state is `/api/tracker/sync`'s (`routes_tracker._sync_state`):
  `none`, `connecting`, `ready`, and `not_connected` for a user with connections within the 60 s
  pause after a start that did not connect (`tracker_paused(key, API_PAUSE)`: NOT_CONNECTED, or
  NO_CUSTOMERS when every tracker refused, as an expired token is). Until `ready` the board reads
  answer 200 with nothing listed and the work-item routes 409 "Connecting to <tracker>…" or "Not
  connected to <tracker>"; a tracker's refusal is a 409 with its message. NiceGUI's Board says
  "Could not connect to your trackers…" within that pause, and also while its tab's last start
  ended NO_CUSTOMERS (`AppCore.tracker_start_found_no_customers`, src/core/app.py), after which
  that tab does not retry by itself. Try again, on the new Board and in Settings › Trackers, is
  `POST /api/tracker/connect` (src/api/routes_tracker.py): in `not_connected` it ends the pause
  and starts the trackers at once (`core.app.restart_tracker_engine_in_background`), answering
  the status then (`connecting`); in any other state it does what `GET /api/tracker/sync` does,
  so a ready engine is never restarted. A card (`BoardCard`) carries `changed`, its cached
  `changed_date` as ISO text in the user's zone (null without one), which "Recently completed"
  ends its rows with. The move answers a `MovedCard`: the card, plus a `note` (the move's
  message) when the tracker moved it but the copy did not take the whole move
  (`MoveResult.copy_follows`). A move is told by `MoveResult.moved`, never by its message's
  words.
- **Adding, branches, images and the work-item settings** (build 8; the modules' and routes'
  docstrings have the details) live in plain modules both apps use: `src/work_item_add.py` (the
  create on the customer's own tracker, then the staged images, the initial board column and the
  branch, each step that fails once the item exists a warning, never a raise; the customers the
  add form offers, its `options` and `check`), `src/work_item_branches.py`,
  `src/work_item_images.py` (the staged store, the image check every upload passes, the
  attachment proxy's fetch; NiceGUI's `/upload_devops_image`, `/staged_image/{token}` and
  `/devops_attachment` keep their paths and answers until 7.0.0) and `src/work_item_settings.py`
  (below). Their routes:
  - `GET /api/work-items/new` (the add form's choices) and `POST /api/work-items`, 201 `{id,
    title, warnings, branch}` (`branch`: the git branch made, its name and repository, also one
    made but not linked; null otherwise), in routes_work_item_add.py. The add writes nothing to
    WorkTimer's copy: it starts the incremental sync in the background, which brings the item.
    Under `/work-items/` no other path may have two segments: FastAPI takes the first match, and
    routes_work_items' `{customer_id}/{item_id}` would take it.
  - `GET` and `POST /api/work-items/{customer_id}/{item_id}/branches` (routes_work_items.py): the
    item's project's repositories and the suggested name; making one and linking it. A tracker
    without branches is a 409, and it is not called.
  - `/api/work-item-images` (routes_work_item_images.py): the upload (the raw image as the body,
    413 over 10 MB, 415 when it is not a raster image; staged with `stage` and no `item_id`, a
    Jira add), a staged image (the user's own only), and `attachment?url=`, a tracker's image
    through the user's own connection that owns the URL (`owns_attachment_url`: any other URL is
    a 404 and never fetched).
  - `/api/settings/work-items/…` (form defaults, templates, contacts and Fetch members) and
    `/api/settings/tags` (routes_work_item_settings.py). Names travel in the body or the query,
    never as a path segment.
- **The work-item settings** (the user's tracker_defaults.yml, description_templates.yml,
  devops_contacts.yml and devops_tags.yml) change only through `src/work_item_settings.py`, in
  both apps and the API: each change takes its lock, reads the file fresh, changes one entry (a
  tracker + level, a level's template, a customer's lists, a tag), writes it through a temp file
  and `os.replace`, and reloads the loader, so two tabs never write back each other's stale copy.
  src/tracker_defaults.py only reads. A tracker or customer rename carries its entry
  (`rename_tracker`, `rename_customer`, once the rename succeeded). A file that is not readable
  YAML is refused (`Unreadable`), never written over.
- **The API's types:** after any `/api` change, `uv run -m src.api.openapi` writes
  `frontend/openapi.json` and `cd frontend && npm run gen:api` turns it into
  `src/api/schema.d.ts`; commit both with the change (tests/test_api_schema.py fails a stale
  `openapi.json`).
- **`frontend/`:** React 19, TypeScript, Vite, Fluent UI v9, TanStack Query and react-router, on
  Node 22 with npm. The app serves its build, `frontend/dist` (base `/next/`), at `/next`:
  `index.html` for any other `/next/...` path, 503 without a build (src/api/next_static.py); the
  image builds it in a Node 22 stage. Locally Vite's dev server serves it at
  http://localhost:5173/next/ and proxies every path outside `/next` (the API, NiceGUI's pages) to
  the app on 8080. Dark slate with the user's accent (amber by default; components take it from
  Fluent's brand tokens), dark only (theme.ts); the app's root style sits on a `div`
  inside `FluentProvider`, because the provider copies its className onto the popup layer.
  The forms live in `frontend/src/forms/`, each in its own `FormDrawer`. The shell
  (`src/shell/Shell.tsx`) holds the form host, `FormHost`, with the one open form, and the token
  warning, over every page: a page opens forms through a `FormOpener`.
  frontend/README.md covers its scripts, the pages, the forms, the accent, the token warning, the
  signed-out banner, the e2e tests and what the seed writes for them.

## Trackers

Providers in src/trackers/: base.py's `TrackerProvider` and the `WORK_ITEM_COLUMNS` frame every
provider returns, azure.py, jira.py, registered by key in registry.py. `TrackerManager`
(src/tracker_manager.py) holds one connection per customer. `TrackerEngine` caches the work items
and answers per (customer, project), using each Azure DevOps project's own process
(src/trackers/process.py: levels and state categories). Tracker tokens are Fernet-encrypted with
the data folder's `.pat_key` (src/pat_crypto.py). In `/api` a token is write-only: it goes in to
be encrypted and stored, reads answer only `has_token` and `token_expires`, `/api`'s validation
422s leave out the `input` FastAPI echoes, and Test connection's message and log lines have it
taken out (src/api/routes_tracker.py; tests/test_api_trackers.py proves each).

- **Each customer uses only its own tracker:** the engine never falls back to another customer's
  connection; a disconnected one is answered from its own cached items (`connected(customer)`,
  `tracker_name(customer)` for the messages, in src/globals.py).
- **The Board's rules**, shared by both apps (the plain modules' docstrings): work items are
  matched by customer + id, as each tracker numbers its own; one Done rule (`work_tree.is_done`:
  the state's category, Jira's status category, the names only where neither is known); and a
  move or an Update reaches the tracker first, writing WorkTimer's copy only once it accepted
  (src/work_items.py). A move never writes the copy's `changed_date`, the incremental sync's
  watermark, so a card dropped on Done may sit lower in "Recently completed" after a reload, until
  the next sync.
- **The Demo tracker** (src/trackers/demo.py, only with `WORKTIMER_DEMO=1`) has two flavours under
  the one provider key `demo`: an Azure-like one (Webshop on Agile, with Active split into Doing
  and Done and one story that refuses every move; Data Platform on a Basic-like process), and the
  Jira-like `DemoJiraProvider` for a customer whose `tracker_project` is Helpdesk (no process,
  Epic → Story → Sub-task, moves as workflow transitions, ids that repeat the Webshop's). Since
  build 8 both take images (in memory per connection; the Helpdesk stages an add's, as Jira), the
  Webshop project has git branches (repositories webshop and webshop-infra), an add's tags are
  kept as the tracker would get them, and a new item's initial column is refused when it is its
  type's last, so an add's warning shows locally.

## Monitoring

- `GET /healthz` (src/services/heartbeat.py): `ok` (200) while the database answers, 503
  otherwise; no sign-in, no data. Docker's health check on `worktimer-pg` asks it every 30 s.
  Unhealthy is only a mark: the owner restarts a stuck app by hand, after the heartbeat's email.
- Heartbeats to Healthchecks.io: the app pings `HEALTHCHECK_APP_URL` every 300 s after a database
  check (`<url>/fail` when it fails); the backup service pings `HEALTHCHECK_BACKUP_URL` after each
  backup. Unset = off. Outbound only and carrying no data: the server listens on nothing new.

## Deploy and backups

The owner deploys, and the server is theirs alone. The hosted WorkTimer is a Hetzner VPS with the
checkout in `/opt/worktimer`; a deploy is `scripts/staging.sh up` there (pull, build, migrate,
restart, plus `cloudflared` when `.env` has a tunnel token). The script's name is historical: that
server is the live WorkTimer.

- **Every release runs on the test copy before it reaches users** (6.4.1, docs/staging.md):
  `scripts/test-copy.sh up <branch>`, run from `/opt/worktimer`, starts the branch in
  `/opt/worktimer-test` on a fresh copy of the live data. It is its own compose project
  (`worktimer-test`, images tagged by `WORKTIMER_IMAGE_TAG=test`), single-user, on
  `127.0.0.1:8081` (the owner's SSH tunnel: http://localhost:18081), with no backups, pings or
  tunnel, and no token key or tracker tokens unless `--my-tokens` (6.4.3) keeps the owner's own
  (user 1's, with the key; its tracker writes are then real) — never another user's. Then merge, then `staging.sh up`, which deploys only a file
  tree the copy recorded (`tested-trees.txt`); `--untested` overrides, for an emergency fix.
  Handovers and deploy steps therefore start with the test copy, say which step reaches users,
  and ask before it.

- Compose services: `postgres`, `migrate` (one-shot), `worktimer-pg` (the app; the Cloudflare
  tunnel targets `worktimer-pg:8080`, so the name stays), `backup`, and `cloudflared` (profile
  `hosted`, pinned to a release tag). The app image runs as uid 1000, so `data-pg/` is that user's.
- **A change that needs a step beyond `staging.sh up`** (a chown, a new `.env` value, a query to
  run before deploying) writes that step into docs/staging.md and the changelog in the same work.
- **Backups:** the `backup` service writes a daily `pg_dump` of the whole database and an archive
  of `data-pg/`'s files into `backups-pg/` (newest 14, plus each month's first for 12 months). The
  token key `data-pg/.pat_key` is kept out of them: the owner holds it in a password manager. Off
  the server: Hetzner Backups and scripts/pull_backups.py to the owner's PC. Settings → Backup now
  is one user's own export (`.json.gz` in their backups folder).
- **A user's backups** (src/services/backups.py; NiceGUI's Backup now, the command palette and
  `/api/data` write them) are `worktimer_YYYY-MM-DD_HHMMSS.json.gz`, the stamp on the server's
  clock (a file stamp). One taken before a replace carries its tag before `.json.gz`:
  `_before-import` (both apps' Import with Replace everything, through
  `importer.load_with_backup`; an empty account takes none, as there is nothing to save, and is
  loaded without replace, so data that reaches it meanwhile is refused inside the import's
  transaction, as `NeedsReplace`, never deleted unsaved) or `_before-restore` (`/api/data`'s
  Restore). `create_backup(db, db_file, tag=None)`; tagged ones are listed (`backup_tag` reads
  the tag) and pruned with the rest, newest first, and count in the `KEEP` (10). An import
  writes each time entry's `import_batch` (`_IMPORT_TABLES` in src/pg_database.py), so a
  restore, or a v6 export's import, brings back Excel's earlier imports and their Undo; a file
  without it imports as before.
- Runbooks: docs/staging.md (the server, deploys, backups and restores, monitoring),
  docs/hosted.md (Cloudflare, sign-in, a colleague joining), docs/server_setup.md (the box).

## Running locally

`docker compose up -d --build` runs the whole stack on http://localhost:8080, single-user. From
source: `docker compose stop worktimer-pg`, copy `DATABASE_URL` and `DATABASE_URL_READONLY` from
.env.template into `.env`, then `uv run -m main` (its files go to `data/`). Local testing uses
made-up data only.

- **The new front end:** the app from source with `WORKTIMER_NEXT_UI=1` in `.env` (uncomment the
  line copied from `.env.template`), then `cd frontend && npm ci && npm run dev`, and open
  http://localhost:5173/next/time.
- **Made-up data:** `uv run scripts/seed_demo.py --database-url
  postgresql://postgres:worktimer-dev@127.0.0.1:5432/wt_demo` creates, migrates and fills a database
  of its own, and refuses one with time entries, signed-in users or customers. Run the app on it
  with `.env`'s two URLs ending in `/wt_demo`, plus `WORKTIMER_DEMO=1`: the **Demo tracker**
  (src/trackers/demo.py), made-up work items in memory for the seeded Demo Webshop and Demo
  Helpdesk (its Jira-like flavour, under Trackers), exists only with that variable, which no
  server sets.
- **Playwright's browser**, once per machine before the first e2e run: `cd frontend && npx
  playwright install chromium`.

## Checks

| Check | Command | Run when you change |
|---|---|---|
| tests | `flock /tmp/worktimer-pg.lock uv run --frozen pytest -q -rs` | anything |
| compose | `docker compose config -q` | docker-compose.yml, .env.template |
| image | `docker build -q -t worktimer-check .`, then `docker run --rm --entrypoint test worktimer-check -f /app/frontend/dist/index.html` (the built front end is in the image), and `docker build -q -t worktimer-backup-check -f docker/backup.Dockerfile docker` | Dockerfile, .dockerignore, docker/, dependencies |
| shell | `sh -n scripts/pg_backup.sh && bash -n scripts/staging.sh && bash -n scripts/test-copy.sh` | scripts/ |
| workflow | `docker run --rm -v "$PWD:/repo" -w /repo rhysd/actionlint:latest` | .github/workflows/ |
| frontend | `cd frontend && npm ci && npm run lint && npm run typecheck && npm test && npm run build` | frontend/, src/api/ |
| e2e | `cd frontend && npm run e2e` | frontend/, src/api/, scripts/seed_demo.py |

- **The tests and e2e need the dev Postgres:** `docker compose up -d postgres` in the main checkout
  (127.0.0.1:5432; compose in a worktree is another project and collides on the port). The tests
  pass when pytest exits 0 **and** `-rs` lists no "Postgres not reachable" skip. CI
  (.github/workflows/tests.yml) runs tests, frontend and e2e on every pull request, against a
  `postgres:18` service with `WORKTIMER_REQUIRE_PG=1`, which turns those skips into failures.
  Fixtures and layout: tests/README.md.
- **One test session per Postgres at a time:** a session drops other sessions' `wt_test_*`
  databases and resets the app roles' passwords. Parallel sessions and worktrees therefore
  serialise on one shared lock file, the `flock /tmp/worktimer-pg.lock` above: the same path for
  every session. e2e takes that lock itself, around seeding `wt_e2e` and the app it starts on it,
  so run `npm run e2e` bare: under an outer `flock` it would wait on its own lock.

## Releases

- The version is `project.version` in pyproject.toml and uv.lock's own entry.
- docs/CHANGELOG.md keeps its `### x.y.z (date)` headings: the post-update popup reads the local
  file, and user 1's update badge reads main's pyproject.toml and changelog from raw GitHub.
- The Info page, and the new app's Settings › Help, show docs/guide.md, excel_import.md,
  shortcuts.md, CHANGELOG.md and DEVOPS_CONTACTS.md (config/config_ui.yml), so those are written
  for users.

## Phase B: the new front end (7.0.0)

Every page moves, one at a time, from NiceGUI to the new front end (`/api` and `/next`, above);
7.0.0 turns it on for users and retires NiceGUI. Read its decisions, `new-frontend/decisions.md`
in the owner's specs, and the build's own spec (`next-ui-build-<n>/spec.md`) before work that adds
a page, an endpoint or front-end code.

- **Build 1 (6.5.0), done:** the API and the switch, the B shell (the rail with the running timers
  and the owner's update badge, a phone layout), and the Time Tracker's core at `/next/time`: the
  spans and Bonus, the customer cards with totals, starting a timer, stopping it through the dialog
  with its tracker parts, live values, the midnight refresh and the long-timer warnings. The
  shell's other entries still lead to the NiceGUI pages.
- **Build 2 (6.6.0), done:** the rest of the Time Tracker at `/next/time`: the ⋮ menus and their
  forms, the add buttons, each card's colour dot and Edit order.
- **Build 3 (6.7.0), done:** Data Input moved into the Time Tracker: trackers (their drawer and
  the token warning), the bonus and Enable again, and Data Input left the new rail.
- **Build 4 (6.8.0), done:** Reports at `/next/reports`: the period and its stepping, the tiles,
  the breakdown and its CSV, the charts (ECharts, in the page's own chunk) and the Export drawer;
  the token warning and the form host moved up into the shell.
- **Build 5 (6.9.0), done:** Settings at `/next/settings`: General (the time zone, the targets
  and the accent), Trackers (the tracker list and the sync), Log and Help (the docs and About),
  with Data linking to the old Settings; Log and Documentation left the new rail; and ten NiceGUI
  fixes in Settings, the Log, Documentation and the Excel import.
- **Build 6 (6.10.0), done:** Data at `/next/settings/data`, on `/api/data`: Backups (Back up
  now, a download and Restore per backup), Import an account (its preview, Replace everything)
  and Import time from Excel (the paste, its customers, and Undo of an earlier import); build 5's
  leftovers (every accent's hover and pressed contrast, Help's heading levels, the app mark in the
  phone top bar); and NiceGUI's before-import backup, Excel's earlier imports kept through a v6
  import, About's "Update check unavailable", and the Log on the user's clock and live.
- **Build 7 (6.11.0), done:** the Board at `/next/board` and its Hierarchy at
  `/next/board/hierarchy`, on `/api/board` and `/api/work-items`: the tabs, filters and combined
  board, the columns, cards and Done zone, moving cards (drag, long-press, the keyboard, Move
  to…), the indented tree, and the update drawer with its comments; the Board's logic moved into
  the plain modules both apps use (src/board_data.py, src/work_tree.py, src/work_items.py), so
  NiceGUI got the fixes: a move and an Update reach the tracker first, Update sends only what
  changed, one Done rule, items matched by customer + id, each customer on its own tracker; the
  Demo tracker's Helpdesk and the seed's Demo Helpdesk.
- **Build 8 (6.12.0), done:** adding work items on `/next/board` (Add work item, Add under #id, a
  card's ＋ and ⋮ menu, the Hierarchy's ＋ Task; the add drawer with tags, a branch and images),
  Create branch and images in the update drawer (the tracker's own shown through the proxy), and
  Settings › Work items (Form defaults, Description templates, Contacts and assignees with Fetch
  members) and Settings › Tags at `/next/settings/work-items` and `/tags`, on the routes and
  modules above; Settings › Trackers lost its link card. NiceGUI got the shared fixes: tags reach
  Azure as "A; B", the description is optional on add, an add warns of each step that failed,
  the add form offers every connected customer, Fetch members covers every project and page,
  every settings change reads fresh and changes one entry, renames carry their settings, and
  removing the default assignee clears it.
