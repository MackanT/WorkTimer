# Staging — the WorkTimer server

**What it is:** the hosted WorkTimer on the Hetzner box ([server_setup.md](server_setup.md)):
one WorkTimer on Postgres for **several users**, each signing in through
**Cloudflare Access** and seeing only their own data (row-level security).
This file is the server's runbook: setting it up, updates, backups and
restores, monitoring. The name is historical: the server began as the
Phase 5 staging copy that ran beside 5.x, and `scripts/staging.sh` kept the
name.

> **No secrets in this file** (the repo is public). Passwords are generated on
> the server and live only in its `/opt/worktimer/.env`.

- **Reached at `https://worktimer.<your domain>`**, through Cloudflare
  Access ([hosted.md](hosted.md), set up after the steps below):
  `cloudflared` connects out to Cloudflare, so the server listens on nothing
  new, and the app checks every request's Access token itself. Your SSH
  tunnel (`http://localhost:18080` while `ssh worktimer` is open) reaches the
  app too, but once sign-in is on it shows "Not signed in": it is for
  administering the server.
- **A test copy** beside it (`/opt/worktimer-test`, from 6.4.1): every
  release runs there first, on a copy of the live data, before it is merged
  and deployed; `staging.sh up` refuses code it has not run. Below, under
  [Every release: the test copy first](#every-release-the-test-copy-first).
- **Tracker tokens** are stored encrypted with the server's own key
  (`data-pg/.pat_key`), which you keep in your password manager (below,
  under Backups).
- **Backups:** the `backup` service backs the whole database and every
  user's notes and settings up daily into `/opt/worktimer/backups-pg`
  (newest 14, and each month's first for 12 months) —
  `scripts/pg_backup.sh`, below.
- **From 5.x:** the weekly import and its gate below are how the server's
  numbers were checked against 5.x before it became the official WorkTimer;
  after `staging.sh official`, `import` refuses. A colleague who joins brings
  their 5.x data in through the app ([hosted.md](hosted.md), A colleague
  joins).

---

## Once: set the server up

As root on the server (`ssh worktimer`):

```bash
# Docker from Ubuntu's own packages (patched by unattended-upgrades)
apt-get update && apt-get install -y docker.io docker-compose-v2 docker-buildx

# The code: main, read-only from GitHub
git clone --branch main https://github.com/MackanT/WorkTimer.git /opt/worktimer
cd /opt/worktimer

# Secrets, generated here and never shown (root-only file)
umask 077
cat > .env <<EOF
POSTGRES_PASSWORD=$(openssl rand -base64 24 | tr -d '/+=')
WORKTIMER_APP_PASSWORD=$(openssl rand -base64 24 | tr -d '/+=')
WORKTIMER_READONLY_PASSWORD=$(openssl rand -base64 24 | tr -d '/+=')
EOF

# The app runs as uid 1000, not root: its data folder must be that user's
install -d -o 1000 -g 1000 data-pg

scripts/staging.sh up --untested   # build, migrate, start app + backups
```

(`--untested`: a new server has no test copy yet, nor live data to give
one. Later updates go through the test copy, below.)

Then set up the sign-in, as [hosted.md](hosted.md) describes (a domain,
the Cloudflare tunnel and Access): from then on everyone opens
**https://worktimer.<your domain>** and signs in. Until then the app runs
single-user and only your SSH tunnel reaches it (`ssh worktimer`, then
http://localhost:18080).

Recommended in the Hetzner console: a **Cloud Firewall** allowing inbound
port 22 only (the server listens on nothing else anyway).

Once the app has started, save its token key in your password manager
(below, under Backups).

## Once: the first update where the app is not root (6.4.0)

From 6.4.0 the app runs as the user `worktimer` (uid/gid 1000) instead of
root, but everything it wrote into `data-pg/` until then is root's: the token
key, notes, settings and saved preferences. Hand the folder over once, with
the app stopped so nothing new is written meanwhile, then update as usual:

```bash
cd /opt/worktimer
docker compose stop worktimer-pg
sudo chown -R 1000:1000 data-pg
scripts/staging.sh up
```

Skipped, the app can't read the token key or write notes, settings and
saved preferences. Only `data-pg/` needs it: the database is a Docker
volume, and the backup service still runs as root.

## Every release: the test copy first

A release reaches your users only after it has run on the **test copy**: a
second WorkTimer on the server, in `/opt/worktimer-test`, on a fresh copy of
the live data. It is its own compose project (`worktimer-test`) with its own
images, database and ports, single-user (no login: you are user 1, as on
live), on `127.0.0.1:8081` only. It has no backups, no monitoring pings, no
tunnel and **no tracker tokens**: it never syncs with DevOps or Jira or
writes to them — unless you ask for your own (`--my-tokens`, below). From
live it only reads (a dump, the files).

A single-user WorkTimer refuses a database people have signed in to — it has
no login — so the copy's `.env` holds `WORKTIMER_TEST_COPY=1`, the one
exception (6.4.2): the app starts anyway, as user 1, and says so in its log.
`test-copy.sh` writes that line; never set it on live.

The copy also runs the **new front end** (6.5.0, Phase B): its `.env` holds
`WORKTIMER_NEXT_UI=1`, which `test-copy.sh` writes too, so the pages moved so
far are at **http://localhost:18081/next/time** beside the old ones. Live's
`.env` stays without the switch until 7.0.0: there neither `/next` nor `/api`
exists, and users see no change.

**The routine**, from the live checkout (`ssh worktimer`, then
`cd /opt/worktimer`):

1. Push the branch (the pull request's), then put it on the test copy:

   ```bash
   scripts/test-copy.sh up feat/<name>
   ```

   It checks the branch out in `/opt/worktimer-test`, copies the live data
   in (a fresh dump of the database, and `data-pg/`'s files as a backup
   holds them: never the token key), clears every tracker token, builds,
   runs the branch's migrations on the copy and starts it. A running copy is
   replaced; whatever you entered there is gone. From 6.5.0 the build takes
   longer: the image first builds the front end in a Node stage (`npm ci`,
   then `npm run build`). `staging.sh up` builds the same way.
2. Try it at **http://localhost:18081** while `ssh worktimer` is open (the
   SSH entry's `LocalForward 18081 127.0.0.1:8081`,
   [server_setup.md](server_setup.md)), and the new front end at
   http://localhost:18081/next/time. A fix on the same branch: push, then
   `scripts/test-copy.sh up feat/<name> --keep` keeps the copy's data.
3. Merge the pull request, then deploy:

   ```bash
   scripts/staging.sh up
   ```

`staging.sh up` deploys only code the test copy has run: it compares the
file tree of what it would pull with the trees `test-copy.sh` recorded
(`/opt/worktimer-test/tested-trees.txt`). A merge of a branch that was up to
date with `main` has the branch's tree, so it passes. If `main` moved after
the test (another pull request merged), it refuses and names the commit:
`scripts/test-copy.sh up main`, check, then `staging.sh up`. For an
emergency fix, `scripts/staging.sh up --untested` deploys anyway.

**Tracker features** (the Board, the Hierarchy, the stop dialog's comment)
need a token. `scripts/test-copy.sh up <branch> --my-tokens` (6.4.3) keeps
**your own** — user 1's — and copies the token key that opens them;
everyone else's are cleared as always. From then on the copy syncs with your
real boards and **its writes are real**: a card dragged there moves on your
board, a comment lands on the work item. Use throwaway work items, and
`test-copy.sh down` (or a copy without `--my-tokens`, which replaces the key
and the tokens) when you are done. `--keep` copies nothing, so it doesn't go
with `--my-tokens`.

| | |
|---|---|
| `scripts/test-copy.sh up <branch> [--keep \| --my-tokens]` | the branch on the test copy; `--keep` keeps its data, `--my-tokens` keeps your own tracker tokens (above) |
| `scripts/test-copy.sh status` | what runs, on which code, and the last copy from live |
| `scripts/test-copy.sh down` | stop it (its data stays until the next copy) |
| `docker compose -f /opt/worktimer-test/docker-compose.yml logs -f worktimer-pg` | its log |

**Once (6.4.1):** the release that brings the test copy can't run on one
first, so it goes live with `--untested`; then start the copy on `main`:

```bash
cd /opt/worktimer
scripts/staging.sh up --untested
scripts/test-copy.sh up main
```

and check it at http://localhost:18081 (add the `LocalForward 18081` line
to your SSH entry first). The live images keep their names; the copy's are
`worktimer-app:test` and `worktimer-backup:test`.

**Once (6.5.0):** `test-copy.sh up` runs live's script, not the branch's, and
until 6.5.0 is live that script doesn't write the switch. Add it by hand to
the copy's `.env` (there since the copy's first start) before the first copy
of 6.5.0; that file is written once, so the line stays for every later copy:

```bash
cd /opt/worktimer
echo WORKTIMER_NEXT_UI=1 >> /opt/worktimer-test/.env
scripts/test-copy.sh up <the 6.5.0 branch>
```

Without it the copy runs, but http://localhost:18081/next/time answers 404.

## Every week: import and compare

On your PC, from the WorkTimer checkout, with 5.x running as usual:

```powershell
uv run python scripts/push_to_staging.py --with-tokens   # or without, for no tokens
```

It takes a consistent snapshot of `data/worktimer.db` (SQLite's backup API —
safe while 5.x runs), copies it (and with `--with-tokens`, 5.x's
`data/.pat_key`) to the server, and runs `scripts/staging.sh import` there:
the importer replaces staging's data with the snapshot, deletes the copies,
restarts the app (reload the browser) and prints

- per customer: entries, hours and cost, 5.x and v6 side by side;
- per month (`--check-reports`): the Reports page's hours, cost, entries and
  days, computed by each version's own report queries;
- a last line `RESULT: match` (exit 0) or `RESULT: MISMATCH` (exit 3).
  A file problem (data v6 refuses) stops before anything is replaced, with
  the SQL to fix it in 5.x.

The importer runs in the app's container as uid 1000, so the files copied
into `data-pg/import/` must be readable by that user. A server whose sftp
umask is 077 (scp copies through sftp) leaves them readable by root only, and
the import fails: `push_to_staging.py` therefore makes them readable
(`chmod a+r`) before it imports. Copying by hand, do the same, as in step 1 of
[Making it the official WorkTimer](#making-it-the-official-worktimer).

Each report is kept on the server in `/opt/worktimer/staging-reports/`, with
the commit that produced it. The snapshot is deleted once imported.

**The gate:**

```bash
ssh worktimer /opt/worktimer/scripts/staging.sh gate
```

passes when the last two reports both say `match` and name the same commit.
A mismatch is a bug to fix before going further; a fix in the billing path
restarts the count (the next two imports must match on the new code).

## Other commands

| | |
|---|---|
| `scripts/staging.sh status` | containers, whether official, and the latest reports' results |
| `scripts/staging.sh up` | update: pull the checked-out branch (`main`), rebuild, restart — the data, settings and saved preferences stay. Only code the test copy has run (above); `--untested` for an emergency fix |
| `scripts/test-copy.sh up <branch>` | the branch on the test copy, on a fresh copy of the live data (above) |
| `scripts/staging.sh official` | make this the official WorkTimer (below); imports are refused from then on |
| `docker compose logs -f worktimer-pg` | the app's log |
| `docker compose run --rm backup pg_restore --list /backups/<file>` | inspect a backup |

## Backups

**On the server:** once a day the `backup` service writes into
`/opt/worktimer/backups-pg` ([scripts/pg_backup.sh](../scripts/pg_backup.sh)):

- `worktimer_<stamp>.dump` — the whole database, every user;
- `files_<stamp>.tar.gz` — the files in `data-pg/`: everyone's notes (with
  their images), settings and saved preferences. **Not** the token key
  (`.pat_key`), the preferences' `.storage_secret` or `.env`.

The newest 14 of each stay, and each month's first is also kept in
`backups-pg/monthly/` for 12 months (`BACKUP_KEEP`, `BACKUP_KEEP_MONTHLY`).
One extra backup now, e.g. before a risky change:

```bash
docker compose run --rm backup --once
```

**Off the server** — the server is the only live copy, so its backups must
not live only on it:

- **Hetzner Backups** (enabled 2026-09-29): in the Hetzner console, the
  server → *Backups*. An image of the whole disk once a day, the newest 7
  kept, about 20 % of the server's price. It holds everything, the token key
  and `.env` included: Postgres' Docker volume is a folder on that disk.
  (The console's "Volumes are not included" means Hetzner *Cloud Volumes*,
  extra disks — none is attached.) The images are **deleted with the
  server**: before deleting it, turn the one to keep into a snapshot.
  A manual snapshot (kept until deleted, about a cent per GB and month) is
  worth taking before big changes.
- **The token key** (`data-pg/.pat_key`, the key to everyone's tracker
  tokens): you keep it in your password manager —
  `ssh worktimer cat /opt/worktimer/data-pg/.pat_key` shows it. It is never
  pulled with the backups: they land in OneDrive next to the dumps, and a
  dump together with its key opens every tracker token. It doesn't change
  once the app has made it, so one copy is enough.
- **Copies on your PC:** from the WorkTimer checkout,

  ```powershell
  uv run python scripts/pull_backups.py --to "C:\Users\<you>\OneDrive\WorkTimer-backups"
  ```

  copies each backup not already there — dumps, file archives and the
  monthly ones (into `monthly\`). The newest 30 of each kind stay, and every
  monthly one (`--keep`, `--keep-monthly`); a OneDrive folder adds a cloud
  copy. To run it daily: Task Scheduler → *Create Basic Task* → daily, some
  time after lunch (the backup is written around midday) → *Start a
  program*: `uv`, arguments `run python scripts\pull_backups.py --to "<that
  folder>"`, *Start in*: the checkout folder.

**How far back:**

| From | Reaches back | Brings back |
|---|---|---|
| Hetzner Backups | 7 days | the whole server |
| `backups-pg/` | 14 days | the database and the files |
| `backups-pg/` inside the oldest Hetzner image | about 3 weeks | the same, via a temporary server made from the image |
| `backups-pg/monthly/` | 12 months, one per month | the same |
| The copies on your PC | as long as they are kept | the same; the token key is in your password manager |

A mistake found late is usually one user's: rather than roll everyone back,
restore an older dump into a scratch database, copy that user's missing rows
across, and drop it:

```bash
docker compose run --rm backup createdb worktimer_scratch
docker compose run --rm backup \
  pg_restore -d worktimer_scratch /backups/monthly/worktimer_<month>.dump
# ... compare and copy, as the admin ...
docker compose run --rm backup dropdb worktimer_scratch
```

**Restore** (as the admin; the app stopped so nothing writes meanwhile), on
the server in `/opt/worktimer`. This rolls **every** user back:

```bash
docker compose stop worktimer-pg
docker compose run --rm backup \
  pg_restore --clean --if-exists -d worktimer /backups/worktimer_<stamp>.dump
tar -xzf backups-pg/files_<stamp>.tar.gz -C data-pg   # the files too, if needed
chown -R 1000:1000 data-pg   # the app's user; archives from before 6.4.0 hold root's files
docker compose start worktimer-pg
```

`tar` can bring back one user's files only: add `./users/<key>` (or
`./notes ./config` for user 1). Files of the same name are overwritten;
newer ones stay.

From a copy on your PC (the server lost): set a new server up as above
(`staging.sh up --untested`), `scp` the dump and the file archive into its
`/opt/worktimer/backups-pg/`, then restore the same way. The token key is
not in the copies: while the app is stopped for the restore, put the one
from your password manager into `data-pg/.pat_key` (`chown 1000:1000`,
`chmod 600`) and the tracker tokens work again — without it everyone enters
their tokens again. Saved preferences start over either way. Checked
2026-09-29: a dump restored into a scratch database held every entry,
customer, work item, tracker token and security rule of the live one at
dump time.

## Monitoring

Two [Healthchecks.io](https://healthchecks.io) checks email you when the app or
the backups stop checking in:

| Check | Period | Grace | Pinged by |
|---|---|---|---|
| app | 5 minutes | 10 minutes | the app, every 5 minutes after checking the database; `<url>/fail` when the database did not answer |
| backup | 1 day | 2 hours | the `backup` service, after each backup; `<url>/fail` when the dump or the file archive failed |

Put their ping URLs in the server's `/opt/worktimer/.env`, then
`scripts/staging.sh up`:

```bash
HEALTHCHECK_APP_URL=https://hc-ping.com/<the app check's uuid>
HEALTHCHECK_BACKUP_URL=https://hc-ping.com/<the backup check's uuid>
```

Unset, nothing pings. The pings go out only and carry no data; nothing new
listens. One backup now (`docker compose run --rm backup
--once`) turns the backup check green without waiting a day.

Docker's own health check asks the app's `GET /healthz` every 30 s: 200 while
the app reaches the database. `docker compose ps` shows
`worktimer-pg` as healthy or unhealthy.

## Making it the official WorkTimer

When the server is to become your daily WorkTimer — reached from any
browser through Cloudflare Access ([hosted.md](hosted.md)) — the parallel run
ends. Once:

1. On the PC whose 5.x database is the one you use: close WorkTimer 5.x, then
   push that database a last time, with its tokens —
   `uv run python scripts/push_to_staging.py --with-tokens --db <path to its worktimer.db>`
   from a checkout, or by hand:

   ```powershell
   ssh worktimer mkdir -p /opt/worktimer/data-pg/import
   scp "<its data folder>\worktimer.db" worktimer:/opt/worktimer/data-pg/import/worktimer.db
   scp "<its data folder>\.pat_key" worktimer:/opt/worktimer/data-pg/import/pat_key.v5
   ssh worktimer chmod a+r /opt/worktimer/data-pg/import/worktimer.db /opt/worktimer/data-pg/import/pat_key.v5
   ssh worktimer bash /opt/worktimer/scripts/staging.sh import
   ```

   The `chmod` lets the importer, which runs as uid 1000, read the copies: an
   sftp umask of 077 on the server leaves them root's alone, and the import
   then fails. `staging.sh import` deletes both once it is done.

2. Check the report: `RESULT: match`, and no note that tracker tokens couldn't
   be read.
3. `ssh worktimer bash /opt/worktimer/scripts/staging.sh official` — from now
   on `import` refuses: it would replace everything entered on the server.
4. Stop entering time in 5.x; keep its database as a fallback. The nightly
   backups are on the server itself, so until they are copied off it, save a
   copy now and then with Settings → Download.

Updates later are `staging.sh up`: the database is a Docker volume, and what
Settings saves and the browsers' preferences are in `data-pg/`, so a rebuild
keeps them.
