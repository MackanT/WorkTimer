---

# WorkTimer

A modern web-based time tracking application with Azure DevOps and Jira integration. Track billable hours across customers and projects, create and move tracker work items, export a month to Excel or PDF, and analyze your time with custom SQL queries—hosted, or on your own PC.

---

## Changelog
### 6.11.0 (2026-12-25)
- **Minor improvements** (nothing changes for users but the fixes below: the hosted WorkTimer otherwise works as in 6.10.0)
  - ad **the Board and its Hierarchy in the new front end, behind the switch.** The new front end's fourth page, at `/next/board`, shows your trackers' work items, and its *Board* / *Hierarchy* toggle switches to their tree at `/next/board/hierarchy`. It has a tab per board, each with its customer's colour (with one board, its name instead), the type chips, a search over titles, numbers, assignees and parents, *Incl. done* while you search, and *Combined*, every customer's items on one board by level. A tab whose tracker is not connected says so and shows the items from its last sync, which can't be moved or saved until it connects again. A column split into *Doing* and *Done* says so, and each card has its priority, its number, *✓ Done* in a Done half, its parent, its assignee or *Unassigned*, its open children (*▸ 3 Tasks*) and a ⋮ menu with *Move to…* and *Open in Azure DevOps* or *Jira*. You move a card by dragging it, by holding it on a phone, with the keyboard or with *Move to…*; one the tracker refuses goes back, in the tracker's own words. The Done zone at the right opens the 10 most recently completed items, each with when it last changed as of the last sync, on your clock (*Today, 16:20*, *Yesterday, 16:20*, else the day, *21 Dec 2026*). A card opens its update drawer: *State*, *Board column* (Azure DevOps), *Assigned To* with *Unassigned*, *Priority*, the description with *Write* and *Preview*, which may be left empty, and the comments, where *Send* posts one at once. *Update* sends only what you changed and says which fields that is; the drawer asks before your changes go, and keeps a comment you typed but did not send. The Hierarchy is an indented tree coloured by board column, with *3 of 9 done* on the upper levels, each story's tasks folded under it, *Focus* and *Closed*. The page says when it last synced, has *Sync now*, and follows a sync made in either app; when none of your trackers connects it says "Could not connect to your trackers", as the new *Settings › Trackers* does, each with *Try again*, which tries them again at once (left alone, they are tried again a minute later). On a phone it shows one column at a time. It remembers your tab, *Combined*, the level, *Incl. done* and the view in this browser. Adding items, branches, images, the work-item settings and Tags come with 6.12.0. Also behind the switch: a notification shown while a form stays open, such as *Comment added*, is read out by screen readers, where the open form hid it from them. Like 6.5.0's to 6.10.0's parts, it exists only with the switch, `WORKTIMER_NEXT_UI=1`, which is off on the hosted WorkTimer: nobody there sees any of it, and the *Board* in the WorkTimer you use stays as it is, but for the fixes below. With the switch on, the nav bar has *Board (new)* after *Board*, which shows, as *Board* does, once you have a tracker.
- **Bug Fixes**
  - fx **a refused move goes back, and names its tracker.** Dragging a card on the *Board* moved it in WorkTimer before the tracker answered, and left it there when the tracker refused, as Azure DevOps does when a required field is empty or Jira when its workflow doesn't allow the move: the card showed in a column it never reached, until the nightly full sync, with "ADO sync failed" whatever the tracker. Without a connection the card moved in WorkTimer alone, and nothing said so. Now the tracker is asked first, and WorkTimer moves the card only once it agrees. A refused move, a drop on *Done* included, puts the card back with a warning that names the tracker and quotes it (for a tracker called *Company DevOps*: "Couldn't move #42. Company DevOps says “The field Acceptance Criteria must have a value.” It stays in Active."), and without a connection the warning says "Not connected to Company DevOps". A move the tracker accepted always says so ("#42: Active → Resolved"), also in the rare case that WorkTimer could not then write its own copy, where the card shows in its old column until the next sync and the notice says that. A drop on the *— Unassigned —* column, which holds the cards without a board column, now does nothing, where WorkTimer sent that name to the tracker as a column to move to; its cards still move out of it.
  - fx **Update sends only what you changed.** Saving a work item from the *Board* sent its board column and its description again each time. On Azure DevOps an item in the *Done* half of a split column went back to *Doing* on any save, and every save rewrote the description, even when you changed only the state (on Jira losing any formatting WorkTimer doesn't write, such as panels). Now *Update* sends only the fields you changed: the item stays in its Done half unless you change its column, and the description goes only when you edited it.
  - fx **an empty description, and *Unassigned*.** *Update* refused to save a work item without a description ("Description Editor is required!"), and an emptied *Assigned To* was not sent, so nobody could be unassigned. Now the description may be left empty, which empties it in the tracker, and clearing *Assigned To* unassigns the item, on Azure DevOps and on Jira. Adding an item asks for a description as before.
  - fx **work items are matched per customer.** Each tracker numbers its own items, so two customers can both have a #101. The *Board* looked items up by number alone: a card's parent line, the search's parent chain, and the type, project and column the update dialog started from could come from another customer's item. Now an item is found by its customer and its number.
  - fx **one Done rule.** The *Board*'s tabs took an item as done by its column's name (*Done*, *Closed*, *Resolved*, *Completed*) and the combined board by its state, so a done column called something else, *Released* say, was not the Done zone's. Now an item is done when its state is a completed one in its tracker (on Jira, in the Done status category, *Won't Do* included), on the tabs, the combined board and the *Hierarchy*, whose grey items follow it too; the names count only where the tracker says nothing. A board's Done zone is the column its done items are in, whatever it is called. On Azure DevOps' Agile process *Resolved* is now an ordinary column, the Done zone holds the *Closed* items, and *Incl. done* brings back no removed ones.
  - fx **after a move, WorkTimer's copy matches the tracker.** On Azure DevOps each board column belongs to a state, so moving a card changes its state too, but WorkTimer kept the old state until the next sync: a card you had just closed kept its old state in the search, and the stop dialog and the work-item pickers still offered it. Now WorkTimer takes the state Azure DevOps gives the item. The other way round, a card moved on the *Combined* board changes its state, and Azure DevOps moves it to that state's column: on its customer's own tab it stayed in its old column until the next sync, a closed item in an open column. Now it shows in the column Azure DevOps gives it, in that column's *Done* half when Azure DevOps puts it there. On Jira a card moved to a status in Jira's Done category (*Done*, *Won't Do*) is done at once, as the next sync would say.
  - fx **each customer uses only its own tracker.** While a customer's tracker was not connected, its *Board* tab took the types and levels of another customer's tracker: a Jira customer beside an Azure DevOps one showed Azure's *Epic*, *Issue* and *Task*. Now each customer uses its own tracker alone, and while that one is not connected, the types of its own items from the last sync.
  - fx **progress by level.** The *Hierarchy*'s *N of M done* showed only on items of the types *Epic* and *Feature*, and a big tree opened on its first item called *Epic*, so a process whose upper levels are called otherwise got neither. Now they go by level: every item above the working level (the stories, say) shows how many of the working-level items under it are done, removed ones left out, and a tree of over 60 rows opens on its first top-level item.
  - fx **the Hierarchy keeps the tab's project.** Switching a tab of a customer with several tracker projects (*Acme · Mobile*) to the *Hierarchy* showed every project of that customer, and each switch started *Focus* and the open task lists again. Now the Hierarchy shows that tab's project, and keeps your *Focus* and the task lists you opened.
  - fx **the Board's tabs are labelled *Board*.** The group of tabs on the *Board* was labelled *Customer*, though a customer with several tracker projects has a tab for each; now it reads *Board*.
  - fx **no grey dot without a priority.** A work item without a priority showed a grey dot, the colour of *Low*, on its *Board* card and in its update dialog, opened from the *Board* or the *Hierarchy*; now it shows none.
  - fx **"Connecting to your trackers…".** While your trackers connected, after a restart or when you opened WorkTimer, the *Board* said "No customers with tracker data available.". Now it says "Connecting to your trackers…" until your work items show, and the old text only when you have no board once they are up.
  - fx **"Could not connect to your trackers".** When none of your trackers connects, a token that has expired or is wrong included, the *Board* now says "Could not connect to your trackers. Check their tokens under Settings › Trackers.", where it said there was no tracker data.
- **Upgrading**
  - up **the hosted server** (`docs/staging.md`, Every release: the test copy first): `scripts/test-copy.sh up <this branch> --my-tokens`. With your tokens the copy reaches your real Azure DevOps and Jira, and its moves, saves and comments are real, so first make one throwaway item in each tracker, and touch no other. On that item, at http://localhost:18081/next/board and at http://localhost:18081/board, try a move, *Move to…* and the Done half (Azure DevOps), an *Update* of the state alone and one clearing the assignee, a comment and *Open in tracker*; then delete the item in its tracker. If live still runs 6.4.3, 6.5.0's one-off step below comes first. Merge, then `scripts/staging.sh up`: no migration and no new `.env` value, and live's `.env` stays without the switch until 7.0.0. That step reaches users: they get the fixes above.

### 6.10.0 (2026-12-23)
- **Minor improvements** (nothing changes for users but the fixes below: the hosted WorkTimer otherwise works as in 6.9.0)
  - ad **Data in the new Settings, behind the switch.** The new Settings page's *Data* section, at `/next/settings/data`, no longer links to the old Settings: it has three cards of its own. *Backups* has *Back up now* and your newest 10 backups, each with when it was made, on your clock, a *Before import* or *Before restore* tag when it was taken before an import or a restore, its size, a download and *Restore*. *Restore* shows your account now beside the backup (customers, projects, time entries, trackers and saved queries) and saves what you have first, tagged *Before restore*. It brings back the data the backup holds, Excel's earlier imports included, and leaves your notes, settings files and time zone as they are; a timer running in the backup runs again from its start. *Import an account* takes a WorkTimer backup, an older WorkTimer's database or a 5.x zip of up to 95 MB and shows what is in the file beside your account before anything is written. On an account with data it imports only with *Replace everything in this account*, after a *Before import* backup, and then shows each customer's numbers before and after. A chosen file waits 30 minutes. *Import time from Excel* reads a time report pasted from a spreadsheet, with a field per column over a preview, the rows' problems and a tick per customer, and lists the earlier imports, each with *Undo*. Also behind the switch: every accent keeps its contrast on a hovered or pressed button, Help's documents' headings sit under the section's own, and the phone's top bar shows WorkTimer's mark on every page. Like 6.5.0's to 6.9.0's parts, it exists only with the switch, `WORKTIMER_NEXT_UI=1`, which is off on the hosted WorkTimer: nobody there sees any of it, and *Settings → Data* in the WorkTimer you use stays as it is, but for the fixes below.
