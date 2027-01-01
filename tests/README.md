# Tests

Regression suite for WorkTimer. Run it locally before pushing; GitHub Actions
also runs it on every pull request and every push to `main`
(`.github/workflows/tests.yml`, against a `postgres:18` service).

## Postgres is required

The app runs on Postgres only, and so do its tests. Start the dev Postgres from
the repo first:

```bash
docker compose up -d postgres      # 127.0.0.1:5432
```

(From Windows with Docker in WSL: `wsl docker compose up -d postgres` in the repo.)

The tests connect as its admin, `postgresql://postgres:worktimer-dev@127.0.0.1:5432/postgres`
(set `WORKTIMER_TEST_PG_URL` to use another server). Each test gets a throwaway
database of its own (`wt_test_*`), cloned from one migrated template per session,
and logs in as the app's roles: tests never touch a real database.

Without a reachable Postgres, every test that needs it is skipped with "Postgres
not reachable" and the rest of the suite still runs. Skipped is not passed: before
pushing, run with `-rs` and check that no such skip is listed.

With `WORKTIMER_REQUIRE_PG=1` those tests fail instead of skipping, so the run
fails. CI sets it, so a pull request never goes green on skipped Postgres tests;
locally it is unset and they skip. Set it yourself to make a local run strict:

```bash
WORKTIMER_REQUIRE_PG=1 uv run pytest -rs
```

Run one test session at a time against a server: a session drops the `wt_test_*`
databases that an interrupted run left behind, and gives the `worktimer_app` and
`worktimer_readonly` roles passwords of its own while it runs (put back afterwards).

## Running

```bash
uv run pytest                      # full suite
uv run pytest -rs                  # ...and list what was skipped, and why
uv run pytest -v                   # verbose (per-test names)
uv run pytest tests/test_pg_database.py      # one file
uv run pytest -k bonus             # tests matching a keyword
uv run pytest -m "not postgres"    # only the tests that need no Postgres
```

If `uv run` ever stumbles on a OneDrive file lock during sync, run pytest
directly against the venv instead:

```bash
.venv/Scripts/python.exe -m pytest
```

## Fixtures

`conftest.py` (tests) and the root `conftest.py`:

| Fixture | Gives |
|---------|-------|
| `db` | the app's data layer (`PgDatabase`, src/pg_database.py) on a fresh copy of the schema, as user 1 |
| `sqlite_db` | the 5.x importer's engine (`Database`, src/database.py) on a temp SQLite file |
| `pg_server`, `pg_db`, `pg_schema_db`, `pg_schema_db_module`, `pg_logins` | the dev Postgres's admin conninfo, an empty or a migrated throwaway database, and the session's role passwords |
| root `conftest.py` | points NiceGUI's storage at a temp folder before NiceGUI loads, so page tests never clear the app's real storage |

Mark a test that needs Postgres with `pytest.mark.postgres`.

## Layout

