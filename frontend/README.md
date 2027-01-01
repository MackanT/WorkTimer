# WorkTimer's new front end

React 19, TypeScript, Vite, Fluent UI v9, TanStack Query and react-router, over the typed API at
`/api` in the same FastAPI app. The pages move here one at a time and are tried at `/next/...`
while NiceGUI keeps serving the rest. The app serves `/api` and `/next` only with the switch on,
`WORKTIMER_NEXT_UI=1`; without it neither exists. The owner's specs (`new-frontend/decisions.md`,
`next-ui-build-<n>/spec.md`) hold the decisions.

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

A request that answers a file goes through `api.file`:
`api.file.post("/api/exports/excel", { body })` answers `{name, blob}`, and `saveFile(file)`
downloads it under that name. The name is Content-Disposition's `filename*` first (UTF-8,
percent-encoded, so "Łódź" stays as written), else its `filename`. Only a path whose answer is
`application/octet-stream` type-checks there; an error answer is JSON and becomes an `ApiError`,
as any other.

## The pages

Each page is a chunk of its own (`lazy` in `App.tsx`), loaded when it is first shown, inside the
shell (`src/shell/Shell.tsx`: the rail, or the top bar on a phone). The Time Tracker is
`pages/TimePage.tsx` with its parts in `src/time/`, at `/next/time`; the Board is
`pages/BoardPage.tsx` with its parts in `src/board/`, at `/next/board`; Reports is
`pages/ReportsPage.tsx` with its parts in `src/reports/`, at `/next/reports`; Settings is
`pages/SettingsPage.tsx` with its sections in `src/settings/`, at `/next/settings`.

The rail's entries (`NAV` in `src/shell/nav.ts`) are config_ui.yml's navigation without Data
Input, Log and Documentation, which only NiceGUI's nav has: the Time Tracker's forms cover Data
Input, and Settings holds the Log and the docs. The Time Tracker, the Board, Reports and Settings
are routes in the app; every other entry loads its NiceGUI page. tests/test_api_shell.py compares
the rail with config_ui.yml.

**The Board** is one page with two views, which follow the address: `/next/board`, the columns
(`Columns.tsx`, with `Card.tsx` and the Done zone, `DoneZone.tsx`; at a phone's width one column
at a time, chosen by its chip), and `/next/board/hierarchy`, the tree (`HierarchyView.tsx`), with
the Board / Hierarchy toggle between them; any other path under `/next/board` does not exist.
`useBoard.ts` holds the page's state: the tabs and the trackers' state from `GET /api/board`, the
filters the toolbar (`BoardToolbar.tsx`) sets and both views read (`types.ts`), the sync line and
Sync now. The search and Incl. done run on the server, so the views send them (`GET
/api/board/items`, `GET /api/board/tree`). The tab, Combined, the level, Incl. done and the view
are remembered per browser and user, under `localStorage` `worktimer.board.<name>.<user_key>`
(`prefs.ts`); a remembered tab that is gone falls back to the first. `labels.ts` holds the
priorities' names and dots and the trackers' names, which the cards and the update drawer share
(a component file exports no objects, and the drawer, loaded with the entry, does not bring the
cards along).

