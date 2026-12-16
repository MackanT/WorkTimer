#!/bin/bash
# The WorkTimer server (docs/staging.md): the hosted Postgres WorkTimer, for
# several users who sign in through Cloudflare Access (docs/hosted.md). The
# name is historical: the server began as Phase 5's staging copy beside 5.x.
# Run from anywhere; it works in the checkout it lives in.
#
#   staging.sh up [--untested]
#                       pull the checked-out branch (main), then build and
#                       start postgres, migrate, worktimer-pg and the backup
#                       service, and cloudflared when .env has a tunnel token.
#                       Only code the test copy has run (scripts/test-copy.sh:
#                       the same file tree) goes live; --untested deploys
#                       other code anyway, for an emergency fix
#   staging.sh import   the move from 5.x: import data-pg/import/worktimer.db
#                       (a 5.x snapshot, put there by scripts/push_to_staging.py)
#                       over the account, compare the numbers, save the
#                       report; with data-pg/import/pat_key.v5 beside it
#                       (--with-tokens), the tracker tokens come along
#   staging.sh gate     the last two reports: the gate passes when both
#                       matched, on the same code
#   staging.sh official this instance becomes the official WorkTimer (the
#                       parallel run ends): from then on `import` refuses —
#                       it would replace everything entered here
#   staging.sh status   containers, whether official, the latest reports
set -euo pipefail
cd "$(dirname "$0")/.."
compose=(docker compose)
services=(migrate worktimer-pg backup)
# Hosted (docs/hosted.md): with a tunnel token in .env, cloudflared runs too.
if grep -qE '^CLOUDFLARE_TUNNEL_TOKEN=.+' .env 2>/dev/null; then
    compose+=(--profile hosted)
    services+=(cloudflared)
fi
reports=staging-reports
official=data-pg/OFFICIAL  # persisted, and outside git
# What the test copy has run: test-copy.sh writes it, the file tree is field 5.
tested=${WORKTIMER_TEST_DIR:-/opt/worktimer-test}/tested-trees.txt

case "${1:-}" in
    up)
        untested=false
        case "${2:-}" in --untested) untested=true ;; "") ;; *) sed -n '2,24p' "$0"; exit 2 ;; esac
        # A missing password would silently fall back to compose's public dev default.
        for k in POSTGRES_PASSWORD WORKTIMER_APP_PASSWORD WORKTIMER_READONLY_PASSWORD; do
            grep -qE "^$k=.+" .env 2>/dev/null || { echo "refused: set $k in .env" >&2; exit 2; }
        done
        # The code to deploy, checked before anything changes; then exactly that
        # commit is merged, not whatever the branch holds a moment later.
        git fetch --quiet
        incoming=$(git rev-parse '@{u}')
        tree=$(git rev-parse "$incoming^{tree}")
        if ! awk -v t="$tree" '$5 == t { found = 1 } END { exit !found }' "$tested" 2>/dev/null; then
            what=$(git log -1 --format='%h %s' "$incoming")
            if ! $untested; then
                echo "refused: $what has not run on the test copy. Try it there first" \
                    "(scripts/test-copy.sh up <its branch>), or deploy it anyway with" \
                    "staging.sh up --untested" >&2
                exit 2
            fi
            echo "deploying $what, which has not run on the test copy (--untested)"
        fi
        git merge --quiet --ff-only "$incoming"
        "${compose[@]}" up -d --build "${services[@]}"
        "${compose[@]}" ps
        ;;
    import)
        file=data-pg/import/worktimer.db
        key=data-pg/import/pat_key.v5
        # the data is in Postgres afterwards; no second copy (or 5.x key) lying around
        trap 'rm -f "$file" "$key"' EXIT
        if [ -f "$official" ]; then
            echo "refused: this is the official WorkTimer (since $(head -1 "$official")); an import would replace everything entered here" >&2
            exit 2
        fi
        [ -f "$file" ] || { echo "no $file — push a 5.x snapshot first" >&2; exit 2; }
        tokens=()
        [ -f "$key" ] && tokens=(--pat-key /app/data/import/pat_key.v5)
        mkdir -p "$reports"
        report="$reports/import_$(date +%Y-%m-%d_%H%M%S).txt"
        {
            echo "code: $(git rev-parse --short HEAD) ($(git log -1 --format=%cd --date=short))"
            echo "snapshot: $(stat -c %y "$file" | cut -d. -f1)"
        } > "$report"
        set +e
        "${compose[@]}" exec -T worktimer-pg uv run --no-sync -m src.importer \
            /app/data/import/worktimer.db --replace --check-reports "${tokens[@]}" 2>&1 | tee -a "$report"
        status=${PIPESTATUS[0]}
        set -e
        # 0 and 3 wrote data: restart so the app reloads it (trackers connect)
        if [ "$status" -eq 0 ] || [ "$status" -eq 3 ]; then
            "${compose[@]}" restart worktimer-pg >/dev/null
        fi
        echo "report: $report"
        exit "$status"
        ;;
    gate)
        mapfile -t last < <(ls -1t "$reports"/import_*.txt 2>/dev/null | head -2)
        if [ "${#last[@]}" -lt 2 ]; then
            echo "gate: needs two weekly imports (have ${#last[@]})"; exit 1
        fi
        for r in "${last[@]}"; do echo "$(basename "$r"): $(head -1 "$r") — $(grep '^RESULT:' "$r" | tail -1)"; done
        codes=$(for r in "${last[@]}"; do head -1 "$r"; done | sort -u | wc -l)
        if grep -q '^RESULT: match$' "${last[0]}" && grep -q '^RESULT: match$' "${last[1]}" \
                && [ "$codes" -eq 1 ]; then
            echo "gate: PASSED — two consecutive imports matched, on the same code"
        else
            echo "gate: not yet — both must match, with no code change between them"; exit 1
        fi
        ;;
    official)
        if [ -f "$official" ]; then
            echo "already official, since $(head -1 "$official")"; exit 0
        fi
        mkdir -p "$(dirname "$official")"
        echo "$(date '+%Y-%m-%d %H:%M') at $(git rev-parse --short HEAD)" > "$official"
        echo "official since $(head -1 "$official"): imports are refused from now on ($official)"
        ;;
    status)
        "${compose[@]}" ps
        [ -f "$official" ] && echo "official since $(head -1 "$official") — imports refused"
        ls -1t "$reports"/import_*.txt 2>/dev/null | head -5 | while read -r r; do
            echo "$(basename "$r"): $(grep '^RESULT:' "$r" | tail -1)"; done
        ;;
    *)
        sed -n '2,24p' "$0"; exit 2
        ;;
esac