| Files | Cover |
|-------|-------|
| `test_pg_database.py`, `test_char_*.py` | the data layer: time entries (UTC, local dates, snapshots, rounding), rates and raises, currencies, the Time Tracker, Reports, the entity dialogs, the command palette, the work-item cache, pasted imports, backups, each user's own data. The `test_char_*` files pinned 5.1.x's behaviour and were the oracle for the Postgres port |
| `test_customer_fields.py`, `test_time_reassign.py`, `test_token_expiry.py`, `test_tracker_split.py`, `test_sort_by_usage.py`, `test_row_edit_after_raise.py`, `test_raise_keeps_customer_settings.py` | data-layer regressions: customer fields, re-assigning a stopped timer, token expiry, trackers and their credentials, sort by usage, row edits and raises |
| `test_pg_query_editor.py` | users' own SQL: the read-only role, one SELECT, their own rows, time and row caps |
| `test_schema_v1.py`, `test_migrator.py`, `test_sign_in_lookup.py`, `test_pg_connection.py`, `test_pg_fixture.py` | the schema and its row-level security, migrations, sign-in, the connection pools, the test fixtures |
| `test_importer.py`, `test_import_bundle.py`, `test_paste_import.py` | importing a 5.x file or install, a v6 export, a pasted table |
| `test_database.py`, `test_running_timer_wage_change.py`, `test_relink_lost_project.py`, the start-up repair in `test_raise_keeps_customer_settings.py` | the SQLite engine the 5.x importer opens files with (`sqlite_db`): schema auto-migration, start-up migrations and repairs of older 5.x files |
| `test_smoke.py`, `test_smoke_pages.py`, `test_smoke_pages_pg.py`, `_smoke.py` | imports; every page opened as a simulated user on a seeded database |
| `test_sign_in_pages_pg.py`, `test_auth.py`, `_access.py`, `test_per_user_files.py`, `test_per_user_settings.py`, `test_user_timezone.py`, `test_update_badge.py` | hosted mode: Cloudflare Access sign-in, each user's own files, settings and time zone, the owner's update badge |
| `test_board_combined.py`, `test_hierarchy.py`, `test_reports.py`, `test_notepad_logic.py`, `test_recommended_first.py`, `test_feedback_links.py`, `test_info_docs.py` | page logic: the combined Board, the hierarchy, Reports' rounding, notes, work-item ordering, feedback links, the Documentation tabs |
| `test_board_data.py`, `test_work_tree.py`, `test_work_item_moves.py`, `test_work_item_update.py`, `test_board_nicegui_fixes.py` | the Board's plain modules, which both apps use: its tabs, columns, cards, Done zone and one Done rule (src/board_data.py), the Hierarchy's rows, progress by level and Focus (src/work_tree.py), a move that reaches the tracker first and an Update that sends only what changed (src/work_items.py, with NiceGUI's update dialog); NiceGUI's own Board and Hierarchy fixes |
| `test_api_board.py`, `test_api_board_tree.py`, `test_api_work_items.py` | the new Board's API on the Demo trackers: `/api/board` (the tabs, the items, the tree) and `/api/work-items` (the detail, Update, a move, the comments, Open in tracker): 401 without a sign-in, a cross-site write refused, another user's customers out of reach |
| `test_work_item_add.py`, `test_work_item_settings.py` | build 8's plain modules, which both apps use: an add on the customer's own tracker and the steps after it (staged images, the initial board column, the branch), each one that failed a warning, and the customers and choices the add form offers, with NiceGUI's add (src/work_item_add.py); the work-item settings, each change reading its file fresh and changing one entry, and a rename carrying its settings (src/work_item_settings.py) |
| `test_api_work_item_add.py`, `test_api_work_item_branches.py`, `test_api_work_item_images.py`, `test_api_work_item_settings.py` | the new app's add, branches, images and work-item settings API on the Demo trackers: `GET /api/work-items/new` and `POST /api/work-items`, an item's `…/branches`, `/api/work-item-images` (the upload, a staged image, the attachment proxy), `/api/settings/work-items/…` and `/api/settings/tags`: 401 without a sign-in, a cross-site write refused, another user's customers out of reach |
| `test_trackers.py`, `test_devops.py`, `test_devops_project.py`, `test_devops_select.py`, `test_jira_tracker.py`, `test_tracker_engines.py`, `test_tracker_process.py`, `test_tracker_projects.py`, `test_tracker_startup.py`, `test_tracker_members.py`, `test_sync_schedule.py`, `test_branch_creation.py`, `test_description_templates.py`, `test_staged_images.py`, `test_pat_crypto.py` | trackers (Azure DevOps, Jira): providers, per-user engines and their syncs, processes, projects, Azure DevOps' Fetch members over every project and page, branches, templates, staged images, token encryption |
| `test_own_tracker.py`, `test_tracker_clear_values.py`, `test_jira_move_done.py`, `test_demo_helpdesk.py` | trackers since build 7: each customer on its own tracker only (its types, levels and categories from its cached items while it is down), clearing an assignee or a description on each tracker, a Jira move recording done as its sync does, and the Demo tracker's Board cases (its Jira-like Helpdesk, the Done half, the refused story, its addresses) |
| `test_helpers.py`, `test_clock.py`, `test_markdown.py`, `test_markdown_render.py`, `test_markdown_table.py`, `test_forms.py`, `test_ui_styles.py`, `test_events.py`, `test_globals.py` | shared code: helpers, the clock, markdown, forms, theme styles, the event bus, the shared database connection |
| `test_http_safety.py`, `test_upload_limits.py`, `test_architecture.py` | the security review's fixes, upload caps, architecture guards |
| `test_heartbeat.py`, `test_data_dir_check.py`, `test_env_defaults.py`, `test_docker_context.py`, `test_backup.py`, `test_pg_backup_script.py`, `test_pull_backups.py`, `test_update_checker.py` | hosting: health check and heartbeats, the data folder check, settings from the environment, the Docker build context, backups, the update check |

Tests import from `src.*` (configured via `pythonpath = ["."]` in `pyproject.toml`).