- **Bug Fixes**
  - fx **a backup before *Replace everything*.** Importing a file into an account that has data, with *Replace everything in this account* in *Settings → Data → Import*, replaced what you had without saving it. Now WorkTimer saves it first, as a backup tagged *before-import* (`worktimer_<date>_<time>_before-import.json.gz`) that *Database backup* lists with the others; it counts in the newest 10 kept. An import into an empty account takes none: there is nothing to save. Should data reach that account just as the import starts, from another tab say, the import stops with "This account already has data" and deletes nothing.
  - fx **Excel's earlier imports come along in an import.** Importing a WorkTimer backup (`.json.gz`) brought back its time entries, but *Import time from Excel* no longer listed the earlier imports among them, so they could not be undone. Now they come back with their *Undo*. A 5.x file imports as before.
  - fx **one import at a time.** *Import*, *Import time from Excel* and its *Undo* in *Settings → Data* could run in two tabs at once, and write over each other. Now, while one of yours runs, in another tab or in the new Settings behind the switch, the next one says "An import or restore is already running" and writes nothing.
  - fx **a paste Excel import can't read says so.** In *Settings → Data → Import time from Excel*, a long paste with a stray `"` in it, which runs that cell on over the rest of the paste, failed. Now it says the cell is too long and to check for a stray `"`. A paste more than 100 columns wide is refused too, asking for the time report's columns only, as one of more than 20 000 rows asks to be imported in parts.
  - fx **About says when the update check could not run** (for whoever runs WorkTimer). *Settings → Data → About* said "Up to date" when the check could not reach GitHub or read its answer; now it says "Update check unavailable".
  - fx **the Log on your clock.** The *Log* page showed its lines' times on the server's clock, and *Save to File* named its file and wrote its lines on it too; now both are on yours.
  - fx **the Log shows new lines as they arrive.** The *Log* page showed only the lines that were there when you opened it or changed its filter: a line logged while it was open never appeared. Now each new line shows as it arrives, when it matches the filter. Two identical lines logged in the same second both show, live and when you open the page, where opening it showed only one.
- **Upgrading**
  - up **the hosted server** (`docs/staging.md`, Every release: the test copy first): `scripts/test-copy.sh up <this branch>`, without `--my-tokens`: nothing here needs your trackers. Then, at http://localhost:18081/next/settings/data, use *Back up now* there, then *Restore* that backup; import a file and paste an Excel export; and check the fixes above at http://localhost:18081/settings?tab=data and on the Log. If live still runs 6.4.3, 6.5.0's one-off step below comes first. Merge, then `scripts/staging.sh up`: no migration and no new `.env` value, and live's `.env` stays without the switch until 7.0.0. That step reaches users: they get the fixes above.

### 6.9.0 (2026-12-23)
- **Minor improvements** (nothing changes for users but the fixes below: the hosted WorkTimer otherwise works as in 6.8.0)
  - ad **Settings in the new front end, behind the switch.** The new front end's third page, at `/next/settings`, brings Settings, the Log and Documentation together in one page of five sections. *General* sets your time zone, saved the moment you pick it, with the time there now; your *Target hours per day*, *Target %* and *Warn after*; and an accent colour, one of seven, which the new app's buttons, links and selected items take on. *Trackers* lists your tracker connections, opens each one, adds new ones, and has *Sync now* and *Full sync*. *Log* shows your recent lines, newest first and live, with *Pause*, filters by level, source and text, *Download* and *Clear*. *Help* has the Guide and the other docs, the version, and *Report a bug* and *Request a feature*. *Data* links to the old Settings until 6.10.0. Log and Documentation leave the new app's menu: they are inside Settings now. Like 6.5.0's to 6.8.0's parts, it exists only with the switch, `WORKTIMER_NEXT_UI=1`, which is off on the hosted WorkTimer: nobody there sees any of it, and *Settings*, *Log* and *Documentation* in the WorkTimer you use stay as they are, but for the fixes below. With the switch on, the nav bar has *Settings (new)* after *Settings*.
- **Bug Fixes**
  - fx **a tag saved without a colour.** Emptying a tag's colour in *Settings → Tags* and saving it broke the loading of your settings the next time WorkTimer read them. Now a tag you edit keeps its own colour, a new one gets the default dark red, and a tag already saved that way loads with the default.
  - fx **renaming a tag.** Changing a tag's name in *Settings → Tags* added a second tag beside the old one. Now it renames the tag, and a name another tag has is refused.
  - fx **time settings count everywhere at once.** After a description template had been saved, a target or *Warn after* saved in *Settings → Data → Time & billing defaults* could reach only the tabs already open: tabs opened later kept the old values in Reports and the long-timer warning. Now every tab uses what you save at once.
  - fx **a target of 0 is no target.** *Target hours/day* or *Target %* set to 0 in *Time & billing defaults* came back as 8 or 100, and Reports measured you against those. Now 0 is saved and shown as 0, and Reports' *of target* tile shows "—".
  - fx **Excel import's earlier imports in your time zone.** *Settings → Data → Import time from Excel* listed when each earlier import was made on the server's clock; now it is on yours.
  - fx **the Trackers tab says what is going on.** When your trackers could not be read, *Settings → Trackers* said "No trackers configured yet."; now it says "Could not read your trackers" with the reason. While your trackers are still connecting, *Synchronisation* says "Connecting to your trackers…" instead of "No tracker configured", and shows *Incremental* and *Full Sync* as soon as they are connected, without a reload. Its last sync times are on your clock now, where they were on the server's.
  - fx **no more "j" test line in the Log.** Pressing *j* on the Time Tracker, the Query Editor or the Log page, outside a text field, wrote "This is a test log message triggered by 'j' key" into your log. It no longer does.
  - fx **the Log keeps what happened while no tab was open.** Lines logged while none of your WorkTimer tabs was open, such as the nightly sync's, were lost; now the Log page shows them too. When WorkTimer runs on your own PC, that includes its own lines from before you first opened a tab, such as the update check's. *Save to File* writes each line once, where it wrote it once for every tab you had open.
  - fx **description templates save only the level shown.** *Save* in *Settings → Trackers → Description templates* also wrote every level you had only looked at, so their shipped templates no longer followed WorkTimer's updates. Now it saves the level shown; another level's unsaved edit stays unsaved until you save it there.
  - fx **the Guide's links work in *Documentation*.** Its links to its own sections, such as *Your time zone*, did nothing; now they take you there.
  - fx **Theme's *Chip background* is gone.** The picker in *Settings → Theme* changed nothing.
  - fx **the update badge after GitHub was out of reach** (for whoever runs WorkTimer). A check that could not reach GitHub counted as "no newer version" until WorkTimer restarted; now it is tried again 15 minutes later.
- **Upgrading**
  - up **the hosted server** (`docs/staging.md`, Every release: the test copy first): `scripts/test-copy.sh up <this branch> --my-tokens`, then compare http://localhost:18081/next/settings with http://localhost:18081/settings, try *Sync now* and the Log on your own trackers, and check the fixes above on your real settings. With `--my-tokens` the copy reaches your Azure DevOps or Jira: a sync only reads, but saving a tracker there restarts your real connection, so change nothing you need. If live still runs 6.4.3, 6.5.0's one-off step below comes first. Merge, then `scripts/staging.sh up`: no migration and no new `.env` value, and live's `.env` stays without the switch until 7.0.0. That step reaches users: they get the fixes above.

### 6.8.0 (2026-12-22)
- **Minor improvements** (nothing changes for users: the hosted WorkTimer works exactly as in 6.7.0)
  - ad **Reports in the new front end, behind the switch.** The new front end's second page, at `/next/reports`, shows your hours, amount, bonus, entries, active days and how far you are towards your target, for a day, a week, a month, a year or dates of your own, each compared with the period before; ‹ and › step back and forward a period. A table breaks the hours down by customer and project, sorts by its headers and downloads as CSV. *Hours over time* and *Cumulative vs target* draw your time in your customers' colours, with the target as a pace line and the averages as dashed lines, and bars show the hours by project, by customer and on your top work items; a click on a customer's bar shows only that customer. *Export* opens a month's Excel workbook and PDFs in a drawer. Like 6.5.0's, 6.6.0's and 6.7.0's parts, it exists only with the switch, `WORKTIMER_NEXT_UI=1`, which is off on the hosted WorkTimer: nobody there sees any of it, and *Reports* in the WorkTimer you use stays exactly as it is. With the switch on, the nav bar has *Reports (new)* after *Reports*.
- **Upgrading**
  - up **the hosted server** (`docs/staging.md`, Every release: the test copy first): `scripts/test-copy.sh up <this branch>`, then compare http://localhost:18081/next/reports with http://localhost:18081/reports for the same customers and period; nothing on the new page writes. If live still runs 6.4.3, 6.5.0's one-off step below comes first. Merge, then `scripts/staging.sh up`: no migration and no new `.env` value, and live's `.env` stays without the switch until 7.0.0. That step reaches users, who see only the new version and this changelog.

### 6.7.0 (2026-12-20)
- **Minor improvements** (nothing changes for users but the fixes below: the hosted WorkTimer otherwise works as in 6.6.0)
  - ad **trackers, the bonus and enabling again in the new Time Tracker, behind the switch.** The new front end's Time Tracker at `/next/time` takes over what *Data Input* still did for it. The customer form's tracker section opens *Manage trackers*, where trackers are added, updated, tested and deleted; a token is stored encrypted and never shown again, and one that expires within 30 days is warned about once a day. A button beside the *Bonus* switch shows your bonus and its history, and changes it from a date, re-pricing the time logged since. *Add customer* and *Add project* list the disabled ones with *Enable*, and so does a card's ⋮ for its projects. Its menu no longer has *Data Input*, which stays where it is in the WorkTimer you use. Like 6.5.0's and 6.6.0's parts, it exists only with the switch, `WORKTIMER_NEXT_UI=1`, which is off on the hosted WorkTimer: nobody there sees any of it, and it changes nothing else.
- **Bug Fixes**
  - fx **an end before its start says so.** *Add time entry* on a Time Tracker project, with an end before its start, showed a database error and lost what you typed. Now it says "The end is before the start" and stays open, so you can fix the times. *Manage entries* says the same when you edit an entry, and the stop dialog "Stop time can't be before the timer's start", as before.
  - fx **times typed in the hour the clocks go back.** That night one hour happens twice (in Sweden 02:00–02:59 on the last Sunday of October). A stop or end time typed in it is now read as the first time round, unless that is before its start, and then as the second: a timer started at 02:45 after the clocks went back can be stopped at 02:50, which used to show a database error. *Start from past time* reads a start typed in that hour as the later of the two that isn't in the future: 02:30 typed at 02:40 after the change starts the timer 10 minutes ago, not 70.
  - fx **Start from past time refuses a time ahead.** It started a timer from any time typed, hours ahead too. A start more than 2 minutes ahead now says "The start is in the future", and the dialog stays open.
  - fx **a rate change at the same moment as a stop.** Changing a customer's rate in *Data Input* re-prices the time logged since its date. A timer on that customer stopped in the same moment could lose its cost and bonus, or keep the old rate, and so could an entry added, edited, started from a past time or pasted in. Now they take turns, and the entry gets the new rate.
