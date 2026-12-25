# WorkTimer — User Guide

Welcome to **WorkTimer** — a locally hosted web application for time tracking with tracker integration (Azure DevOps and Jira).

---

## Getting Started

### Requirements

- **Docker** (e.g. Docker Desktop) — WorkTimer runs on a PostgreSQL database, which Docker runs alongside it
- **Python 3.11+** with [`uv`](https://docs.astral.sh/uv/) only to run the app from source (development)

### Install and start

```powershell
# 1. Get the code
git clone https://github.com/MackanT/worktimer
cd worktimer

# 2. The app's data folder: create it before the first start
mkdir data-pg

# 3. Build and start the database and the app
docker compose up -d --build
```

Then open **`http://localhost:8080`** in your browser — one user, no login.

The app in the container runs as uid 1000 and keeps its files in `data-pg/`. `mkdir data-pg` is enough on Windows and macOS, and on Linux when your user is uid 1000 (`id -u`); otherwise create it with `sudo install -d -o 1000 -g 1000 data-pg` instead. A folder the app can't write stops it at start-up, with the `chown` that fixes it (`docker compose logs worktimer-pg`).

The app runs fine without a `.env` file. To customise it (port, network access, passwords), copy `.env.template` to `.env` and edit it; `.env` is gitignored, so each install keeps its own settings.

**From source (development).** The app needs `DATABASE_URL`, the address of its Postgres database: without it, it refuses to start. Use the Docker stack's database, and run the app from source in place of its container:

```powershell
# Install uv (first time only — then restart your terminal), and the dependencies
pip install uv
uv sync

# The database, set up (as above), with the app's container stopped
docker compose up -d --build
docker compose stop worktimer-pg

# DATABASE_URL and DATABASE_URL_READONLY in .env (the two lines in .env.template), then
uv run -m main
```

From source, the app's files are in `data/` instead of `data-pg/`.

**The new front end (development).** WorkTimer's pages are moving, one at a time, to a new front end at `/next/...`, which exists only with `WORKTIMER_NEXT_UI=1` in `.env` (`.env.template` has the line commented out: uncomment it). With the app running from source as above, and Node 22:

```powershell
cd frontend
npm ci
npm run dev    # http://localhost:5173/next/time, passing the API on to the app on port 8080
```

[frontend/README.md](../frontend/README.md) has the rest: its checks and end-to-end tests, the API's types, and made-up data to try it on.

### First-time setup

Entity management lives in **dialogs**: click **Data Input** in the nav bar and pick an entity (Customers / Trackers / Projects / Bonus) — the dialog opens over whatever page you're on. The command palette (**Ctrl + K**) opens the same dialogs directly ("Add customer", "Update tracker", …).

1. **Add a customer** — *Data Input → Customers*, fill in the name and wage, click **Add**
2. **Add a project** — *Data Input → Projects* (or the **＋ Add project** button on the customer's card on the Time Tracker), enter a name, click **Add**
3. **Optionally configure a bonus** — *Data Input → Bonus*, fill in the bonus percent, click **Add**
4. **Optionally connect a tracker** — *Data Input → Trackers*, then link it on the customer (see [Tracker integration](#tracker-integration) below)

---

## Navigation

WorkTimer has a fixed top navigation bar with the following pages:

| Page | Purpose |
|------|---------|
| **Time Tracker** | Start/stop timers and view logged hours |
| **Data Input** | A dropdown menu — manage customers, trackers, projects and bonuses in dialogs |
| **Board** | Kanban board + hierarchy view of tracker work items (shown when a tracker is configured) |
| **Reports** | Time analytics dashboard — tiles, charts, CSV, and a month as Excel or PDF |
| **Query Editor** | Write and run SQL against the local database |
| **Notepad** | Markdown notes organised in a sidebar |
| **Log** | Real-time application log |
| **Documentation** | This guide, plus shortcuts, changelog and tracker contacts |
| **Settings** | Tracker sync/defaults/contacts, tags, theme, time zone and data tools |

---

## Time Tracker

Track billable hours across customers and projects.

- **Time span** — filter by Day, Week, Month, Year, All-Time, or a custom date range
- **Start/stop** — click the checkbox next to any project to start or stop a timer
- **Stop dialog** — add a comment, link a tracker work item (★ marks items related to the project's default), re-assign the project, or set a custom stop time
- **Right-click a project row** — add/manage time entries, update the project (rename, default Git-ID), or disable it
- **Right-click a customer header** — update the customer, add a project, or disable the customer
- **Quick-adds** — a dashed *Add customer* card sits at the end of the row; every customer card has an *＋ Add project* button
- **Edit Order** — drag rows to reorder projects (a light line shows where the drop lands), use the arrows for single steps, or hit the **sort** button on a card to order that customer's projects by the last 60 days of logged time; **Save Order** persists
- **Timers left running** — a timer running longer than your limit (*Warn after (h)* in *Settings → Data → Time & billing defaults*: 9 hours to start with, 0 = off) turns its nav pill red and warns once, until you dismiss it; a timer still running after midnight gets its own *running since yesterday* warning. Checked every minute, on every page
- **Your time zone** — "today", the Day/Week/Month spans and the day a new entry belongs to follow the zone in *Settings → Data → Time zone* (Europe/Stockholm to start with). When the browser is in another zone, WorkTimer offers to switch; changing the zone never moves existing entries

---

## Board & Hierarchy

A Kanban view of the connected trackers' work items, from WorkTimer's copy of them.

- **Customer tabs** switch between connected customers — a customer with several tracker projects gets one tab per project (*Acme · Mobile*), each with that project's items and board columns; type chips follow the project's own levels, tasks included (Azure reads them per project: Epic/Feature/User Story/Task on Agile, Epic/Issue/Task on Basic, Scrum, CMMI or a custom process; Jira: Epic/Story/Sub-task)
- **Combined** — the checkbox on the Board puts every customer and project on one board, and stays as you left it. Its columns are *To do* and *In progress*, the states every process shares (the Done zone holds every board's finished items); each card's header shows its customer's colour and name — with the project, where the customer has several — and its type. The chips are levels, so one chip shows that level for every customer at once: *Epics*, *Features*…, *Working items* (each project's own: User Story, Issue, Product Backlog Item or Requirement; Story on Jira) and *Tasks*. A card dropped in a column, or on *Done*, gets the first state of that kind in its own project's process (in *In progress*: *Active* on Agile, *Doing* on Basic); a process without one leaves the card where it was, with a warning. The customer tabs hide while it's ticked
- **Drag a card** between columns to move it (Azure: board column; Jira: a workflow status transition)
- **Tasks** have no board in Azure DevOps: the *Task* chip shows every task with its states as the columns, and dragging a task changes its state
- **Children under a card** — a card with open children shows a count line (*▸ 3 Tasks*, *▸ 4 Stories*); click it to list them, and click a child to open it. The small **＋** on a card adds a child one level down (Epic → Feature → User Story → Task) under it
- **Click a card** to open the full dialog — description (markdown editor + preview), state/assignee/priority, comments, image insert/paste, and an *Open in tracker* link
- **Create branch** (Azure DevOps) — the branch button in the card dialog creates a git branch in Azure Repos from a source branch's tip and links it to the work item (its Development area); repo, name and source are editable, with a `story/123-title` style suggestion prefilled. The naming is configurable per tracker/type (see Settings), and the add form has an **Auto-create git branch** switch — turning it on reveals the branch-name template and a base-branch dropdown (repo default preselected), and the branch is made right after the item
- **Search** filters by title, assignee, state, column, id, description and the parent chain; *Incl. done* extends to closed items
- **＋** adds a work item with the current customer/type preset
- The **Hierarchy** toggle renders the same data as a tree, coloured by board column, with story-progress rollups and a Focus selector; ＋ pre-parents under the focused node. A story's tasks fold into one *3 tasks ▸* node that opens on click; *＋ task* adds one under the story
- **Open and done** follow each state's category in the tracker, not its name: an item is open while it's not started or in progress (never *Resolved*) — what the stop dialog and the work-item pickers offer — and closed once completed or removed

---

## Reports

A visual analytics dashboard for your tracked time.

- **Filters** — pick customers (one, several, or all) and a period (Day / Week / Month / Year / Custom)
- **Stat tiles** — hours, billable amount and target utilisation for the selection
- **Charts** — daily hours trend, hours by project, hours by customer, and top work items, coloured by each customer's colour
- **Billing rounding** — round the billable tiles/CSV up to an increment, applied *per entry*, *per work item*, *per project* or on the *grand total*; display-only, never written to the database (the default increment comes from *Settings → Data*)
- **CSV export** — download the current selection for invoicing or further analysis
- **Export** — a month's customers and projects, all ticked: **Excel** gives one workbook with every entry and a totals sheet per customer and project; **PDF** gives one file per customer to send them (totals per project and the entries — no bonus, invoice number or VAT), several as one zip. Totals stay in each customer's own currency

---

## Managing data (Data Input dialogs)

Each dialog has operation tabs (Add / Update / Disable / Re-enable — Delete for trackers) and closes on a successful save.

### Customers
- **Add** — name, wage, optional tracker link
- **Update** — rename, link/unlink a tracker, pick the tracker project, expected work %, colour
- **Disable / Re-enable** — soft-archive without losing historical entries (disabled customers disappear from the board and pickers; their cached items return on re-enable)

### Trackers
A tracker is a connection (type + org/site + credentials) that customers link to — several customers can share one.
- **Add / Update** — fields follow the type: Azure DevOps takes org + PAT, Jira takes site / account email / API token; secret fields show *blank = unchanged*
- **Token expires** — optional date; when set, WorkTimer shows a sticky warning (once a day, from 30 days out, until you dismiss it) before the PAT / API token runs out, instead of sync silently failing
- **Test connection** — verifies the credentials immediately and lists the org's projects
- **Delete** — removes the tracker and detaches its customers

### Projects
- **Add** — link a project to a customer, optionally with a default work-item (Git) ID
- **Update / Disable / Re-enable** — rename, change the default ID, archive

### Bonuses
- **Add** — record a bonus percentage with a start date (defaults to 0 % when unset)

### Work items
Created from the Board/Hierarchy ＋ or the palette, for any level of the customer's tracker:
- Markdown descriptions with live preview and image insert/paste
- Parent pre-selection and per-level description templates (editable in *Settings → Trackers*)
- Per-tracker/per-type field defaults apply automatically (see Settings)

---

## Query Editor

A full SQL editor for custom data analysis.

- **Preset queries** — click a built-in query to load it instantly
- **Custom queries** — write SQL, save with a name, run later
- **Execute** — press **F5**, **ctrl+enter** or the Run button
- **Edit results** — click any row in the result table to open an edit dialog
- **Copy results** — disable edit mode to copy rows into memory (csv-format)
- **Syntax feedback** — the editor highlights errors before you run
- **Skins** — pick your own editor colour scheme under *Settings → Theme*

---

## Notepad

A markdown-based notebook with a VS Code-style sidebar.

- Notes are stored as `.md` files under `data-pg/notes/` (from source: `data/notes/`)
- Assign colors, icons, and groups from the right-click menu; a `/` in the group name nests sub-groups ("Customer/Project"), and collapsing a parent hides its subtree
- **Drag notes** to reorder — drop on another note to insert before it (adopting its group) or on a group header to move into that group; a light line previews the landing spot
- Click rendered content to switch to split editor + preview mode; press **Escape** to return
- Pin notes to keep them at the top

---

## Settings

Four tabs, matching the app's standard layout:

### Trackers
- **Synchronisation** — incremental/full sync buttons with last-sync times
- **Work-item form defaults** — prefills for State, Priority, Initial board column, Source and Contact person, per tracker **and per work-item type** ("All types" as the base, a specific type overriding it per field); plus the **Branch name template** (`{{type}}`, `{{id}}`, `{{title}}` — e.g. `feat/{{id}}-{{title}}`) used by branch creation
- **Description templates** — edit the markdown scaffold preloaded into a new work item's description, per level (Epic / Feature / User Story / …). Placeholders: `{{today}}` inserts the creation date; `{{source}}` and `{{contact_person}}` (alias `{{contact}}`) stay in sync with the form's dropdowns — the line carrying the placeholder is rewritten on change, so it can be moved or relabelled freely (keep some label text on it, e.g. `**Source:** {{source}}`)
- **Contacts** — per-customer contacts and assignees used in the work-item forms. The **cloud button** on Assignees fetches the project's members from the tracker (tick whom to import); a **Default Assignee** can be picked per customer

### Tags
Define tags used to categorise work items — icon + colour per tag, add/edit/delete in the table.

### Theme
- **Theme colours** — customise the app colour scheme (Quasar + Tailwind token pairs). Press **Save Theme**, then reload (**Ctrl + R**) to apply
- **Query editor skin** — your personal colour scheme for the SQL editor, with a live preview; saved per user

### Data
- **Backup** — list of recent backups, *Backup now*, and a browser download
- **Import** — a 5.x zip or database, or a WorkTimer backup
- **Time zone** — the zone your dates follow
- **Time & billing defaults** — rounding / target settings used by Reports, and *Warn after (h)*, the long-timer limit
- **About** — version and update status, plus **Report a bug** / **Request a feature** buttons that open a prefilled GitHub issue (app version and run mode filled in; also available from the command palette)

---

## Log

Real-time view of all application events.

- Colour-coded by level: Info (white), Warning (yellow), Error (red)
- Each entry shows timestamp, level, source engine, and message
- **Logs are in-memory only** — they reset on restart and are not saved to disk

---

## Tracker integration

WorkTimer speaks to **Azure DevOps** and **Jira Cloud** through per-tracker connections; different customers can use different trackers side by side.

1. *Data Input → Trackers → Add*:
   - **Azure DevOps** — org name (e.g. `my-org`, not the full URL) + a PAT with *Work Items: Read, Write, Manage* scope (add *Code: Read & Write* if you want to create branches from work items)
   - **Jira** — the site (`yoursite.atlassian.net`), your Atlassian account email, and an API token (create one at *id.atlassian.com → Security → API tokens*)
2. Hit **Test connection** — it should list the org's projects
3. *Data Input → Customers → Update* — link the customer to the tracker and pick its project
4. Sync starts automatically; the Board appears in the nav bar

What works on both trackers: board + hierarchy, search, create/update/move work items, comments, image attachments, time-entry linking and comment write-back. Jira specifics: board moves are workflow transitions, status *is* the board column, and markdown converts to native Jira formatting (headings, lists, tables, checkboxes, code, images) in both directions.

**Credentials are encrypted at rest** with a key stored at `data-pg/.pat_key` (from source: `data/.pat_key`). The key is deliberately excluded from backups — a backup restored on another machine needs the tokens re-entered.

Sync schedule (background):
- **Incremental** — every hour
- **Full** — daily at 2 AM (or trigger either manually from Settings → Trackers)

---

## Docker deployment

Needs Docker (e.g. Docker Desktop). The image builds locally from the cloned
repo — no registry involved:

```powershell
# Once, before the first start: the app's data folder (on Linux, unless
# you are uid 1000: sudo install -d -o 1000 -g 1000 data-pg)
mkdir data-pg

# First start, and after every `git pull` (build + run detached)
docker compose up -d --build

# View live logs
docker compose logs -f

# Stop
docker compose down
```

Your data persists across restarts and rebuilds: the database in the
Docker volume `pgdata`, the token key, notes, settings and your own backups
in `data-pg/`, and a daily backup of the database and those files (not the
token key) in `backups-pg/`. (`docker compose down -v` would delete the
volume, and with it the database.)

**Updating an install from before 6.4.0** (5.x, or 6.x on SQLite): copy its
data out first, then start with `docker compose up -d --build --remove-orphans`
— the old `worktimer` container would otherwise keep port 8080 — and import
the data under *Settings → Data → Import*. The steps are in the 6.4.0 entry of
the [changelog](CHANGELOG.md).

By default the container is only reachable from the machine running it
(`http://localhost:8080`). WorkTimer has no login, so network access is an
explicit opt-in: set `HOST=0.0.0.0` in `.env` and run `docker compose up -d`
to reach it from other devices on your network. Anyone on that network can
then read your data and tracker credentials.

---

## Troubleshooting

**App won't start**
- `docker compose logs worktimer-pg` says why: a data folder it can't write names the folder and the `chown` that fixes it
- From source: set `DATABASE_URL` (see [From source](#install-and-start)), and verify Python 3.11+ is installed
- Check port 8080 is not used by another process

**Tracker items not appearing**
- Use **Test connection** on the tracker to verify the credentials
- Azure: the PAT needs *Work Items: Read/Write/Manage* scope and the org field is the org name only
- Jira: the API token pairs with your account email; the project field is the project key
- Check the Log page for specific error messages

**Sync data is stale**
- Run a Full Sync from Settings → Trackers (or Ctrl+K → "Sync trackers")

**Tokens unreadable after restoring a backup**
- Expected: the encryption key (`.pat_key` in `data-pg/`) never travels with backups — re-enter the credentials on the trackers

**UI not updating**
- Hard-refresh the browser: **Ctrl + Shift + R** (F5 is reserved by the app)
- Check the Log page for errors

**Database errors**
- `docker compose ps` shows whether `postgres` is up and `worktimer-pg` healthy
- Check the Log page for SQL error details