- **The sync check:** the page asks `GET /api/tracker/sync` (Settings › Trackers' query key)
  every 30 s, and every 5 s while a sync runs or the trackers connect or could not connect. It
  loads the board again when `last_sync`, `last_full_sync` or the state changed, whichever app
  synced, and when the browser tab is shown again. Until the trackers are ready it says
  "Connecting to your trackers…", the first sync's "Syncing…", that there is no board, or "Could
  not connect to your trackers. …" with Try again (`useTryAgain`): `POST /api/tracker/connect`
  ends the server's 60 s pause after the start that did not connect and starts the trackers at
  once, and its answer, the status (`connecting`), becomes the sync check's, with the checks in
  flight cancelled; from there the page follows it to the board, or to the message again.
  Settings › Trackers' Try again does the same.
- **The query keys** are `boardKeys.ts`'s: the board's data (tabs, items, trees) under
  `BOARD_KEY`, which a sync, a move or an Update loads again (`invalidateBoard`), and an item's
  detail and comments under `WORK_ITEM_KEY`, outside it, so a refetch never reloads a drawer being
  edited.
- **A move** (`useMove.ts`: drag and drop with @dnd-kit, a long-press on touch, the keyboard, or
  the ⋮ menu's Move to…) shows at once and is sent to `POST
  /api/work-items/{customer_id}/{item_id}/move`; a refusal puts the card back with the tracker's
  message. The answer is a `MovedCard`, the card as WorkTimer's copy has it, whose `note`, when
  the tracker moved it but the copy did not take the whole move (not written, or the state
  without its board column), is a warning toast in place of the moved one. The Unassigned column
  (`UNASSIGNED_COLUMN` in `useMove.ts`, board_data's), which holds the cards without a column,
  takes no drops and is not in Move to…; its cards still move out of it.
- **The Done zone's** Recently completed (`DoneZone.tsx`) ends each row with when its item
  changed, the card's `changed` (WorkTimer's copy's changed date, in the user's zone): "Today,
  16:20", "Yesterday, 16:20", else the day, "21 Dec 2026"; nothing when it is null. The day
  and time are read from the text, never as a `Date` in the browser's zone, and today is the day
  in the user's zone (`/api/me`).
- **Adding** opens the add form (`forms/AddWorkItemForm.tsx`, under The forms) in the shell's
  `FormHost` with a new item's presets (`NewItem` in `Card.tsx`: the customer, one of its
  tracker projects, the type and the parent), through the views' `onAdd`. "Add work item" ends
  the title row while there is a board to show (`AddWorkItemButton` in `BoardToolbar.tsx`): the
  tab's customer, project and type; on the combined board no customer, unless every tab is one
  customer's. On the Hierarchy with an item focused it reads "Add under #<id>", the level below
  from that item's board's cards (`child_level`, `GET /api/board/items`), which
  `HierarchyView.tsx` hands the page through `onAddUnder`. A card's ＋ beside its ⋮, and "Add
  <type>" in the ⋮ menu, add on the level below the card's, the card the parent; the Hierarchy's
  "＋ Task" row sits where an item's tasks end (not on a Jira-like tree). None of them shows
  while the tab's tracker is not connected. After an add the form asks `GET /api/tracker/sync`
  at once, so the sync check follows the sync the add started and loads the board when it ends.
- A card's title, a child, a Done-popup row and a tree row open the item's update drawer
  (`forms/WorkItemForm.tsx`, under The forms). Items are named by customer + id everywhere: ids
  repeat across customers.

**Reports** shows one range and choice of customers: the toolbar (`ReportToolbar.tsx`: the
customers, Day to Custom with ‹ › to step a period, CSV and Export), six tiles (`Tiles.tsx`), the
breakdown table (`Breakdown.tsx`) and the charts (`ChartsSection.tsx`). `useReport.ts` holds the
page's state and asks `GET /api/reports`, which works the range out in the user's zone and counts
everything; the page only shows it. The customers chosen are remembered per browser and user, as ids
under `localStorage` `worktimer.reports.customers.<user_key>`; the period is not, and the page opens
on the current month. `format.ts` formats numbers as NiceGUI's Reports does, and works on the API's
`YYYY-MM-DD` days, never on a `Date` in the browser's zone. The table's sort and its CSV, built in
the browser, are `csv.ts`'s.

The charts are ECharts, in `src/reports/charts/`: `series.ts` works out what each one draws from
the report (pure functions), `HoursOverTime.tsx`, `CumulativeChart.tsx` and `BarChart.tsx` turn
that into ECharts options, and `EChart.tsx` draws one, in SVG, with the theme's inks and an HTML
legend. `EChart.tsx` imports ECharts from `echarts/core` and registers only the charts and
components the page uses, so a new kind of chart or component is registered there. Only the
Reports page's chunk imports it, and `vite.config.ts` puts `echarts` and `zrender` in chunks of
their own: `/next/time` never loads them (`reports-charts.spec.ts` checks).

**Settings** is a list of seven sections and the open one: General, Trackers, Work items, Tags,
Data, Log and Help (`SECTIONS` in `SettingsPage.tsx`). Its routes are `/next/settings` (General),
`/next/settings/<section>` and `/next/settings/help/<doc>`; a section it does not have shows "This
page does not exist.". On a desktop the list, 210 px, has each section's name, beside the open
section under its title and description. At phone width (`usePhoneLayout`) `/next/settings` is
the list alone, in 64 px rows with each name and description, and a section has "‹ Settings" back
to it. Each section is a lazy chunk of its own (`lazy()` in `SettingsPage.tsx`), so what one
section needs loads with it alone.

- **General** (`GeneralSection.tsx`) reads `GET /api/settings/general`. The time zone and the
  accent are saved the moment they are picked (`PUT /api/settings/timezone`, `/accent`), the
  three time settings with Save (`PUT /api/settings/time`). Each write answers the general
  settings, which go into `/api/me`'s cache too (the zone, Warn after, the accent); a zone or
  time save also refreshes the other queries, so every page follows at once. Behind them are
  `src/time_settings.py` and `src/appearance.py` (CLAUDE.md).
- **Trackers** (`TrackersSection.tsx`) shows the tracker list's rows in a card: `TrackerRows`,
  from `TrackersList.tsx`, one component in both places. A row, or Add tracker, opens the tracker
  drawer in the shell's `FormHost` with no back arrow. `GET /api/tracker/sync` is the sync's
  status, asked every 2 s while a sync runs or the trackers connect; `POST /api/tracker/sync`
  (`{full}`) answers 202 at once, and the outcome of the sync started here is a toast.
- **Work items** (`WorkItemsSection.tsx`) lays out three cards, one under another at every width,
  each its own file with its own test, over `/api/settings/work-items/…`
  (src/api/routes_work_item_settings.py). Behind it is src/work_item_settings.py, which NiceGUI's
  Settings saves through too: each change reads the file fresh and changes one entry (CLAUDE.md),
  so both apps, and two tabs, show the same.
  - **Form defaults** (`FormDefaultsCard.tsx`): Tracker and Work item type ("All types", then the
    tracker's types), then what a new item of that type starts with: State ("Status" where the
    tracker's status is its board column, as on Jira, as the add form says it), Priority, Initial
    board column (hidden on Jira, and where the type has no columns unless one is stored), Source,
    Contact person and Branch name template (trackers with branches). Save defaults sends only the
    fields changed, so the entry's other fields keep what the file has, another tab's save of them
    included; Undo changes puts the stored ones back, and another tracker or type drops the edits.
    While the trackers connect it asks again every 2 s.
  - **Description templates** (`TemplatesCard.tsx`): Level, a monospace text box and the
    placeholders it fills in. An edit is kept per level while another shows ("<level> (not
    saved)"); Save template saves the shown level only, and Reset to the shipped one asks first.
  - **Contacts and assignees** (`ContactsCard.tsx`): Customer (those linked to a tracker), the
    Contacts and Assignees as chips with ✕ and an input with Add, and Default assignee, saved
    when chosen; removing the default assignee leaves none. Fetch members
    (`FetchMembersDialog.tsx`, `GET …/contacts/members`) lists the tracker's people with ticks,
    those already added ticked and locked, and Import selected adds the ticked ones. No Add
    customer, Delete customer or Reset contacts: those stay NiceGUI's.
- **Tags** (`TagsSection.tsx`, with `TagDrawer.tsx`) lists the user's tags by name, case aside (a
  table; at phone width a list), over `/api/settings/tags` and the same module. Add tag and a
  tag's Edit open the tag drawer (440 px): Name (unique, case aside, and without ";", which Azure
  DevOps separates tags with), Icon (the fixed set of `shell/tagIcons.ts`), Colour (the customer
  form's swatches and a custom colour) and a live preview of the add form's chip. An edit sends
  the icon and colour only when changed, so a stored value the API would not take back stays.
  Delete and Reset to the shipped tags ask first. `tagIcons.ts` maps each Material icon name a
  tag is saved with, as NiceGUI shows it, to the app's line icon (`shell/icons.tsx`); any other
  name shows as the plain tag and is kept until another icon is picked.
- **Data** (`DataSection.tsx`) lays out three cards, one under another at every width, each its
  own file with its own test and e2e spec. They share their lists' query keys through
  `dataKeys.ts` (`BACKUPS_KEY`, `EARLIER_IMPORTS_KEY`, both under `DATA_KEY`), so one card
  refreshes another's list without importing it. Behind them is `/api/data`
  (src/api/routes_data.py, CLAUDE.md).
  - **Backups** (`BackupsCard.tsx`): Back up now (`POST /api/data/backups`) and the user's
    backups (`GET /api/data/backups`: newest first, at most 10), each with its date in the user's
    zone as the API gives it, its tag as a chip (Before import, Before restore), its file name and
    size, a download (a plain link to `GET /api/data/backups/{name}`) and Restore. Restore is a
    small alert dialog that closes only with Cancel or Restore: the preview (`GET
    .../{name}/restore`: the account now beside the backup, its running timers, its notes and
    problems), then `POST .../{name}/restore`, which saves a "Before restore" backup first.
  - **Import an account** (`ImportCard.tsx`): Choose a file… posts it as multipart to `POST
    /api/data/import` (a file over 95 MB is refused in the page, unsent), which keeps it in the
    user's upload slot and answers the preview: the file beside the account now, the notes and
    settings files a zip brings, its notes and problems. "Replace everything in this account",
    only on an account with data and for a file without problems, enables Import (`POST
    /api/data/import/confirm`), which answers each customer's numbers before and after; Cancel
    is `DELETE /api/data/import`. 30 minutes after the preview the card starts over with "The
    file has expired: choose it again.".
  - **Import time from Excel** (`ExcelImportCard.tsx`): the paste is checked on the server each
    time (`POST /api/data/paste/check`, then `.../paste/import`), the page sending the text, the
    header and the columns, never entries of its own; the earlier imports are `GET
    /api/data/paste/imports`, each with Undo (`POST .../paste/imports/{batch}/undo`) behind a
    small alert dialog. "How it works" opens Help › Excel import.

  At a phone's width the cards' tables keep their min-widths and scroll sideways inside their
  card, and the dialogs fit the screen.
- **Log** (`LogSection.tsx`, its pure functions in `logLines.ts`) asks `GET /api/log?after=<seq>`
  at once, then every 3 s while the section is shown, not paused and the browser tab visible. An
  answer whose `last` is below `after` comes from a server that restarted: the page starts again
  from 0. It keeps at most 2,000 lines, as the server does, shows them newest first, and filters
  them by level, source and text. Download builds `worktimer_log_<YYYY-MM-DD>_<HHMM>.txt` in the
  browser, on the user's clock; Clear empties the view only.
- **Help** (`HelpSection.tsx`, with `markdown.ts`) has About, from `GET /api/help/about` and, for
  the owner, `/api/update` (`checked: false` reads "Update check unavailable"), and the five docs,
  from `GET /api/help/docs` and `/api/help/docs/{key}`. They are rendered with `react-markdown`
  and `remark-gfm`, raw HTML dropped. A doc's `#` is an h3 under the section's h2, each deeper
  heading one level more, h6 at most (`headingLevel`). Headings get GitHub's ids (`githubSlug`,
  `remarkHeadingIds`), so the docs' `#…` links, written for GitHub, land on their heading.
  NiceGUI's Documentation gives markdown2's ids, which differ from GitHub's for a few headings
  ("Board & Hierarchy" among them): tests/test_info_docs.py fails a `#…` link to one of those.
  `docLink` decides where a link goes: `#…` scrolls to its heading, `/settings?tab=data` and
  `/info?tab=excel_import` stay in the app (Data, and the Excel import's doc), any other `/…` link
  loads that NiceGUI page, and `http…` opens a new tab.

`react-markdown`, `remark-gfm` and the packages they bring are a chunk of their own, the
`markdown` group in `vite.config.ts` (`MARKDOWN_PACKAGES`), drawn through `shell/Markdown.tsx`,
which Help, the description's Preview (`forms/DescriptionField.tsx`, in the add form and the
update drawer) and the update drawer's comments import (the last two lazily):
`settings-help.spec.ts` checks the Time Tracker never loads it. A package they come to depend on
must be added to that list, else it lands in `vendor`, which every page loads. `Markdown.tsx`
draws a tracker's own image, an https URL with Azure DevOps' `/_apis/wit/attachments/` or Jira's
`/rest/api/3/attachment/` in it, from the app's proxy, `/api/work-item-images/attachment?url=`,
which fetches it through the user's own connection: the browser has no tracker token.

## The accent

The user picks one of seven accents in Settings › General: amber (the default), orange, rose,
violet, sky, teal and lime (`ACCENTS` in `theme.ts`; the keys are `src/appearance.py`'s `Accent`,
which the API's types carry). Each is a 16-step `BrandVariants` ramp with its colour at step 100,
and `themeFor(accent)` builds the app's theme on it, one theme object per accent. `App.tsx`'s
`FluentProvider` takes the accent from `/api/me`. While that loads, it takes the one this browser
showed last (`localStorage` `worktimer.accent`), else amber, so a page load does not flash amber.
A pick saves at once and puts the answer into `/api/me`'s cache, so the whole app changes colour.

The accent colours buttons, selected states, focus rings, links, the rail's selected marker and the
pages' heading icons. Components take it from Fluent's brand tokens (`tokens.colorBrandBackground`,
`tokens.colorBrandForeground1`, …), never by importing `AMBER`. `AMBER` and the `amber` ramp stay
amber whatever the accent, for the status colours: the token warning, a token's expiry in the
tracker list and the rate forms' repricing notes. Customer colours and chart series never follow
the accent; their fallback stays amber. `theme.test.ts` checks every accent's contrast in every
state, rest, hover, pressed and selected, each at least 4.5 : 1: dark text (`#0f172a`) on its
button colour, a ticked box's tick and a switch's thumb on the accent, and its link, brand text
and focus ring colours on the three slate grounds (cards, the page, the rail). A ramp's 90 is the
primary button's hover (and Fluent's pressed links, ticked boxes and brand icons), its 80 the
button's press; where Tailwind's colour falls short there (rose, violet, sky), that step is lifted
toward the ramp's 100 just enough, Tailwind's own colour named beside it in `theme.ts`.

## The forms

The forms live in `src/forms/`, one per item, Add and Update sharing one: `ProjectForm`,
`CustomerForm` (with `RateSection` and `TrackerFields`), `EntryForm` (Add time entry, and Edit
from Manage entries), `PastStartForm` (Start from past time), `EntriesList` (Manage entries),
`TrackersList` (the Trackers drawer's list; its rows, `TrackerRows`, are Settings › Trackers' list
too), `TrackerForm` (Add tracker and Update tracker), `BonusForm` (the Bonus drawer),
`ExportForm` (the Export drawer, from Reports), `WorkItemForm` (a work item's update drawer,
from the Board, with `WorkItemComments` and `BranchDialog`) and `AddWorkItemForm` (the add form,
from the Board), the last two sharing `DescriptionField`.

- **The drawer**, `FormDrawer.tsx`, wraps Fluent's `OverlayDrawer` from the right: 440 px, 480 px
  for the customer form, Manage entries and the Trackers list, 640 px for the update drawer and the
  add form, full screen on a phone, the page dimmed and not clickable behind it. It opens with the
  cursor in the body's first field, so a name can be typed at once, except at phone width, where the
  focus stays on the drawer's back arrow or ✕, so the keyboard stays down. Each form draws its own:
  a header (title, a sub-line with the customer's dot, a back arrow when it was opened from another
  form), a body that scrolls and a footer with the form's buttons. A question the form asks takes
  the footer's place, under a line in the accent, so nothing stacks; closing with changes asks
  "Discard your changes?" there (the update drawer, in its own words: "Discard unsaved changes?").
  Notifications stay readable while it is open: a modal's focus manager, Tabster, marks every other
  child of the body `aria-hidden`, so the shell's Toaster renders into a body-level element of its
  own marked `data-tabster-never-hide` (Fluent's never-hidden attribute), above the drawers
  (z-index), and its toasts and live region are read out. A component test that opens a Fluent
  dialog or drawer renders a `<Toaster />` beside it, as the shell does (`DoneZone.test.tsx`):
  Tabster lives while one of its users is on the page, and with the dialog as the only one, closing
  it left the rest of the page `aria-hidden`.
- **The host**, `FormHost.tsx`, holds the one open form and the item it is for. The shell holds it
  around every page, so any page, and the shell's token warning, opens forms there. A page reaches
  it through `FormOpener`, a render prop, `<FormOpener>{(openForm) => …}</FormOpener>` (the lint
  rule forbids exporting a hook from a `.tsx`), and passes `openForm` down: the Time Tracker as
  `onOpenForm`, handing its `FormOpener` the span and days its cards show (Manage entries' range).
  The open form goes when another page is shown or the tab is signed out; a page that refreshes
  keeps it. `openForm` takes a `FormRequest` by kind (`openForm({ kind: "project", customer })`),
  and opening one form closes any other; `{ back: true }` gives the new form a back arrow to the one
  it came from (Manage entries' Edit and Add time entry, a tracker form opened from the Trackers
  list). `back` can also name the form to return to: the customer form hands itself over that way
  with what was typed into it (`kept`), when its Tracker section opens "Manage trackers" (or "Add a
  tracker", with no trackers), so its back arrow shows its unsaved edits again, and a tracker added
  from there comes back picked for the customer, not yet saved: only when the customer form had no
  tracker picked, else the picked one, its projects and the form's edits stay as they were.
- **Where forms open:** the menus, `src/time/menus.tsx` (`ProjectMenu` and `CustomerMenu`, Fluent
  `Menu`s behind a ⋮ button named "<name> menu"); a card's Add project and the Add customer card;
  the customer form's Tracker section; the toolbar's "10 %" button beside the Bonus switch
  ("Bonus <percent>: change it"), which opens the Bonus drawer; Reports' Export, which opens the
  Export drawer; Settings › Trackers' rows and Add tracker; the token warning's Update tracker;
  the Board's card titles, children, Done-popup rows and tree rows, which open the update
  drawer (`{ kind: "workItem", customerId, id }`); and the Board's ways to add (under The
  pages), which open the add form (`{ kind: "addWorkItem", customerId?, project?, type?, parent?
  }`). Disable is no form but a small Fluent `Dialog`, `DisableDialog.tsx`, as is the stop
  dialog, and so are Create branch (`BranchDialog.tsx`, over the update drawer) and Settings ›
  Work items' Fetch members. Settings › Tags holds its own tag drawer (`TagDrawer.tsx`, a
  `FormDrawer`), outside `FormHost`.
- **The Export drawer**, `ExportForm.tsx`: a month's customers and projects to tick
  (`GET /api/exports/tree`), then Excel or PDF (`POST /api/exports/excel` and `/pdf`), which
  download through `api.file.post` and `saveFile` under the API's name, the drawer staying open.
  It starts as the page stands: the month it shows, with the page's customers ticked (all when
  none is chosen), else last month, all ticked. It writes nothing, so it has no request id; a
  refusal or failure shows the API's message in the drawer, and nothing downloads.
- **The update drawer**, `WorkItemForm.tsx`: a work item from `GET
  /api/work-items/{customer_id}/{item_id}`, loaded anew at each opening, and while it is open only
  after Update was refused (409); its fields by tracker (Azure's State, Board column, Assigned To
  with Unassigned and Priority; Jira's Status in place of State and Board column; the task level's
  State); the description (`DescriptionField.tsx`, below); and the comments
  (`WorkItemComments.tsx`), posted at once with Send, apart from Update. For an item whose tracker
  makes git branches (the detail's `branches`: Azure DevOps, the Demo Webshop; never while not
  connected), "Create branch" opens `BranchDialog.tsx` over the drawer: "Create a branch for #<id>",
  Repository, Branch name (the suggested one) and Source branch (the repository's default first),
  from `GET …/branches` at each opening; Create (`POST …/branches`) makes it from the source
  branch's latest commit, links it and notifies "Branch <name> made in <repo>"; a refusal stays in
  the dialog. Esc closes only the dialog. Update PATCHes only the fields changed, `""` for
  Unassigned or an emptied description. A comment typed but not sent counts as an unsaved change,
  and an Update leaves the drawer open with it. A refusal may come after some fields saved ("Saved
  Priority, but #107 was not moved to Active: …"), so the drawer keeps the message and loads the
  item and the board again, Update disabled meanwhile: what saved then matches the detail and no
  longer counts as changed, the refused field still does ("Update sends only: Board column."), and
  the next Update sends only that. With the tracker not connected it opens read-only.
- **The add form**, `AddWorkItemForm.tsx`: a new work item on the customer's own tracker. `GET
  /api/work-items/new` answers the customers (every enabled one whose tracker is connected), and
  with a customer its choices for a tracker project and a type, asked anew whenever one of the
  three changes and at each opening (`gcTime: 0`). Its header reads "NEW WORK ITEM · <TYPE>"
  with the customer's badge. The fields: Customer ("Pick a customer" unless preset), Tracker
  project (for a customer with several), Work item type, Title (required), Parent (for a type
  that takes one), Assigned To (the assignees or any name, preset with the default assignee;
  empty is Unassigned), State ("Status" where the status is the board column: Jira), Priority
  (2 at first), Initial board column (Azure's, not on the task level; "Not set" at first),
  Source and Contact person (the working level), the tags as chips (`shell/tagIcons.ts`; a click
  counts as a change), "Create a git branch too" (a tracker with branches whose project has a
  repository: Branch name, from the form defaults' template or `{{type}}/{{id}}-{{title}}`, and
  Base branch) and the description, which starts as the level's template and follows the type
  until typed into. The form defaults apply when the customer or the type changes, as NiceGUI's
  `_apply_tracker_defaults`, and the template's Source and Contact person lines follow those
  fields (`workItemTemplate.ts`, a port of NiceGUI's `sync_template_text` with its own tests).
  Add, enabled once a customer, a type and a title are given, POSTs `/api/work-items` (null for
  what is empty) and then closes the drawer: "Added #<id>: <title>", "Branch <name> made in
  <repo>" from the answer's `branch`, and a warning toast for each step that failed once the
  item existed. A refusal (409, 422) keeps the drawer open with the message. Closing with
  changes asks "Discard unsaved changes?".
- **The description**, `DescriptionField.tsx`, in both work-item drawers: Write (a monospace text
  box) and Preview (`shell/Markdown.tsx`, loaded when first shown); it may be empty. "Insert
  image" beside the tabs, and an image pasted into Write (a paste that also carries text pastes
  the text), go to `POST /api/work-item-images` (`uploadImage.ts`: the image as the body, over
  10 MB refused unsent; staged on a Jira add, whose issue does not exist yet) and into the text
  as `![image](<url>)` on its own line at the cursor. The form's save waits while an image
  uploads (`onUploadingChange`). No Insert image for a tracker without attachments (`images:
  null`), and "Pick a customer first" before a customer is chosen.
- **Enable again:** Add customer lists the disabled customers under the form, and Add project
  the customer's disabled projects, each with Enable; the customer menu has "Enable a project
  (N)", which unfolds them inside the menu, one click each. Disable's confirmation points there.
- **Tokens:** a tracker's token goes to the API only to be stored. `GET /api/trackers` answers
  `has_token` and `token_expires`, never the token (Jira's account email, the part before the
  ":", is the one part of the credentials it gives), and on Update the tracker form's token
  field starts empty: left empty, the stored token stays.

Each form that saves sends a request id (`request_id`), so a retry after a network error is
counted once (apart from the update drawer, whose writes go to the tracker), and shows a refusal
(409, 422) in the form, which stays open. Times go to the API as the user's clock reads them, and
the defaults come from their zone (`/api/me`), never the browser's.

## The token warning

`src/time/TokenWarning.tsx`, as NiceGUI's shell warns: of the user's trackers, the one whose token
expires soonest within 30 days, or has expired, as a card at the bottom right (across the screen
on a phone), with Dismiss and Update tracker (its form). Amber within 30 days, red within 7 or
once expired: the levels of NiceGUI's `token_expiry_level` (`src/helpers.py`), which the
Trackers list shows too. It shows once a day per browser and user: `localStorage` keeps the
user's date, from their zone, under `worktimer.trackers.warned.<user_key>`, and Dismiss or Update
tracker set it. It is a fixed card in the shell, over every page, inside the shell's `FormHost`:
Update tracker opens the tracker's form on whichever page is shown. A signed-out tab shows none
(its banner says why).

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
Each spec's browser starts from a state the setup writes (`storageState`): the token warning
already shown today, so the seed's trackers, whose tokens expire soon, cover nothing; the
warning's own tests in `trackers.spec.ts` start without it.
The server is pytest's, `WORKTIMER_TEST_PG_URL` (its admin role), else the dev Postgres. The
app's data folder, settings and NiceGUI storage live in a temporary folder that goes with the
run; a failed test leaves its trace in `test-results/` and the report in `playwright-report/`
(`npx playwright show-report`).

| Spec | What it covers |
|---|---|
| `shell.spec.ts` | The rail's collapse remembered, its entries (config_ui.yml's navigation without Data Input, Log and Documentation) and where each leads (the Time Tracker, the Board, Reports and Settings in the app, the rest their NiceGUI pages), the owner's update badge, a 390 px phone: top bar, drawer, one column; every `/next` page's top bar with the menu, the app's mark (the rail's), the name and the timers in a row, nothing in it cut off |
| `time.spec.ts` | Each span's totals equal the API's, a custom range, Bonus per currency, each card's colour dot (none without a colour) |
| `timers.spec.ts` | Starting by ticking, ticking in the row and the rail, the stop dialog (move, own stop time, comment, Store to tracker on the Demo tracker, Delete, Cancel), a long timer: red and one warning |
| `projects.spec.ts` | Add project from a card's bottom and its menu, Update project (rename, clear the work item), a taken name refused, a disabled project's name enabled again, Add project's list of disabled projects and its Enable, the cursor in the first field, closing the drawer (Esc and a click beside it: at once, or "Discard your changes?" with a change), the drawer at phone width |
| `customers.spec.ts` | The Add customer card (colour, first rate), names that exist (refused, or Enable for a disabled one), Add customer's list of disabled customers and its Enable, Update customer (colour, tracker project, more tracker projects), Change rate's preview and the re-priced totals, ✕ on a rate change, the drawer at phone width with its Disabled customers, nothing cut off, and no field focused at phone width |
| `trackers.spec.ts` | The Trackers drawer from the customer form's Tracker section: a tracker added from Add customer comes back picked only when the form had no tracker picked (that an added tracker leaves a picked one alone is `CustomerForm.test.tsx`'s), the Demo tracker's Test connection and expiry date, Delete asking in the footer, the drawer at phone width, the tracker form at phone width (Add and Update, nothing cut off); the token warning (the seed's Jira tracker warns, Update tracker opens its form, after Dismiss a reload shows nothing, across the screen on a phone; on `/next/reports` too, its Update opening the form there) |
| `bonus.spec.ts` | The Bonus drawer from the toolbar's "10 %" button: Change bonus from a past day says what saving re-prices, asks first, and the cards' bonus follows; ✕ removes the change and the cards' bonus goes back; the drawer at phone width |
| `disable.spec.ts` | Disable project and customer: the confirmation (where it comes back), Cancel, only Close while a timer runs, the server's refusal of a timer the page did not know of, the dialog at phone width; "Enable a project (N)" in the card's ⋮, on a desktop and at phone width |
| `entries.spec.ts` | Add time entry (the card's hours follow, Store to tracker on the Demo tracker, an end before the start refused), Start from past time (an hour ago, the rail's time, the 2-minute check), Manage entries (edit, delete, the entry across midnight with both days), the entry form and Manage entries at phone width |
| `order.spec.ts` | Edit order: a card and a project moved and saved past a reload, Sort by use (60 days), Cancel, dragging with the keyboard and the mouse, the arrows at phone width with nothing to drag |
| `board.spec.ts` | The rail's Board opening `/next/board` in place, the Board / Hierarchy toggle changing the address and back, NiceGUI's *Board (new)* loading it, at phone width the menu's Board and the title row inside the screen |
| `board-toolbar.spec.ts` | The three tabs with their customers' dots and each tab's own type chips; Combined with the level chips, hiding the tabs; a search with Incl. done beside it only then; Sync now reading "Syncing…" until it ends, then notified and the board loaded again; a reload keeping the tab and Combined; at phone width the tabs scrolling sideways inside the screen |
| `board-columns.spec.ts` | Webshop's User Stories with Active split and its two Done-half stories marked "✓ Done", a card's parent, assignee, children and Open in Demo; the Helpdesk's statuses as its columns; the combined board's #101 under each customer; the Done zone's Recently completed, newest first, each row ending with when its item changed; at phone width one column at a time, chosen by its chip |
| `board-moves.spec.ts` | A Webshop card dragged to another column and moved back with Move to…; the refused User Story (#107) staying, with the tracker's message; the Helpdesk's In Review story to To Do with the keyboard, refused with the statuses it allows; a drop on the Done zone; at phone width a long-press drag onto a column's chip and Move to… back |
| `board-hierarchy.spec.ts` | Webshop's tree: rows under their parents in their columns' colours with the legend, an Epic closing and opening; N of M done; a story's tasks folding and unfolding; Focus on a Feature, and a tab change starting Focus anew; Closed adding the done and removed items; Helpdesk's tree with its Sub-tasks as rows; at phone width the tree inside the screen |
| `board-update.spec.ts` | The update drawer: a Done-half story keeping its Done half when only its priority changes; an assignee cleared with Unassigned; a description emptied, previewed and written again; the refused story (#107), whose priority saves while its column is refused, leaving only Board column to send; Esc with changes asking before Discard; Open in Demo's link to demo.invalid; the Helpdesk's Jira fields; a tree row opening its item; at phone width the drawer on the whole screen, its description box across it with Insert image beside the tabs |
| `board-add.spec.ts` | Adding work items: the Board's Add work item with the tab's customer, project and type; a card's ＋ and its ⋮ menu's Add Task, the card the parent; the Hierarchy's Add under #<id> on a focused Epic and its ＋ Task row where the item's tasks end; each new item showing once the add's sync has ended; the combined board's form with Customer to pick; a refused initial column, the item made with a warning; a Webshop task with two of the shipped tags and "Create a git branch too", the branch named in a toast with the new id; a Demo Helpdesk sub-task's pasted image, staged, then shown in its description after the sync, from the app's proxy; at phone width the add drawer opened by each way in (Add work item, a card's ＋, its ⋮ menu's Add Task) on the whole screen, nothing in it past the right edge (the fields, the tag chips, the description box, Add and Cancel), adding nothing |
| `board-branch.spec.ts` | Create branch on Webshop's #109: the repositories, the suggested name and the default branch; Create making it, "Branch <name> made in webshop", the drawer staying open; opened again, the new branch among the source branches and the same name refused with the tracker's words, Esc then closing only the dialog; at phone width the dialog inside the screen, Esc closing it and not the drawer, with a change in the drawer unsaved |
| `board-images.spec.ts` | The tracker's images: the Demo's seeded image in Webshop feature #112's Preview and in its comment, from the app's proxy and loaded; an image pasted and one chosen through Insert image, each going to the Webshop at once and into the text at the cursor, both shown in the Preview |
| `board-comments.spec.ts` | The drawer's comments: one posted at once, drawn as Markdown with its author and time, listed again when the drawer opens anew; a comment typed alone ("Comment not sent yet", Update disabled, Cancel asking); an Update with a comment typed saving the field and keeping the drawer open with it; at phone width the section inside the screen, and a typed comment asking before the drawer closes |
| `reports.spec.ts` | Reports from the rail, in place, on this month, in a chunk of its own; the customers chosen kept past a reload; ‹ › stepping the period, to the current one and no further; Custom's two dates, never past today; the breakdown sorted by its headers; CSV downloading the table as sorted, under the report's name; a 390 px phone: the tiles two by two, nothing wider than the screen |
| `reports-charts.spec.ts` | ECharts loaded with Reports, never with the Time Tracker; Hours over time and Cumulative vs target for this month (a column per day with time) and a custom 100 days (a column per week), a column's tooltip with each customer's hours; the three bar charts in the customers' colours, a click on a customer's bar showing only that customer; at phone width the charts inside the screen, the bar charts one under the other |
| `exports.spec.ts` | The Export drawer: from Month with one customer chosen, that month with that customer's projects ticked; from Week, last month, all ticked; Excel and PDF (one customer's PDF, several in a zip) downloading under the API's names, the drawer staying open; the drawer covering the screen at phone width |
| `settings.spec.ts` | Settings from the rail, in place, on General; each section from the list, in a chunk of its own; a section's address, and an unknown one that does not exist; Data's three cards in the mockup's order, one under another, at phone width too, each inside the screen; on a desktop the list's names alone in 40 px rows; at phone width the list alone in 64 px rows with each name and description, a section with "‹ Settings" back to it, nothing wider than the screen |
| `settings-general.spec.ts` | General: a time zone picked saved at once and the Time Tracker following it; a target of 0 saved and Reports showing No target; Warn after saved and a running timer past it warning at once; an accent picked kept past a reload, also before `/api/me` answers, with the rail's marker in it; at phone width the three cards inside the screen, the swatches wrapping |
| `settings-trackers.spec.ts` | Trackers: the list, a row opening its drawer and Add tracker an empty one, each closing back to the section, a tracker added showing in the list; Sync now and Full sync on the Demo tracker, each reading "Syncing…" or "Syncing everything…" while it runs, then a toast and its time updated; only those two cards, with no Work item settings card; the cards at phone width |
| `settings-work-items.spec.ts` | Work items: Form defaults on the first tracker and All types, a default saved kept past a reload and shown by NiceGUI's Settings, two tabs saving different fields of one entry both keeping theirs (a save sends only the fields it changed), a connected tracker's type offering its own columns, a Jira tracker saying Status for State, with neither Initial board column nor Branch name template; Description templates: a level's template saved kept past a reload, an edit not saved waiting on its level, Reset to the shipped one asking first; Contacts and assignees: a contact and an assignee added (Add and Enter), the assignee made the default, both kept past a reload, then removed, which clears the default; Fetch members listing the Demo's three people, the assignee already there ticked and locked, Import selected adding the ticked ones, which NiceGUI's Settings shows; at phone width each card and the dialog inside the screen, the fields and the text box the card's whole width |
| `settings-tags.spec.ts` | Tags: a tag added (a name another tag has, case aside, refused before it is sent), renamed and deleted (asked first), NiceGUI's Tags tab showing each change; Reset to the shipped tags asking, naming the five, then putting them back; at phone width the tags a list and the drawer the whole screen, nothing wider than it |
| `settings-log.spec.ts` | Log: the user's lines newest first, as `/api/log` answers them; a line an action logs arriving on top while the section is shown; Pause holding new lines back and Resume bringing them; Clear emptying the view while new lines keep coming; the level, source and search filters; Download named by now on the user's clock; at phone width a long message wrapping |
| `settings-help.spec.ts` | Help: About's version, the owner's update status (a newer version, or the check unavailable) and GitHub's pages in a new tab; each doc at its address, under its tab, its `#` an h3 under the section's h2; a Guide anchor scrolling to its heading, as an address with a hash does; the Guide's Excel import link landing on its doc, and that doc's link on Data; react-markdown loading with Help, never with the Time Tracker; at phone width every doc inside the screen, its tables and code scrolling sideways |
| `settings-data-backups.spec.ts` | Data › Backups: Back up now listing the new backup at the top; a row's download saving the file under its name; Restore of a backup taken in the test, after a change: its alert dialog with the account now beside the backup, the account's counts back, and a Before restore backup listed first; at phone width the table scrolling sideways inside its card, the dialog inside the screen |
| `settings-data-import.spec.ts` | Data › Import an account: a backup downloaded in the test, chosen through Choose a file…, previewed beside the account now and imported with Replace everything: each customer before and after, the toast, a Before import backup at the top of Backups; Cancel emptying the upload slot and the card starting over; at phone width both tables scrolling sideways inside the card |
| `settings-data-excel.spec.ts` | Data › Import time from Excel: rows pasted for two customers (the seed's Granvik Logistik and a new one), with their columns, preview and customers; the new one unticked, Import adding the other's entries, which the API then lists, and Earlier imports showing the import; Undo asking in its alert dialog, removing them, the row saying Undone; at phone width the preview and the customers grid scrolling sideways inside the card, the dialog inside the screen |
| `session.spec.ts` | An API call answered by Cloudflare Access's login page: the "Signed out — reload" banner |

The Board's specs share one Demo tracker in the app's memory, so a spec that moves or saves an
item puts it back, or uses an item no other spec reads. `board-moves.spec.ts` puts each item it
moved back in an afterEach (`POST …/move` to where the seed has it) and never moves #109 or #113,
whose Done half no move gives back; `board-update.spec.ts` puts each saved item back in a
`finally` through the API; `board-comments.spec.ts` posts on Webshop's #109, whose comments no
other spec reads, and changes Data Platform's #205's priority, put back in a `finally`. The Demo
tracker deletes nothing, so what `board-add.spec.ts` adds stays for the specs after it: its items
sit where no other spec looks (Data Platform items whose children no spec counts, done tasks under
Webshop's closed #110 and the Helpdesk's done #112), and its branch stays in the webshop
repository, as `board-branch.spec.ts`' `story/109-pay-by-invoice` does. `board-images.spec.ts`
never saves the images it inserts. The settings specs share one settings folder with the add
form, which reads the tags, contacts and defaults, so `settings-work-items.spec.ts` and
`settings-tags.spec.ts` put back what they change, through the API. No spec shows "Could not
connect to your trackers": the Demo tracker always connects (`BoardPage.test.tsx` covers it).

A keyboard drag (`board-moves.spec.ts`' `keyboardDragListens`, `order.spec.ts`'s row drag) presses
its first arrow only once the drag takes keys: @dnd-kit's KeyboardSensor adds its keydown
listener in a `setTimeout` after Space, so under load an arrow pressed at once was lost. The spec
waits for the announcement of the item over its own place, then for one timer of its own, which
runs after the sensor's; each key is pressed once, never twice into a move.

The seed (`scripts/seed_demo.py`, its docstring has the details) writes what these specs need:
eight customers, two disabled (Norrby Media and Kvarnby Tryck), and a disabled project on two
enabled ones (Acme Analytics' Training, Granvik Logistik's Fleet pilot); a colour on every
customer but Tallbacka Bygg; Granvik Logistik's rate in three periods; a bonus of 8 %, raised to
10 % 60 days ago; two customers on the Demo tracker: Demo Webshop, on Webshop with Data Platform
as its more tracker projects, and Demo Helpdesk, on the Jira-like Helpdesk, with one project
(Support portal), no time entries and the next free colour (violet), whose ids repeat the
Webshop's, so the Board has three tabs and the combined board two #101s; besides the Demo
tracker, with no expiry, two trackers on no customer, so the app never connects to them, with
placeholder tokens that expire 20 days (Company DevOps) and 5 days (Company Jira) after the day
it runs; and, whatever the day, three finished entries this week on Solberga Energi's Dashboards
and one there that crosses midnight, for Manage entries.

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