- **Upgrading**
  - up **the hosted server** (`docs/staging.md`, Every release: the test copy first): `scripts/test-copy.sh up <this branch> --my-tokens`, then compare http://localhost:18081/next/time with http://localhost:18081/time. With `--my-tokens` the copy's tracker writes are real: *Test connection* reaches your Azure DevOps or Jira, and saving a tracker there restarts your real connection, so change nothing you need. If live still runs 6.4.3, 6.5.0's one-off step below comes first. Merge, then `scripts/staging.sh up`: no migration and no new `.env` value, and live's `.env` stays without the switch until 7.0.0. That step reaches users: they get the fixes above.

### 6.6.0 (2026-12-20)
- **Minor improvements** (nothing changes for users but the two fixes below: the hosted WorkTimer otherwise works as in 6.5.0)
  - ad **the rest of the new Time Tracker, behind the switch.** The new front end's Time Tracker at `/next/time` gets a ⋮ menu on every project and every customer card, with everything behind them: *Add time entry*, *Start from past time*, *Manage entries*, and adding, updating and disabling projects and customers, in forms that slide in from the side. Every card gets *Add project*, an *Add customer* card follows the last one, each card shows its customer's colour, and *Edit order* moves the cards and projects. Like 6.5.0's part, it exists only with the switch, `WORKTIMER_NEXT_UI=1`, which is off on the hosted WorkTimer: nobody there sees any of it, and it changes nothing else.
- **Bug Fixes**
  - fx **Save Order says when saving failed.** Leaving *Edit Order* on the Time Tracker said "Sort order saved successfully!" even when the order wasn't saved. Now it says "Error saving sort order", and the order you saved before stays.
  - fx **adding a project with a name the customer already has says so.** Adding one — *Data Input → Projects*, or *Add project* on a Time Tracker card — with the name of one of the customer's projects said "… added!" and added nothing; now it says "Error: … already exists". A disabled project's name still brings that project back, as before.
- **Upgrading**
  - up **the hosted server** (`docs/staging.md`, Every release: the test copy first): `scripts/test-copy.sh up <this branch> --my-tokens`, then compare http://localhost:18081/next/time with http://localhost:18081/time; with `--my-tokens` the copy's tracker writes are real, so *Store to tracker* in *Add time entry* posts to your board. If live still runs 6.4.3, 6.5.0's one-off step below comes first. Merge, then `scripts/staging.sh up`: no migration and no new `.env` value, and live's `.env` stays without the switch until 7.0.0. That step reaches users: they get the two fixes above.

### 6.5.0 (2026-12-18)
- **Minor improvements** (nothing changes for users: the hosted WorkTimer works exactly as in 6.4.3)
  - ad **the first page of WorkTimer's new front end, behind a switch.** WorkTimer's pages are moving, one at a time, to a new front end. This release lays its foundations and brings the Time Tracker's core to `/next/time`: the spans, the customer cards with their totals, and starting and stopping a timer with the stop dialog. The switch, `WORKTIMER_NEXT_UI=1`, is off on the hosted WorkTimer, so nobody there sees any of it: without the switch neither `/next` nor the new `/api` exists, and every page is as before. On your own install it is off too unless your `.env` sets it (`.env.template` has the line commented out, for development); with it on, the nav bar has one more entry, *Time Tracker (new)*.
  - ad **the owner tries it on the test copy.** `scripts/test-copy.sh up <branch>` turns the switch on in the copy's `.env` (never in live's), so http://localhost:18081/next/time shows the new Time Tracker on the copy of the live data, beside the old one at http://localhost:18081/time.
  - up **the image builds the new front end** in a Node 22 stage, so a build takes longer; the app's image holds only the finished front end.
  - up **migration 0010** lets the trackers table store the *Demo* tracker, a made-up one for development and tests that the hosted WorkTimer never offers. It changes nothing for users.
- **Upgrading**
  - up **the hosted server** (`docs/staging.md`, Every release: the test copy first), once: live's `test-copy.sh` is still 6.4.3's, which doesn't turn the switch on yet, so add the line by hand — `echo WORKTIMER_NEXT_UI=1 >> /opt/worktimer-test/.env` — then `scripts/test-copy.sh up <this branch>`, and compare http://localhost:18081/next/time with http://localhost:18081/time. Merge, then `scripts/staging.sh up`: migration 0010 applies, and live's `.env` stays without the switch until 7.0.0.

### 6.4.3 (2026-12-16)
- **Minor improvements** (for whoever runs the hosted WorkTimer; nothing changes in the app)
  - ad **your own tracker tokens on the test copy.** `scripts/test-copy.sh up <branch> --my-tokens` keeps user 1's tokens — the owner's — and copies the token key that opens them, so the Board, the Hierarchy and the stop dialog can be tried there. Its tracker writes are then real. Everyone else's tokens are still cleared, and without the flag nothing changes.
  - ad **swap for the server**: `docs/server_setup.md` has the steps for a 2 GB swap file, so a build beside the running app can't run the server out of memory.
- **Upgrading**
  - up **the hosted server**: the usual routine — `scripts/test-copy.sh up <this branch>`, merge, `scripts/staging.sh up`. Then, once, the swap steps in `docs/server_setup.md`.

### 6.4.2 (2026-12-16)
- **Bug Fixes** (for whoever runs the hosted WorkTimer; nothing changes in the app)
  - fx **the test copy starts.** A copy of the live data has signed-in users, and a single-user WorkTimer refuses such a database — it has no login — so the copy's app never came up. `WORKTIMER_TEST_COPY=1`, which `scripts/test-copy.sh` now writes into the copy's `.env`, is the one exception: the app starts anyway, as user 1, and says so in its log. Live never sets it, and keeps the check.
- **Upgrading**
  - up **the hosted server**, once: live's `test-copy.sh` is still 6.4.1's, which doesn't write the line yet, so add it by hand — `echo WORKTIMER_TEST_COPY=1 >> /opt/worktimer-test/.env` — then `scripts/test-copy.sh up <this branch>`, check http://localhost:18081, merge and `scripts/staging.sh up`.

