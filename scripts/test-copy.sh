#!/bin/bash
# The test copy (docs/staging.md): a second WorkTimer on the server, beside the
# live one, where a branch runs on a copy of the live data before it is merged
# and deployed. Run it as root from the live checkout (/opt/worktimer).
#
#   test-copy.sh up BRANCH [--keep | --my-tokens]
#                       check origin's BRANCH out in /opt/worktimer-test, copy
#                       the live data in (a fresh dump of the database, and
#                       data-pg's files as a backup holds them: not the token
#                       key), clear every tracker token, then build, migrate
#                       and start it. --keep keeps the copy's data instead
#                       (while you fix the same branch). --my-tokens copies the
#                       token key too and keeps user 1's tokens, the owner's:
#                       the copy then syncs with and writes to their boards.
#                       Everyone else's are cleared, always. Once the app is
#                       healthy, the code's file tree is recorded:
#                       `staging.sh up` deploys only recorded trees.
#   test-copy.sh status what runs, on which code, and the last copy from live
#   test-copy.sh down   stop it (its data stays until the next copy)
#
# Single-user (no login: you are user 1), on 127.0.0.1:8081 only: reached
# through SSH (LocalForward 18081 127.0.0.1:8081, then http://localhost:18081).
# The new front end is on: the copy's .env gets WORKTIMER_NEXT_UI=1 (live's
# never does), so http://localhost:18081/next/time shows its pages.
# Its own compose project, images, database and ports. No backups, no
# monitoring pings, no tunnel, and no tracker tokens but (with --my-tokens) the
# owner's own; from live it only reads.
set -euo pipefail
live=$(cd "$(dirname "$0")/.." && pwd)
copy=${WORKTIMER_TEST_DIR:-/opt/worktimer-test}
# One line per start: date, time, branch, commit, file tree, and the data:
# copied, copied-my-tokens or kept.
# staging.sh reads it too.
record="$copy/tested-trees.txt"

live_compose() { docker compose -f "$live/docker-compose.yml" "$@"; }
copy_compose() { docker compose -f "$copy/docker-compose.yml" "$@"; }
copy_psql() {  # copy_psql DATABASE psql-arguments...
    local db=$1
    shift
    copy_compose exec -T postgres psql -U postgres -d "$db" -q -v ON_ERROR_STOP=1 "$@"
}
roles() {  # roles live_compose|copy_compose: the server's own roles, one per line
    "$1" exec -T postgres psql -U postgres -d postgres -Atc \
        "select rolname from pg_roles where rolname !~ '^pg_' and rolname <> 'postgres' order by 1"
}
secret() { head -c 24 /dev/urandom | base64 | tr -d '/+=\n'; }
usage() { sed -n '2,27p' "$0"; exit 2; }