### 6.4.1 (2026-12-16)
- **Minor improvements** (for whoever runs the hosted WorkTimer; nothing changes in the app)
  - ad **a test copy on the server.** `scripts/test-copy.sh up <branch>` runs a branch beside the live WorkTimer, on a fresh copy of the live data, at `127.0.0.1:8081` (through your SSH tunnel, http://localhost:18081): its own compose project, images and database, single-user, without backups, monitoring pings, the tunnel or any tracker token — it never syncs with or writes to DevOps or Jira. `scripts/staging.sh up` now deploys only code the test copy has run (the same file tree); `--untested` deploys anyway, for an emergency fix. The images get their tag from `WORKTIMER_IMAGE_TAG`: unset, they keep their names (`worktimer-app:pg`, `worktimer-backup:latest`); the test copy's are `:test`.
- **Upgrading**
  - up **the hosted server** (`docs/staging.md`, Every release: the test copy first): this release can't run on a test copy first, so deploy it with `scripts/staging.sh up --untested`, then start the copy with `scripts/test-copy.sh up main` and check it at http://localhost:18081, after adding `LocalForward 18081 127.0.0.1:8081` to your SSH entry. From then on: push the branch, `test-copy.sh up <branch>`, try it, merge, `staging.sh up`.

### 6.4.0 (2026-12-15)
- **Features**
  - ad **your own time zone.** *Settings → Data → Time zone* (Europe/Stockholm to start with) decides what "today" is: the Day, Week and Month spans, the date a form starts from, the refresh at midnight and the day each new entry belongs to. Until now they followed the server's clock — on the hosted WorkTimer, not yours. When your browser is in another zone, WorkTimer offers to switch; *Keep* is remembered for that zone. Changing the zone never moves existing entries: they keep their dates.
  - ad **a warning for timers left running.** A timer running longer than your limit — *Warn after (h)* in *Settings → Data → Time & billing defaults*, 9 hours to start with, 0 = off — turns its nav pill red, and a warning stays on screen until you dismiss it. A timer still running after your midnight gets its own "running since yesterday" warning. WorkTimer looks every minute on every page, not only on the Time Tracker, and each warning comes once per timer.
  - ad **Excel and PDF exports.** *Reports → Export* takes a month (last month to start with) and lists its customers and projects with their hours, all ticked. **Excel** gives you one workbook: every entry — date, customer, project, work item, comment, hours, rate, amount, currency, bonus — and a totals sheet per customer and project. **PDF** is for the customer: one per customer, with totals per project and the entry list, without bonus, invoice number or VAT; several customers arrive as one zip. Totals stay in each customer's own currency — there is no grand total across currencies — and names in Latin, Greek or Cyrillic letters print as written.
  - ad **a combined Board.** Tick *Combined* on the Board to see every customer and project on one board; it stays ticked for you. Its columns are *To do* and *In progress*, the states every process shares, and each card's header shows its customer's colour and name, and its type. The chips are levels — *Epics*, *Features*…, *Working items* (each project's User Story, Issue, Product Backlog Item or Requirement) and *Tasks* — so one chip shows that level for every customer at once. A card dropped in a column gets the first state of that kind in its own project's process.
- **Minor improvements**
  - up **the "vX available" badge, and the update notice in *Settings → Data → About*, show for the owner only** — on the hosted WorkTimer the administrator, on your own install you. Everyone else still gets *What's new* after an update.
  - ad **monitoring**, for whoever runs WorkTimer: the app pings a Healthchecks.io-style URL (`HEALTHCHECK_APP_URL`) every 5 minutes after checking its database, and the backup service pings `HEALTHCHECK_BACKUP_URL` after each backup — `<url>/fail` when something failed. Unset, nothing pings, and the pings carry no data. Docker's health check asks the app's new `GET /healthz`, so `docker compose ps` shows the app healthy or unhealthy.
  - up **the app's container no longer runs as root**, but as uid/gid 1000. A data folder it can't write stops it at start-up, naming the folder and the `chown` that fixes it. The Cloudflare tunnel is pinned to a release instead of `:latest`, and the app, the migrator and the importer start without re-syncing their packages.
  - up **signing in no longer uses up a user number** (migration 0009): a returning user is looked up first, so sign-ins leave no gaps.
  - up the tests run on every pull request, against PostgreSQL 18.
  - up NiceGUI stays on 2.x (`nicegui>=2.24.1,<3`); pydantic, FastAPI and NumPy are declared dependencies.
- **Bug Fixes**
  - fx **a first tracker sync over 30 seconds never finished** — it was cancelled and started again, forever. The 30 seconds now cover connecting only; the first sync runs in the background, and the Board says *Syncing…* until it lands.
  - fx **a failed or cancelled full fetch no longer counts as done**: the customer stays unsynced, and the next hourly sync tries again.
  - fx the timer dialogs' work-item list no longer fails for a tracker whose items aren't loaded yet — it stays empty until they are.
  - fx images uploaded to a work item are refused over 10 MB, like every other image upload.
  - fx two warnings at start-up: an invalid `\s` escape, and pydantic's class-based `Config`.
- **Removed**
  - rm **the to-do Tasks page** — the page, its nav entry and its configuration (the `task:` sections, the task visuals template, `scripts/generate_task_visuals.py`, `docs/TASK_VISUALS_README.md`). The `tasks` table goes too (migration 0008), and a backup no longer holds tasks: importing an older backup or a 5.x file skips them, and the summary says how many. Tasks in Azure DevOps and Jira — on the Board and in the Hierarchy — are a different thing and stay.
  - rm **SQLite in the running app.** WorkTimer runs on PostgreSQL only, and refuses to start without `DATABASE_URL`, saying how to get one. `docker compose up -d --build` starts the database and the app on http://localhost:8080 — single-user and without sign-in, as before; the SQLite `worktimer` service and the `postgres` profile are gone. 5.x databases still import (*Settings → Data → Import*).
- **Upgrading** (for whoever runs a WorkTimer; users of the hosted WorkTimer have nothing to do)
  - up **your own install in Docker, from before 6.4.0** (5.x, or 6.x on SQLite: the `worktimer` service). Copy its data out first, as *Documentation → Guide → Moving from WorkTimer 5.x* says: `docker cp worktimer-worktimer-1:/app/config .`, then zip `data` with that `config`. Then `git pull`, `mkdir data-pg` (on Linux, unless you are uid 1000: `sudo install -d -o 1000 -g 1000 data-pg`) and `docker compose up -d --build --remove-orphans` — without `--remove-orphans` the old container keeps port 8080, and the new app can't start. Open http://localhost:8080 and import the zip under *Settings → Data → Import*. Your `data/` folder stays as it was; keep it as a fallback.
  - up **your own install from source** needs `DATABASE_URL` now: run the database in Docker as the README says, and import your data as above.
  - up **the hosted server** (`docs/staging.md`), in this order: (1) before deploying, check that the to-do tasks the update deletes are test data only — `docker compose exec postgres psql -U postgres -d worktimer -c "select fk_user, count(*) from tasks group by 1"`; (2) create two Healthchecks.io checks — app: period 5 minutes, grace 10 minutes; backup: period 1 day, grace 2 hours — and put their ping URLs in `/opt/worktimer/.env` as `HEALTHCHECK_APP_URL` and `HEALTHCHECK_BACKUP_URL`; (3) once, with the app stopped, hand its data folder to its new user: `docker compose stop worktimer-pg`, then `sudo chown -R 1000:1000 /opt/worktimer/data-pg`; (4) `scripts/staging.sh up` — migrations 0008 and 0009 apply, `docker compose ps` shows `worktimer-pg` healthy, and `docker compose run --rm backup --once` turns the backup check green without waiting a day. The token key, `data-pg/.pat_key`, belongs in your password manager — never with the backups.

### 6.3.0 (2026-11-09)
- **Features** (hosted WorkTimer)
  - ad **several Azure DevOps projects per customer.** *Customers → Update* has *More tracker projects*: other projects of the same Azure DevOps organisation. Each project gets its own Board tab with its own items and columns, a new work item goes to the project you choose, and the stop dialog picks the project before the work item. Comments, edits, links and branches reach the item's own project.
  - ad **Azure DevOps projects on any process** — Basic, Agile, Scrum, CMMI or a custom one. WorkTimer reads each project's own levels, boards and states, so a Basic project shows Epics, Issues and Tasks with To Do, Doing and Done, and new work items get that project's types and states.
  - ad **tasks.** Tasks are synced too. The Board has a *Task* chip that shows every task with its states as the columns — drag a task to change its state. In the Hierarchy, a story's tasks fold into one *3 tasks* node that opens on click, and *＋ task* adds one.
  - ad **see and add children right on the Board.** A card with open children shows a count line (*▸ 3 Tasks*, *▸ 4 Stories*, *▸ 2 Features*) that opens a list under the card; click a child to open it. The small **＋** on a card adds a child one level down — a feature under an epic, a story under a feature, a task under a story.
- **Minor improvements**
  - up **open and closed work items follow each state's meaning in Azure DevOps**, not Agile's state names: the stop dialog and the work-item pickers offer everything not started or in progress — tasks included, and on any process — and finished items are hidden on the Board and in the Hierarchy.
  - up **Settings → Trackers** lists your projects' own work-item types (Issue, Task, Bug …) for the form defaults and description templates, each with its own states.
- **Bug Fixes**
  - fx **dates and times look the same on every computer** — *YYYY-MM-DD HH:MM*, 24-hour — in the stop dialog, manual entries, editing an entry and the Reports date range, with a calendar and a clock to pick from. Some computers showed AM/PM or 11/09/2026.
  - fx **branch names** turn *å ä ö* into *a a o* (and other accents into plain letters) instead of a dash.
  - fx **a work-item dialog you've typed in no longer closes on a click outside it** (or Esc); *Cancel* asks before your edits are thrown away.

### 6.2.0 (2026-10-13)
- **Features** (hosted WorkTimer)
  - ad **import time from Excel.** Copy your time report in Excel — its header row included — and paste it under *Settings → Data → Import time from Excel*. WorkTimer recognises the columns (Swedish or English headers, or what they hold) and lets you correct them, then lists every customer with its entries, hours, period and projects, asking only each new customer's hourly rate and whether it is still active. Customers and projects not in WorkTimer yet are created. Rows to fix are listed with their row number, and nothing is saved until you press Import. Entries already in WorkTimer are skipped, so pasting again is safe — and an import can be undone in one step. *Documentation → Excel import* has the steps.
- **Minor improvements**
  - up **Settings → Trackers → contacts lists every customer linked to a tracker**, without adding it by hand first.
  - up the Documentation and Settings pages open on the tab a link names, so the Excel import's doc and its Settings card link to each other.
- **Bug Fixes**
  - fx **Notepad opens the note you had open last**, instead of always the first one.
  - fx **the Default Assignee card** in *Settings → Trackers → contacts* no longer disappears for a customer without a default yet — or whose default was removed from its assignees — so a default can be set, and new work items get it preselected.

### 6.1.0 (2026-10-03)
- **Features** (hosted WorkTimer)
  - ad **change a customer's hourly rate from any date, also back in time.** *Customers → Update* has *Hourly rate* and *Rate from*: the new rate applies from that date until the customer's next rate change. Under the form, *Hourly rates* lists the customer's rates, and *After saving* shows the result — beside each changed period, how many time entries get the new price and how the amount changes. Saving asks first when logged time changes price. A change entered by mistake goes with its **✕** in the list: the earlier rate applies again. Time dated before a change keeps its price.
  - up a raise entered the 5.x way — adding the customer again with a new wage — also re-prices the time already logged from its date.
- **Minor improvements**
  - up **Tracker project** (was "Project") in *Customers → Update* lists the projects of the tracker selected beside it — also one the customer isn't linked to yet. Without a token for that tracker, it offers the projects other customers already use on it, and says so.
  - up the customer forms no longer ask for a currency: new customers are in SEK. Other currencies can return when they are needed.
- **Bug Fixes**
  - fx **switching to a customer without a tracker** in *Customers → Update* kept the previous customer's tracker selected — and saving linked it to the wrong customer. The work-item form's *Assigned To* likewise no longer keeps the previous customer's person.

### 6.0.0 (2026-10-01)
- **Major changes**
  - ad **WorkTimer online.** A hosted WorkTimer runs in the browser, from any PC: sign in with your email and a one-time code sent to it, and stay signed in for 30 days. Each person has their own account — entries, customers, trackers and their tokens, notes, settings and colour theme are private to them. Ask the administrator to add your email.
  - ad **moving from 5.x in one step.** Zip your WorkTimer folder's `data` and `config` folders and import the zip under *Settings → Data → Import*: the database, notes with their images, tracker tokens and settings all come along. The zip is checked before anything is written, and afterwards every customer's hours and cost are shown before and after, side by side. *Documentation → Guide* has the steps.
  - up **your own install keeps working as before.** On your own PC WorkTimer still runs on its SQLite database, without sign-in — update as usual. If you move to the hosted WorkTimer, stop using your own install afterwards and keep its folder as a fallback.
  - ad **PostgreSQL** behind the hosted WorkTimer (Docker Compose profiles `postgres` and `hosted`): the database itself keeps each user's rows apart, and the whole database plus everyone's notes and settings are backed up every night, with one copy a month kept for a year.
- **Features** (hosted WorkTimer)
  - ad **a currency per customer** — set when adding the customer, changeable until it has time entries; Reports show the amounts per currency.
  - up **the Query Editor only reads, and only your data.** Saved queries written for 5.x need rewriting, since the tables were renamed — the import keeps them and says so.
  - ad **Backup now** and **Download** (*Settings → Data*) save your own data, as a file Import reads back.
  - ad a new **Guide** on the Documentation page, for the hosted and the self-hosted WorkTimer.
- **Minor improvements**
  - up **uploads are images only** — images pasted or uploaded in notes and work items must be PNG, JPEG, GIF, WebP or BMP, up to 10 MB each; other tracker attachments open as downloads.
  - up **WorkTimer's pages can't be embedded in, or driven from, other sites** — security headers, and requests from other sites refused.
- **Bug Fixes**
  - fx **the Documentation tabs work under Docker.** The Guide, Changelog and Tracker Contacts tabs showed "file not found" in a Docker install (the file names' case differed); only Shortcuts loaded.

### 5.1.2 (2026-09-27)
- **Bug Fixes**
  - fx **a raise no longer resets the customer's settings.** Entering a raise (adding the customer again with a new wage) created the customer's new version without its colour, expected work % and tracker project — and with no project set, the tracker silently switched to the organisation's first project, so the Board, the sync and new work items went to the wrong project. A raise now keeps every setting you leave blank. Settings already cleared this way are restored automatically on the next start.
  - fx **editing a time entry logged before a raise** (query editor → row edit): the project list was empty, and saving could strip the entry of its project so that it vanished from the Time Tracker. The dialog now lists the customer's projects, and a save naming a project that doesn't exist is refused instead of clearing it.
  - fx **time entries that lost their project are re-linked.** Some older entries had no project any more but still carried the project's name, so they counted on Reports but were missing from the Time Tracker and "Manage entries". On the next start each is re-linked, when exactly one project of that name exists for its customer; anything ambiguous is left untouched. (Entries whose project name was cleared as well can't be restored automatically.)
  - fx **Docker images no longer contain your data.** The build copied the whole folder into the image — including `data/` (the database, and the key that decrypts its tracker credentials), `.env` and the browser-session storage. The running app didn't use that copy (`data/` is mounted over it), but anyone given the image could read it. `.dockerignore` now keeps all local state out. Rebuild with `docker compose up -d --build`, then remove the old images with `docker image prune`.
  - fx **backups made from Settings are kept.** Settings → Backup now saved one folder above the database — under Docker that is inside the container, so every rebuild deleted those backups — while the command palette saved next to the database. Both now save to `data/backups/` and share the keep-newest-10 rule. Backups left in the old folder are moved there automatically.
  - fx **a raise keeps the customer's place in the Time Tracker.** The customer's new version was created without its position, so it jumped to the end of the list. Positions already lost this way are restored on the next start.
  - fx **the Update Task form shows Status and Priority again.** Both dropdowns came up empty after picking a task, so a task's status and priority couldn't be seen or changed after it was created. (Saving the form never cleared them.)
  - fx **"Sort projects by usage" after a raise** (Time Tracker → Edit Order): it only counted time logged since the customer's latest raise, so right after one it left the order unchanged. It now counts the full 60 days — and its "Save Order to keep it" hint shows again.

### 5.1.1 (2026-09-27)
- **Bug Fixes**
  - fx **Docker installs are no longer reachable from the whole network.** `docker-compose.yml` published port 8080 on every interface, so a Docker install could be opened from any device on the LAN — with no login, and tracker credentials in the database — even though the bare-metal install defaults to localhost. It now binds to `127.0.0.1`. If you *want* LAN access (e.g. WorkTimer on a home server, opened from a laptop), set `HOST=0.0.0.0` in `.env` — the switch the bare-metal install already uses — and run `docker compose up -d`.
  - fx **Docker builds of 5.1.0 failed** at `uv sync --locked`: the committed `uv.lock` still recorded version 5.0.4, so uv rejected it as out of date. The lockfile is regenerated.
  - fx **a timer running while its customer's wage changes is no longer lost.** Entering a raise (adding the customer again with a new wage) gives the customer a new internal id, and a running timer stayed on the old one — so the Time Tracker showed it as stopped, ticking it started a second timer, and the original kept running (its hours counting in the totals and on Reports) with no way to stop it from the app. The running timer now moves to the new id together with the customer's projects, and keeps the wage it started at. Timers already stranded this way are re-attached automatically on the next start; if you had also started a second timer, both now show under the customer — stop each from the Time Tracker.

### 5.1.0 (2026-09-22)
- **Features**
  - ad **Jira tracker support** — a full Jira Cloud (REST v3) provider alongside Azure DevOps; different customers can use different trackers side by side. Reads: issues land in the same board / hierarchy / search / `#` find / time-linking as DevOps items, with types normalised to Epic / Story / Sub-task (Bugs and Tasks show at Story level), status as the board column, named priorities → 1–4, and issue keys shown in titles. Writes: create (the project's real issue types resolved per level, parent links included), field updates (priority, assignee via display name, tags → labels), comments, and board moves / state changes as workflow **transitions** — a forbidden move fails with the allowed target statuses listed. Board type chips, State dropdowns, templates, parent pickers and the timer's work-item lists all follow the selected customer's tracker; since a Jira issue's status IS its board column, the redundant column inputs are hidden for Jira. One provider's outage degrades to that customer only.
  - ad **markdown ⇄ ADF fidelity** — Jira descriptions and comments written from WorkTimer convert to real ADF: headings, bullet/numbered lists, **tables**, **task lists** (`- [ ]` → real Jira checkboxes), quotes, fenced code blocks with language, rules, bold/italic/inline code/links and images. Reading converts back to the same markdown, so editing a Jira description in WorkTimer round-trips its structure instead of flattening it. Verified live against a Jira Cloud site; constructs outside that set (panels, nested lists) flatten to text.
  - ad **Jira image attachments** — image insert/paste attaches the file to the issue itself and embeds it so it renders inline both in Jira and in WorkTimer's preview (proxied with the tracker credentials). On the add form, images are **staged** and uploaded the moment the create succeeds, with the description rewritten to the real attachment URLs — so images work at create time too; a failed create keeps the staged bytes for the retry.
  - ad **What's new** — after updating, the app shows the changelog sections between your previous version and the new one, once; and the nav bar's "vX available" badge is now clickable, fetching the upcoming version's changelog from GitHub so you can see what an update brings before pulling it.
  - ad work-item **descriptions are now searchable** — cached as plain text (2000 chars) in the local devops table and included in both the board search and the palette's `#` find-mode. Existing installs: run a **Full Sync** once to populate them (the column auto-migrates; incremental only fills changed items).
  - ad **Shortcuts** tab on the Documentation page — all keyboard shortcuts and quick interactions (palette, `#` find, query-editor chords, timer right-click menus, board drag/drop) documented in one place.
  - fx switching customer in the update form now re-applies `default_source` values (tracker / DevOps project pickers showed the previous customer's value when it was also valid for the new one).
- **Minor improvements**
  - ad **trackers are their own entity** — a tracker connection (type, org URL/site, credentials) lives in a new `trackers` table with its own management dialog (add / update / delete), and a customer links to one via a Tracker dropdown. Rotating a PAT is "update tracker", not "edit customer", and several customers can share one tracker (each keeps its own project). Existing installs migrate automatically at startup: each customer's embedded credentials become a (deduplicated) tracker row and get linked, after which the legacy `customers.pat_token`/`org_url` columns are **dropped** (guarded; SQLite < 3.35 leaves them in place) — the query page's default "customers" query is repaired to match, and the default "projects" query now joins in `customer_name`. Deleting a tracker detaches its customers; any tracker change re-initializes connections immediately.
  - ad the tracker forms show **per-type credential fields** — Type=Jira gives proper **Jira site / Atlassian email / API token** fields (no `email:token` packing by hand), Type=devops the org/PAT pair. On the update form the email is prefilled and the secret fields show **blank = unchanged**, so either half can be rotated alone; hidden fields neither validate nor submit. A **Test connection** button builds a provider from the current values (blanks fall back to the stored credentials) and connects, listing the org's projects — a credential typo surfaces immediately instead of as a background re-init failure.
  - ad **PAT tokens are encrypted at rest** — Fernet-encrypted (`enc:` prefix) with a key auto-generated at `data/.pat_key` (git-ignored and deliberately NOT part of backups: a backup restored on another machine has unreadable tokens — re-enter them there; the log says so). Plaintext tokens from earlier versions migrate once at startup; the real token is never shown back in any form. Requires the new `cryptography` dependency (`uv sync`); without it the app still runs and logs a plaintext warning.
  - ad **entity management lives in dialogs — the Data Input page is retired**. The Data Input nav button opens a dropdown (Customers / Trackers / Projects / Bonus); picking one opens a dialog right over whatever page is showing, with operation tabs (Add | Update | Disable | Re-enable) and the fields in a two-column grid. The palette's data commands ("Add customer", "Update tracker", …, one per configured entity operation) open the same dialog directly on the right operation tab with its first field focused. A successful save closes the dialog and the affected pages update live. Everything stays config-driven from the same `add_data_page` section.
  - ad **Time Tracker quick-adds and management** — a dashed "Add customer" ghost card at the end of the customer row, an "＋ Add project" button under each customer card's divider (customer pre-filled, focus in the project name), customers without projects show as empty cards ready for their first project, and right-click menus manage in place: the customer header offers Update / Add project / Disable (disable acts immediately; re-enable lives in the Customers dialog), project rows gain Update project (pre-filled, for rename / default Git-ID) and Disable project.
  - ad **per-tracker form defaults** (Settings → Trackers → "Work-item form defaults") — prefills for State, Priority, Initial board column, Source and Contact person, configurable **per tracker AND per work-item type** ("All types" as the base, a specific type overriding it per field); saved to `config/tracker_defaults.yml` and re-applied whenever the add dialog switches customer or type. The assignee lists gain a **fetch-from-tracker import**: a button pulls the project's members over the tracker API (Jira assignable users / ADO team members) into a tick-to-import dialog — imported display names are the tracker's own spelling, so assignment writes resolve reliably. Jira statuses sort in **workflow order** (To Do → In Progress → Done) everywhere they appear.
  - ad **Notepad sub-groups and drag-drop ordering** — a `/` in the group name nests ("Rowico/Fabric" indents under "Rowico", and collapsing the parent hides its subtree), and notes can be **dragged** to reorder: drop on another note to insert before it (adopting its group), or on a group header to move to that group's end — a light line (rows) or dashed outline (headers) previews where the drop lands. The order persists in the notes metadata; pinned notes still float first and titles remain the tiebreaker, so existing "0. " prefixes keep working.
  - ad **Time Tracker project reordering, redone** — in edit mode, project rows are **drag-and-droppable** within their customer card (a light line previews the landing spot; the arrows remain), and each card gets a **sort-by-usage** button that orders the projects by logged time over the last 60 days (unused ones keep their relative order at the bottom) — deliberately a manual action rather than automatic, so the list never reorders itself behind your back. Save Order persists as before.
  - ad the work-item dialogs' **Save/Update/Add and comment-send buttons show a spinner while the tracker write runs** (network calls can take a couple of seconds; repeat clicks are ignored meanwhile).
  - fx **pages no longer hang while tracker connections (re)initialize** — the init runs in the background, pages render immediately with whatever state exists, and open pages refresh themselves when the connections land. The Board nav item shows based on a tracker being configured rather than live connectivity.
  - fx **blank band between the nav bar and the page content** — the nav-height sync raced the frontend mount; it now measures the header directly and re-measures on any header size change (timer pills, update badge).
  - fx a **disabled customer no longer shows on the board** (or hierarchy, or the work-item pickers) — its cached work items stay in the local table, so re-enabling the customer brings them straight back without a resync.
  - ad palette **Add commands cover every connected tracker's levels** — the union across customers (Azure: Epic/Feature/User Story; Jira adds Story/Sub-task), each opening the add dialog preset to a customer whose tracker has that level.
  - ad the hierarchy view is **tracker-aware** — the Focus selector and story-progress rollups follow the customer's hierarchy and working level (Jira: Epic/Story, "Done" counts by status), and the card dialog's open-in link is labelled with the actual tracker name ("Open in Jira").
  - rf **internal tracker naming sweep** — the DevOps-era internals are renamed for the multi-tracker reality: `TrackerEngine`/`TrackerManager`/`WorkItemHandlers` (modules `tracker_manager.py`, `work_item_forms.py`, `work_item_handlers.py`), `core.tracker_engine`, and the `customers.devops_project` column is now **`tracker_project`** (renamed automatically at startup, data intact). Heads-up: a saved **custom query** referencing `devops_project` needs that one word updated; the `devops` cache table and the config file names are deliberately unchanged so custom SQL against work items keeps working.
  - fx user-facing texts no longer claim "DevOps" for mixed trackers — sync toasts, empty-state notices, the settings tab ("Trackers"), the timer's "Tracker-ID"/"Store to tracker" controls and connection error messages now say tracker (internal names, tables and configs unchanged).
  - fx **Docker keeps working with the localhost-only default bind** — the container now sets `HOST=0.0.0.0` internally (reachability is governed by the compose port mapping); bare-metal installs bind `127.0.0.1` unless `HOST` is set. The update badge's tooltip now shows the right command for how you run the app (`docker compose up -d --build` vs `git pull` + restart).
  - fx creating a project for a non-existent customer now fails loudly instead of silently inserting an orphaned row.
  - fx palette `#`-lookups no longer accumulate closed work-item dialogs in the long-lived page shell — the dialog deletes itself on close (open_work_item_dialog now returns the dialog for callers that need to manage its lifetime).
  - ad recommended work items first in the timer dialogs' DevOps-ID dropdown — when the project has a default work item, that item and its whole subtree (an Epic's features + stories, a Feature's stories; breadth-first, then everything else in the old order) float to the top of the list, so the item you're logging against is right there instead of buried in an arbitrary sort. Recommended (same-subtree) entries are marked with a **★** so it's visible where the related group ends. All work-item lists (timer dialogs incl. the ★ group's levels, and the add-data / query-editor git-id pickers) sort **newest id first** — the highest number is most likely the current work. Applies to both the stop dialog and the manual-entry dialog; type-to-filter unchanged.
  - rf Settings page redesigned around the app's standard toolbar-tab idiom (like Data Input / Info) — the hand-rolled sidebar with hard-coded colours is gone. Four tabs: **DevOps** (sync controls moved out of the toolbar into a Synchronisation card + the contacts editor with an in-panel customer selector), **Tags**, **Theme**, and a new **Data** tab. Per-section actions (Add / Reset / Save) now live inside the section they affect; every panel gets the same scroll + card + accent-header treatment.
  - ad Settings → Data tab: the **Backup** dialog is now an inline card (recent backups listed, Backup now / Download); an **About** card shows the app version + update status; and a **Time & billing defaults** editor lets you change the global rounding / currency / target settings from the UI — saved to a small `config/time_settings.yml` override merged over `config_ui.yml` at load, so the commented main config file is never rewritten (applies live for the current session).
  - ad **command palette** — press **Ctrl+K** anywhere to open a searchable palette (type to filter, ↑/↓ + Enter, or click): jump to any page, **start a timer on any project**, **stop a running timer** (routes through the normal stop dialog on the Time page, so comment / project re-assign / stop-time all still apply — even when triggered from another page), sync DevOps incrementally, or back up the database (same folder/keep-10 as Settings). Timer actions update the nav-bar pills and the Time page immediately. Also: **Go to Board — Kanban / Hierarchy view** (jumps straight into either board view) and **Add Epic / Feature / User Story** (the add dialog opens right over whatever page you're on — no navigation — with the type pre-selected and the board's remembered customer seeded; types come from the tracker provider's hierarchy, and a successful add refreshes an open board). Inside the SQL query editor Ctrl+K remains the comment chord; the browser's own Ctrl+K is suppressed elsewhere. Typing **`#`** switches the palette into **work-item find-mode**: the same matching as the board's search (all words, case-insensitive, incl. the parent/ancestor chain) but across ALL customers, types and states (closed included, shown greyed with the customer's colour dot; newest-changed first, capped at 12); Enter opens the item's full dialog (description, comments, Open-in-DevOps) without navigating anywhere. The command list itself never grows — work items only appear behind the `#` prefix.
  - rf hierarchy nodes are now coloured by **board column** instead of by type — "everything active = green" hid exactly what the board shows, so In Progress / On Hold / New etc. each get a colour (deterministic palette, cycled for many columns), items in a done-token column or done state grey out, and column-less items show neutral slate. The legend is now **dynamic**, built from the same colour map for the currently visible slice (customer / focus / show-closed), so it always matches the graph. Item type still reads from tree depth.
  - ad create work items from the Hierarchy view — the hierarchy toolbar gains a ＋ button, so a filtered subtree no longer forces a round-trip back to the Board to add something. When a node is focused, the new item is **pre-parented under it** and defaults to the next level down (focused Epic → new Feature, focused Feature → new User Story, with the Parent dropdown pre-selected); whole-tree or leaf focus opens the normal add form. The graph redraws immediately after a successful add.
  - ad **query-editor skins** — pick the SQL editor's colour scheme from ~45 CodeMirror themes (Settings → Theme, with a live preview). Saved per user, so everyone sharing an instance keeps their own; the editor applies it on the next visit.
  - rf the **Info page is now Documentation** — renamed in the nav (with a book icon), the first tab is **Guide**, the contacts tab says **Tracker Contacts**, and the internal **Todo** tab is gone (the todo list stays where it belongs, as the pinned Notepad note). The guide itself got a refresh: requirements before run commands, a new **Reports** section, and the tracker-contacts doc rewritten for the current Settings UI and both tracker types.
  - rf **per-customer billing rounding removed** — it only ever seeded the Reports rounding input, and only when exactly one customer was selected; the global default (Settings → Data) plus the on-page override cover the same ground without an extra field on every customer form. The `billing_round_minutes` column is dropped automatically at startup (SQLite < 3.35 leaves it in place, harmlessly).
  - ad **tracker token expiry warnings** — trackers get an optional **Token expires** date (add/update forms, prefilled on update); when set, opening the app warns once a day per browser from 30 days out (amber, turning red at ≤ 7 days or past due) that the PAT / API token needs renewing — so a tracker stops syncing loudly instead of silently. The toast is sticky (stays until dismissed), and typo'd dates are rejected at save time.
  - fx the command palette's **Add commands no longer lag a tracker change** — linking/unlinking a customer's tracker now reflects in the palette on its next open (it read a per-client engine reference that only refreshed on page navigation); also its "Go to Data Input" ghost command is gone (the path has been a dropdown menu, not a page, since the Data Input page retired).
  - ad **`==text==` highlights** in markdown — renders as a yellow highlight in the notepad and all description previews (the stored markdown keeps the `==` markers, so trackers show them literally).
  - fx markdown **images now stay inline** — an image on the same line as a list bullet (or mid-sentence) no longer drops to its own row (Tailwind's global img reset made every image block-level inside rendered markdown).
  - fx the notepad sidebar **remembers which groups are collapsed** (per user, across page swaps and restarts) instead of re-opening everything on every visit.
  - fx the board's **add dialog no longer shows mixed option lists on first open** — state / assigned-to / contact / parent dropdowns previously showed their static fallback (all trackers' values combined) until the work-item type was toggled, and the Initial Board Column list loaded the default type's board (in Azure every backlog level has its own board, so a Feature form showed the Story board's columns); everything now loads for the selected customer and final type immediately.
  - ad **create a git branch from a work item** (Azure DevOps) — a branch button in the card dialog creates the branch in Azure Repos from a chosen source branch's tip and links it to the item's Development area, exactly like DevOps' own "create branch" button. Repo (project's repo preselected), branch name (`story/123-title-slug` suggested) and source branch (repo default prefilled) are all editable. Needs a PAT with *Code: Read & Write* scope — a missing scope surfaces as a clear message, not a silent failure; Jira hides the button (its branches live in Bitbucket/GitHub, outside the Jira API). The naming is configurable per tracker **and type** via a **Branch name template** in the form-defaults card (`{{type}}`, `{{id}}`, `{{title}}` — e.g. `feat/{{id}}-{{title}}`), and the add form gains an **Auto-create git branch** switch — enabling it reveals an editable branch-name template and a base-branch dropdown listing the target repo's branches (default branch preselected), and the linked branch is created right after the item.
  - ad **Report a bug / Request a feature** — buttons in Settings → Data → About (and matching command-palette entries) open GitHub's new-issue form prefilled with the right label, a report template, and the environment line (app version, Docker vs direct) that reports always need. No tokens, no API — the user reviews and submits in the browser.
  - ad **description templates are editable in the app** (Settings → Trackers → "Description templates") — the markdown scaffold preloaded into a new work item's description, per level (Epic / Feature / User Story / …), with a markdown editor, per-level reset to the shipped default, and unsaved edits kept while switching levels. Saved to `config/description_templates.yml` (merged over `config_ui.yml` at load, so the commented main config is never rewritten). Templates now use explicit **`{{placeholders}}`**: `{{today}}` for the creation date, `{{source}}` / `{{contact_person}}` (alias `{{contact}}`) for the dropdown-synced lines — the sync follows the placeholder's line wherever it's moved or relabelled, several placeholders can share one line, and the old hardcoded `**Source:**`/`**Contact:**` convention still works as a fallback for templates without placeholders; an unknown placeholder stays visible instead of vanishing.

### 5.0.4 (2026-09-01)
- **Features**
  - ad manage individual time entries from the Time Tracker — right-click a project row → "Manage entries" lists the completed entries in the selected date range with inline edit (start / end / comment) and delete, so fixing a wrong time or removing a stray entry no longer needs the query editor. Edits recompute `total_time`/`cost` via the update trigger; new `update_time_entry` / `delete_time_entry` DB helpers (keyed by `time_id`).
  - fx image insert (Insert-image button + paste-to-upload) is now available when **creating** a DevOps work item, not only when updating one — closes the gap in the board's add dialog. Since the customer is chosen in the add form (and can change), the upload target resolves at upload time and the paste handler's customer stays in sync as the selection changes.
  - ad re-assign a time entry's project when stopping a timer — the stop dialog now has a Project dropdown (the customer's projects; defaults to the one the timer ran on), so an entry started on the wrong project (e.g. "generic" → "specific task") can be moved on save without a trip to the query editor. Moves the denormalized `project_name` too so reports stay correct; `total_time`/`cost` are recomputed and unchanged (same customer/wage).
  - ad stop a timer at a past time — the stop dialog shows "Stop: now" with a small clock button that reveals a custom stop-time picker, so a forgotten running timer can be backdated instead of over-billing. Left untouched, the stop time is stamped when Save is pressed (not when the dialog opened); a manual value is rejected if it precedes the timer's start, and `total_time`/`cost` recompute from the chosen end. The symmetric counterpart to the existing "Start from past time".
  - ad search box on the DevOps Board — filter the current board (selected customer + type) by a case-insensitive substring across each card's title, assignee, state, board column, #id, and its **ancestor chain** (parent → … → epic, by id + title, so searching a parent's key/name surfaces its children). Debounced, clearable. An **"Incl. done"** toggle (remembered per user) also searches Done/closed items, surfacing matches in their columns while a search is active (it won't flood the board otherwise). Note: descriptions aren't in the local cache so they aren't searched.
- **Major changes**
  - rf pluggable tracker architecture (prep for Jira & co. — no behavior change): new `src/trackers/` package with a `TrackerProvider` contract (connect, fetch work items as the canonical DataFrame, board moves, create/update, comments, attachments, `type_hierarchy()`, `capabilities()`) and a provider registry. Azure DevOps is now the first module (`AzureDevOpsProvider`, key `devops`): the org-URL building, `System.*` field mapping, and PAT attachment fetches moved out of `DevOpsManager` into it, leaving the manager a provider-neutral per-customer multiplexer. New auto-migrated `customers.integration_type` column (default `'devops'`) selects each customer's provider — different customers can use different trackers once more modules exist. The board's work-item type chips/seeding now come from the provider's `type_hierarchy()` instead of hard-coded Epic/Feature/User Story.
- **Minor improvements**
  - fx Ctrl+Enter in the query editor no longer also inserts a newline into the SQL — the keypress is intercepted before CodeMirror sees it and only runs the query (F5 / Ctrl+Enter outside the editor unchanged).
  - ad Visual-Studio-style comment chord in the query editor: **Ctrl+K Ctrl+C** comments the selected lines with `-- `, **Ctrl+K Ctrl+U** uncomments (the built-in Ctrl+/ still works). Blank lines are left alone; the chord times out after 2 s.
  - fx the results grid's Ctrl+C row-copy no longer hijacks copying anything else while grid rows are still selected from an earlier click — copying from the row-edit dialog's fields (e.g. a description), from the SQL editor, or any selected text on the page now copies what you actually selected; row-copy only kicks in when nothing else is being copied.
  - rf Notepad's toolbar now wraps its title in the shared toolbar-group, so the page icon + title spacing matches every other page (it was sitting a full gap width apart).

### 5.0.3 (2026-08-11)
- **Features**
  - ad per-customer fields (auto-migrated): **expected work %**, a **billing-rounding** override, and an **indicator colour**. Editable in Add Data (add/update customer) and via the query-editor row dialog; the "Wage" label is now "Hourly rate" (UI only — the `wage` column is unchanged). On Reports, the utilisation target derives from the selected customers' expected % (summed; all customers when none selected) and billing rounding is applied automatically from a single selected customer's setting (or the global default) — no manual toggle. The indicator colour is used throughout: a dot on the board's customer tabs and on time-tracker customer cards, a left-edge tint on board cards, a filled customer badge in the work-item dialog, and — when exactly one customer is selected on Reports — the accent for that customer's trend + cumulative charts. The "Hours by customer", "Hours by project", and "Top work items" bar charts are always coloured per customer (each project / work item resolves to its customer's colour).
  - ad Reports customer filter is now a **multi-select** (pick any set of customers, or none for all) whose selection is **remembered per user** as the default view.
  - ad Reports page: a visual time-analytics dashboard (ECharts, no new deps) — stat tiles (hours / amount / entries / active days / % of target) each with a period-over-period ▲▼ delta; a daily hours trend with a rolling-average line; a cumulative-hours line with a utilisation target reference (100% = target hours/day × workdays × target%); and hours-by-project, hours-by-customer, and top-work-items (by git_id) bar charts. Filter by customers (multi-select) + period (Day/Week/Month/Year/Custom). Periods are to-date (Month = MTD vs the previous month's first N days). Hours count still-running timers up to now (coalesce(end_time, now)), not just stopped entries. A **Rounding** control picks the billing-rounding basis — off / per entry / per work item / per project / grand total — plus a **"round up to (min)"** increment input (seeded from a single selected customer's setting, editable, remembered per user). Rounds **up** by default (billing convention; `time_settings.rounding_mode` can switch to nearest/down). Applied to the billable tiles + CSV only; charts and the live Time Tracker always show real tracked hours, and nothing is ever written to the DB (display-only). New `time_settings` config (rounding, currency, target hours/day + %).
  - rf merged the Hierarchy view into the Board page. The Board toolbar gains a "Board | Hierarchy" toggle; the two views share the selected customer (remembered per user). The standalone Hierarchy page, its `/hierarchy` route, and its nav entry are removed — `hierarchy_page` became an embeddable `create_hierarchy_view()`.
  - ad database backup (Settings → "Backup" in the toolbar): "Backup now" writes a consistent copy to a `backups/` folder next to the database (keeps the last 10) and "Download" saves one via the browser. Uses SQLite's online-backup API (`Database.backup_to`), safe while the app is running — never a raw file copy.
  - ad image support in the markdown editors: an Insert-image button (opens the file picker directly — no dialog) and paste-to-upload. Notepad images save into the note's assets folder; DevOps work-item descriptions upload images as DevOps **attachments** (the returned URL is embedded, so it renders in Azure DevOps). New `DevOpsClient/Manager/Engine.upload_attachment` + `/upload_devops_image` endpoint.
  - ad markdown formatting toolbar on every markdown editor: bold/italic/inline-code (wrap selection), bullet/numbered/task-checkbox lists, heading, quote, code block, and link — each transforms the current selection in the editor (block marks toggle on/off), so the markdown syntax is discoverable without typing it.
  - ad markdown-table builder: a "Table" button on every markdown editor (DevOps descriptions, notepad) opens a grid dialog — set rows (up to 30) / columns (up to 8), fill cells, pick per-column alignment (shown live in an HTML preview), then either Insert at the editor's cursor (via the CodeMirror view, kept in sync) or Copy to clipboard. Paste an existing table into the dialog to edit it. Core `build_markdown_table` / `parse_markdown_table` are unit-tested (alignment, pipe/newline escaping, ragged rows, build↔parse round-trip).
  - ad multi-project support per customer: a `devops_project` column (auto-migrated) lets a customer target a specific project in an org that has several, instead of always the alphabetically-first. The customer "Update" form gains a Project dropdown populated from the org's live project list (preselecting the current choice); connect() falls back to the first project, so existing customers are untouched. Changing it re-inits the DevOps engine.
  - ad DevOps work-item picker for Git ID everywhere it's edited — Add Data "Add project" & "Update project", and the query-editor row-edit for `time` and `projects` rows. A searchable dropdown of the relevant customer's active work items (pick one instead of typing a raw id); falls back to manual entry when DevOps is offline. New `devops_id` dynamic-widget type + `DevOpsEngine.get_work_item_options`.
  - ad draggable divider in the query editor to resize the query input vs. the results grid (position remembered per user)
  - ad work-item comments to the devops dialog (board card click + hierarchy node click) - view existing comments and post new ones - plus an "open in azure devops" link
  - ad interactive hierarchy - click a node to view/edit its fields, description and comments in a dialog
  - ad informative hierarchy nodes - progress rollups on epics/features ("144 of 154 done") and done items greyed out, with a legend entry
  - rf hierarchy nodes look nicer - rounded borderless shapes with a soft shadow to match the app's cards
  - rf board + hierarchy toolbars now use the app's labelled toolbar-group layout (icon + page title, uppercase section labels, dividers) to match the other pages; hierarchy's layout direction is now chip buttons matching the board's type chips (shared segmented_chips component)
  - rf board cards are now rounded and borderless with a soft shadow (matching the app's cards / hierarchy nodes), and column headers use a consistent semibold title + subtle count
  - rf route board + hierarchy muted text through the theme's muted token, and "done" indicators through the theme's positive colour, so re-theming propagates (no more hardcoded text-grey-* literals)
  - rf devops comments - newest first, with the add-comment box above the thread
  - ad devops hierarchy page - epic/feature/user-story tree rendered as a mermaid graph, per customer, with a "show closed" toggle, zoom controls, a scrollable viewport, a focus selector to drill into a single epic/feature's subtree, a colour legend, a top-down/left-right layout toggle, and visible arrows
  - fx hierarchy nodes rendering empty for titles with special characters - "[ref:...]" metadata tags are stripped and node labels are now whitelisted to letters/digits/space/.,:- so no mermaid-breaking character (()[]{}<>|"/+%?! etc.) can survive
  - fx hierarchy large trees opening as an unreadable 170-node scatter - customers with many items now open focused on the first epic (a tight subtree); small trees still open whole, and "Whole tree" stays in the focus dropdown
  - fx hierarchy nodes rendering as empty boxes despite valid text - mermaid now draws labels as native svg text (htmlLabels:false) instead of html in a foreignObject, which blanked out at certain positions (especially under the zoom transform)
  - ad delete option for tasks (delete button in the task update panel, with confirmation)
  - ad auto re-initialize devops when a customer's pat token / org url is added or changed (no app restart needed)
- **Major changes**
  - fx run all azure devops api-calls in worker threads - ui no longer freezes during syncs, board dialogs or form saves
  - rf remove dead scaffolding code (broken services, unused engines, events and devops methods)
- **Minor improvements**
  - ad indicator in software to warn/notify user if they are running a older version of the software (compares the local `pyproject.toml` version against `main`'s using a proper semver check — so 5.0.10 > 5.0.2, and a local build ahead of main never shows a false "downgrade")
  - fx task creation reporting success even when the insert failed
  - fx settings page crashing when devops is not configured
  - fx event-handler leaks when re-visiting tasks/log/notepad pages
  - fx note rename overwriting existing notes with the same title + ad delete confirmation
  - fx task update form breaking on titles containing quotes (parameterized dynamic queries)
  - fx daily 2am devops sync waiting an extra day when app started between 00:00-02:00
  - fx devops cache updates hitting the wrong customer on work-item id collisions
  - fx markdown preview css leaking styles into the rest of the app
  - fx "text" form fields rendering single-line (now multiline, affects task description)
  - fx bind to 127.0.0.1 by default + per-install random storage secret (set HOST in .env for lan access)
  - ad db busy_timeout + consistent locking (avoids "database is locked" with multiple tabs)
  - ad auto-extension of dates table horizon (weekly/monthly reports would go blank after 2030)
  - ad live theme apply on save + correct reload hint (ctrl+r, f5 is reserved for query editor)
  - ad board/time pages now auto-refresh after devops syncs and data edits (wired up existing events)
  - fx pin python 3.11 via .python-version + declare missing direct deps in pyproject (dotenv, pyyaml, requests, pygments)
  - rf time-tracker midnight day-view rollover now uses the shared, unit-tested next-occurrence helper (verified timing; the refresh logic was already correct)
  - rf share one db connection across all browser tabs (was one connection + schema init per tab)
  - ad schema auto-migration on startup - adds missing columns and recreates missing/outdated triggers from one source of truth (replaces the temp devops migration)
  - fx backdated manual time entries now get the bonus rate valid on the entry date (was: today's rate)
  - fx scripts now read DB_NAME from .env like the app (scanned a nonexistent database before)
  - ad confirmation dialogs on the settings reset buttons
  - fx "All-Time" range now starts at the first recorded entry (was hardcoded 2000-01-01)
  - fx log page filter no longer drops client-local entries
  - rf misc cleanup - form loads awaited instead of sleeps, cached form data sources, theme re-resolution by content, temp-file cleanup, removed unenforceable task foreign keys
  - rf remove the legacy form factory (~700 lines) - all forms now render via the dynamic widget system (ad datetime widget type to cover the last gap)
  - fx restore conditional field visibility in devops forms (source/contact/parent now hide again based on work item type - silently broken since the board rework)
  - rf split helpers.py into ui_styles.py + markdown_utils.py, mv task card component into tasks page
  - fx updating a customer/project without passing devops credentials/git-id no longer wipes them
  - fx notepad checkbox clicks not toggling the markdown (dispatcher state was silently copied by app.storage.client)
  - ad local regression test suite (66 tests, `uv run pytest`) covering the schema/db, forms, markdown, events and devops logic changed in this release
  - fx stop uv rebuilding worktimer as a package on every sync (`package = false`) - fixes the intermittent "Access is denied" on the dist-info inside OneDrive

### 5.0.2 (2026-06-01)
- **Major changes**
  - ad new boards tab to be new devops/kanban base
  - ad easier way to move items between columns in devops + see work item descriptions and info
  - mv devops logic from data-input tab to new devops tab
- **Minor improvements**
  - ad safety checks to db-operations
  - ad missing logging to code (change print -> logger)

### 5.0.1 (2026-04-30)
- **Minor improvements**
  - ad support for syntax-highlighting in markdown viewers
  - ad support for checkboxes in markdown viewers
  - ad active-timer indicator in navigation bar
  - ad better small screen support
  - ad support for starting timers in post
  - rf simplifed time_tracking code
  - up notepad colors/icons/external documents are now defined in config files
- **Bug Fixes**
  - fx issue where drop-downs do not auto-set defualt values
  - fx issue where notepad markdown had issues on different browsers
  - fx issue where summing total time per customer did not include scd2 historic data

### 5.0.0 (2026-04-06)

- **Architecture — complete rewrite**
  - Per-client `AppCore` orchestrator: each browser tab gets its own isolated app state
  - Multi-client support — a single user can have multiple tabs open simultaneously without state conflicts
  - Event-driven UI updates via `EventBus`; components subscribe to events rather than polling
  - SPA sub-page routing: all pages pre-loaded, navigation happens without full page reload
  - Persistent page state across navigation (scroll position, selected items, etc.)
  - Config loading centralised in `AppCore._load_configs`: theme, UI, data, DevOps contacts all reloaded per client

- **UI**
  - Complete visual overhaul — cleaner, simplified layout across all pages
  - Consistent page height and card sizing (previously hardcoded per page)
  - Cleaned up and consolidated `config_ui_styles.yml`

- **Settings — complete redesign**
  - New VS Code-style sidebar navigation replacing the old tab bar
  - **DevOps Contacts** — manage customers, contacts, and assignees entirely from the UI; no more manual YAML editing
    - Accordion sidebar with per-customer sub-list
    - Chip-based add/remove for contacts and assignees in a tabbed detail panel
    - Default assignee picker now works correctly and is persisted
    - Add/delete customers directly from the sidebar; reset button restores bundled template
  - **DevOps Tags** — full add / edit / delete / reset from the settings UI
  - **Theme** — live colour picker with inline swatches on all colour fields; save then refresh to apply
  - DevOps **Incremental** and **Full Sync** buttons in the toolbar to force updates

- **Theme & Styling**
  - New `config_theme.yml` — full colour scheme customisation without touching code
  - Quasar CSS variables and Tailwind token resolution managed automatically

- **Notepad — new page**
  - Markdown notes stored as `.md` files under `data/notes/`
  - VS Code-style sidebar: assign group, colour, and icon per note; pin notes to top
  - Click rendered content to enter split editor + preview mode; press Escape to return
  - Auto-saves on edit with debounce
  - Paste images directly into the editor
  - External `docs/todo.md` always pinned and editable in-app

- **Log**
  - Filter log by level (Info / Warning / Error)
  - Export log to file
  - Clear log button

- **DevOps**
  - Added: Can now set board column of new and existing devops items
  - Fixed: application now recovers and reconnects if internet is unavailable at startup
  - Fixed: DevOps integration now auto-enables when the first customer with a PAT token is added (no restart required)
  - Fixed: tags defined in config file now propagate correctly to DevOps work items

- **Time Tracker**
  - Right-click a project row to add an extra time entry without starting/stopping a live timer
  - Active timer is now clearly marked with an animated indicator on the project card

- **Query Editor**
  - Non-SELECT queries (CREATE, ALTER, UPDATE, DELETE) now show a success/info notification on completion instead of silently returning nothing
  - Toggle edit mode on query results; when disabled, rows can be copied to clipboard in CSV format

- **Bug Fixes**
  - Settings changes (theme, contacts) now trigger refresh of dropdowns on the Data Input page
  - Dropdowns no longer show all options when the parent field is blank — they stay empty until a parent is selected
  - Default assignee is now correctly applied when creating DevOps work items

### 4.0.3 (2026-01-17)
- **Minor improvements**
  - Added so devops table is created if not present on program startup
- **Bug Fixes**
  - Fixed bug where adding customers with wage=0 did not work
  - Fixed bug where devops changes were not auto-triggered by incremental refreshes of devops data
  - Fixed bug where adding new projects to existing customer did now always auto-trigger UI-update

### 4.0.2 (2025-12-17)
- **Minor improvements**
  - Top navigation bar is now locked at top of screen
  - When logging devops-id to task, only New and Active items are shown
  - rewrote loging to be simpler and follow standard python logging
  - Switched log to use ui.log with better futureproofing + auto-scroll function
  - Added scrollable feature to time tracker customer card and made it a bit more compact
  - Active timer icon is now more responsive and triggers directly
  - Added option to resort customers and projects in time-tracker
  - Added new scehma-fixer function to automatically loop over db, and find any missing columns and or triggers with option to auto-apply them
  - Fixed bug where one could not update a old time via ui if comment was blank

### 4.0.1 (2025-11-26)
- **Centralized Settings**
 - Environment variables and other global settings are now stored in `.env` file to ensure both Docker and Python code can use the same values - Previously these were stored in both a `config_settings.yml` file for python and a `docker-compose.yml` file for Docker.
- **Bug Fixes**
  - **Timezone issue** - Timezone used by application is now specified in dockerfile. Now defaults to Stockholm/Sweden instead of UTC-0.
  - **Customer changes w. Devops** - Code previously attempted a devops refresh after adding or updating a customer. This crashed the program if no devops customers existed. Added catch to only run if needed.
  - **Docker db-initialization** - Code previously crashed if db-initializing proceeded via Docker as mounted file created a directory instead of sqlite file. Docker now mounts a directory instead in which the code generates the db. 
  - **Adding Customer Wage** - Fixed issue where float input fas used, is now corrected to int.
  - **Adding Tasks** - Fixed bug where `Assigned To` was a drop-down selection without values. Is now a input for text instead.
  - **Updating Tasks** - Fixed bug where `Status` and `Priority` in were not set correct when updating. Before the current value was used as options instead of default-option, and the correct options were removed. Now standard options are shown and selected values is used as default.
  - **Deleting Tasks** - Fixed bug where deleting tasks only set status to "Completed" instead of actually removing them.


### 4.0.0 (2025-11-17)
- **Rewritten UI interface** - Complete rewrite with NiceGUI as a locally hosted web application
  - **Full-width compatible layout** - Cleaner, modern design that adapts to screen width
  - **Color-coded query editor** - Syntax highlighting for SQL queries
  - **Multirow text input** - Better support for long-form text entry
  - **YAML-driven configuration** - Add new entries without code changes via config files
  - **Centralized UI styling system** - All UI styles managed through `config_ui_styles.yml` for consistency
  - **Modern log viewer** - Redesigned log window with dark theme, monospace fonts, and terminal icon
- **To-Do System** - Built-in task management (non-DevOps)
  - **Task tracking** - Store tasks with descriptions, due dates, priority, and status
  - **Card and table view modes** - Toggle between visual card grid and detailed table view
  - **Task visual customization** - Customer/project icons and colors via `task_visuals.yml`
  - **Priority and status filtering** - Sort tasks by due date, priority, status, customer, or project
  - **Inline task editing** - Click cards to switch to view/edit mode
- **Query Engine Enhancements**
  - **Database-stored queries** - Standard queries now in database instead of hardcoded
  - **Custom query management** - Save, update, and delete user-defined queries
  - **Query result row editing** - Edit individual rows directly from query results
  - **Syntax validation** - Real-time SQL syntax checking before execution
- **DevOps Engine Improvements**
  - **Local work item cache** - Store epics, features, and user stories for faster UI response
  - **User story dropdown** - Replace ID input with searchable dropdown when ending tasks
  - **Work item creation** - Create user stories, features, and epics directly from the program
  - **Automatic sync** - Full and incremental DevOps loads run automatically
  - **Contact management** - YAML files for employees and customer contacts for dropdown simplification
  - **Markdown preview** - Live preview of formatted descriptions when creating work items
  - **Parent work item linking** - Automatically link user stories to features/epics
- **Database Tools**
  - **Schema comparison** - Compare current db with old db files for migration planning
  - **Database script runner** - Execute SQL on any db file and save results for migration
- **Docker Support**
  - **Containerized deployment** - Run via Docker for fully independent solution
- **Info & Documentation**
  - **In-app documentation** - FAQ and README visible within the program
  - **Enhanced logging** - Separate logs per engine (DevOps, QueryEngine, WorkTimer) with source tracking
- **Code Architecture & Quality**
  - **Modular UI structure** - UI split into separate modules (time_tracking, tasks, query_editor, add_data, utils)
  - **Generic form builder** - `EntityFormBuilder` and `DataPrepRegistry` pattern for DRY form generation
  - **Centralized helper functions** - Eliminated 250+ lines of duplicate code through helper consolidation
  - **DataFrame validation helpers** - Reusable functions for checking empty DataFrames
  - **Standardized save handlers** - Generic save button system reduces form boilerplate
- **Bug Fixes**
  - **Add-data column values** - Fixed multiple issues with incorrect column value handling
  - **Customer ID propagation** - Updating customer IDs now propagates to existing projects
  - **Card layout conflicts** - Removed conflicting CSS classes in card padding styles

### 3.0.1 (2025-09-15)
- Added total counts on time in weekly and monthly selects
- Added UI color customization
- Revamped UI to use tabs and less collapsing headers
- Added keyboard shortcuts to query + log
- Cleaned up UI also in query window
- Added simplified method to re-enable old customers and projects
- Closing query now automatically redraws UI (in case changes were made that affect customers, projects, times, etc.)

### 3.0.0 (2025-06-26)
- First official release
- Fixed long-standing bug with customer headers auto-closing on minimization of the program
- Message popup now supports multiple types: error, info, etc.
- DevOps connector throws better error on failure to connect
- Error/Info and edit popups are now centered on screen upon creation
- Added argparse support: `--db {db_name}` to allow running code with multiple databases
- Added option for startup checks on db. Currently only checks if a bonus is added or not
- Newlines are now kept when writing to DevOps
- When adding or updating customers, org-url and pat-token can now be entered directly
- Fixes datepicker not visually resetting every midnight