case "${1:-}" in
    up)
        branch=${2:-}
        [ -n "$branch" ] && [ "${branch#-}" = "$branch" ] || usage
        keep=false
        my_tokens=false
        case "${3:-}" in --keep) keep=true ;; --my-tokens) my_tokens=true ;; "") ;; *) usage ;; esac
        [ -z "${4:-}" ] || usage  # --keep copies nothing, so not with --my-tokens
        if $my_tokens && [ ! -f "$live/data-pg/.pat_key" ]; then
            echo "refused: live has no token key ($live/data-pg/.pat_key), so no tokens to keep" >&2
            exit 2
        fi

        git -C "$live" fetch --quiet --prune origin
        commit=$(git -C "$live" rev-parse --verify --quiet "refs/remotes/origin/$branch^{commit}") \
            || { echo "refused: origin has no branch $branch (pushed?)" >&2; exit 2; }

        # The code: a worktree of the live checkout's repository, detached at the commit.
        previous=
        if [ ! -e "$copy/.git" ]; then
            if [ -e "$copy" ] && [ -n "$(ls -A "$copy")" ]; then
                echo "refused: $copy exists and is not the test copy's checkout" >&2
                exit 2
            fi
            git -C "$live" worktree add --quiet --detach "$copy" "$commit"
            keep=false  # a new copy has no data to keep
        else
            previous=$(git -C "$copy" rev-parse HEAD)
            git -C "$copy" checkout --quiet --force --detach "$commit"
        fi
        # Until the build has succeeded the old copy runs on: a refusal or a
        # failed build puts its code back, so status names what runs.
        restore() { [ -z "$previous" ] || git -C "$copy" checkout --quiet --force --detach "$previous"; }
        trap restore EXIT

        # Its own project, images, ports and passwords: written once.
        if [ ! -f "$copy/.env" ]; then
            (
                umask 077
                cat > "$copy/.env" <<EOF
# The test copy (scripts/test-copy.sh): its own compose project, images, ports
# and passwords. Single-user; no tunnel, monitoring or backups.
COMPOSE_PROJECT_NAME=worktimer-test
WORKTIMER_IMAGE_TAG=test
PG_PORT=${WORKTIMER_TEST_PG_PORT:-5433}
PG_APP_PORT=${WORKTIMER_TEST_APP_PORT:-8081}
WORKTIMER_MEM_LIMIT=768m
POSTGRES_PASSWORD=$(secret)
WORKTIMER_APP_PASSWORD=$(secret)
WORKTIMER_READONLY_PASSWORD=$(secret)
EOF
            )
        fi
        # Single-user on a copy of the hosted data, which a single-user start
        # otherwise refuses (src/globals.py). Added to copies made before 6.4.2.
        grep -q '^WORKTIMER_TEST_COPY=1$' "$copy/.env" || echo 'WORKTIMER_TEST_COPY=1' >> "$copy/.env"
        # The new front end (/next and /api; spec next-ui-build-1, decision 20):
        # on in the copy, never on live. Added to copies made before 6.5.0.
        grep -q '^WORKTIMER_NEXT_UI=1$' "$copy/.env" || echo 'WORKTIMER_NEXT_UI=1' >> "$copy/.env"

        # Never live's images: a branch whose docker-compose.yml predates
        # WORKTIMER_IMAGE_TAG would build over them.
        clash=$(comm -12 <(copy_compose config --images | grep '^worktimer-' | sort -u) \
            <(live_compose config --images | grep '^worktimer-' | sort -u))
        if [ -n "$clash" ]; then
            echo "refused: $branch would build live's images ($clash): its docker-compose.yml" \
                "has no WORKTIMER_IMAGE_TAG" >&2
            exit 2
        fi

        # Built while the old copy still runs: a failed build leaves it as it was.
        copy_compose build --quiet worktimer-pg
        trap - EXIT

        data=kept
        if ! $keep; then
            echo "copying the live data ..."
            copy_compose stop worktimer-pg >/dev/null 2>&1 || true
            copy_compose up -d --wait postgres
            # The app's roles belong to the Postgres server, not to the database:
            # a new copy gets them from one migrate run (its migrations create them).
            if [ -n "$(comm -23 <(roles live_compose) <(roles copy_compose))" ]; then
                copy_compose run --rm migrate >/dev/null
                missing=$(comm -23 <(roles live_compose) <(roles copy_compose))
                if [ -n "$missing" ]; then
                    echo "refused: live has roles no migration creates: $missing" >&2
                    exit 1
                fi
            fi
            copy_psql postgres -c "drop database if exists worktimer with (force)"
            copy_psql postgres -c "create database worktimer"
            live_compose exec -T postgres pg_dump -U postgres worktimer \
                | copy_psql worktimer --single-transaction -f - >/dev/null
            # No tracker tokens: the copy never syncs with or writes to a tracker.
            # With --my-tokens the owner's (user 1's) stay; never anyone else's.
            if $my_tokens; then
                copy_psql worktimer -c \
                    "update trackers set pat_token = null where pat_token is not null and fk_user <> 1"
            else
                copy_psql worktimer -c "update trackers set pat_token = null where pat_token is not null"
            fi
            # The files a backup holds (scripts/pg_backup.sh): never the token key.
            rm -rf "$copy/data-pg"
            mkdir "$copy/data-pg"
            tar -C "$live/data-pg" --exclude=.pat_key --exclude=.storage_secret \
                --exclude=./import --exclude=backups -cf - . | tar -C "$copy/data-pg" -xf -
            chown -R 1000:1000 "$copy/data-pg"
            data=copied
            if $my_tokens; then
                # The key that opens them: the copy's only other tokens are cleared.
                install -m 600 -o 1000 -g 1000 "$live/data-pg/.pat_key" "$copy/data-pg/.pat_key"
                data=copied-my-tokens
            fi
        fi

        # The branch's migrations run on the copy; then the app, until healthy.
        copy_compose up -d --wait migrate worktimer-pg

        printf '%s %s %s %s %s\n' "$(date '+%Y-%m-%d %H:%M')" "$branch" \
            "$(git -C "$copy" rev-parse --short HEAD)" "$(git -C "$copy" rev-parse 'HEAD^{tree}')" \
            "$data" >> "$record"
        port=$(sed -n 's/^PG_APP_PORT=//p' "$copy/.env")
        echo "test copy: $branch at $(git -C "$copy" log -1 --format='%h %s'), data $data"
        if [ "$data" = copied-my-tokens ]; then
            echo "your tracker tokens are in the copy: it syncs with and writes to your real" \
                "boards until the next copy without --my-tokens (or test-copy.sh down)"
        fi
        echo "on 127.0.0.1:$port (ssh worktimer, then http://localhost:18081)"
        ;;
    status)
        if [ ! -e "$copy/.git" ]; then
            echo "no test copy yet: test-copy.sh up BRANCH"
            exit 0
        fi
        copy_compose ps
        echo "code: $(git -C "$copy" log -1 --format='%h %s (%cd)' --date=short)"
        if [ -f "$record" ]; then
            read -r day time branch _ _ data < <(tail -1 "$record")
            echo "last up: $day $time, $branch (data $data)"
            last=$(awk '$6 ~ /^copied/ { l = $1 " " $2 ($6 == "copied-my-tokens" ? ", with your tokens" : "") } END { print l }' "$record")
            echo "last copy from live: ${last:-none}"
        fi
        ;;
    down)
        [ -e "$copy/.git" ] || { echo "no test copy"; exit 0; }
        copy_compose down
        ;;
    *)
        usage
        ;;
esac
