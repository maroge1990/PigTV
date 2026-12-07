#!/usr/bin/env bash
# Push gate for the server (D-77), run on the MacBook from here: npm test with the speed budgets on, then verify-build.sh.
#
#   bash scripts/mac-gate.sh              test the commit (HEAD, via git archive): exactly what a push would carry
#   bash scripts/mac-gate.sh --worktree   test the working tree (tracked + untracked) for a pre-commit run
#   bash scripts/mac-gate.sh --only "test/a.test.js test/b.test.js"   rerun just those files (record says tier "only")
#   bash scripts/mac-gate.sh --changed [--worktree]   the test files the change needs, from the test impact map, then
#                                                     verify-build.sh (D-82); runs the full tier when the map can't judge
#
# The full tier records the test impact map as it runs (scripts/test-impact.js record) and copies it back to
# .test-impact.json here, so the next --changed run diffs from the commit that map was built at.
#
# PIGTV_MAC_HOST (default mac) and PIGTV_MAC_SSH_OPTS (e.g. "-o HostName=<ip>") say how to reach the Mac.
# Output goes to .gate-logs/; one record line per run is appended to .gate-log. Exit 0 only on PASS, 3 if the Mac is unreachable.
set -u
cd "$(dirname "$0")/.."
REPO=server; MODE=commit; ONLY=""; CHANGED=0
while [ $# -gt 0 ]; do
    case "$1" in
        --worktree) MODE=worktree ;;
        --only) ONLY="${2:-}"; shift ;;
        --changed) CHANGED=1 ;;
        *) echo "usage: bash scripts/mac-gate.sh [--worktree] [--only \"test files\" | --changed]" >&2; exit 2 ;;
    esac
    shift
done
HOST="${PIGTV_MAC_HOST:-mac}"
# shellcheck disable=SC2206
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=10 ${PIGTV_MAC_SSH_OPTS:-})
mac() { ssh "${SSH_OPTS[@]}" "$HOST" "$@"; }

if ! mac true 2>/dev/null; then echo "mac-gate: cannot reach the Mac (host '$HOST'; set PIGTV_MAC_HOST / PIGTV_MAC_SSH_OPTS)" >&2; exit 3; fi

# HEAD is read once: the commit exported, planned for and stamped on the map is this one, even if HEAD moves meanwhile.
SHA="$(git rev-parse HEAD)" || exit 1
if [ "$MODE" = worktree ]; then WHAT="worktree (dirty)"; HEADARG=""; else WHAT="${SHA:0:7}"; HEADARG="--head $SHA"; fi
TIER=full; [ -n "$ONLY" ] && TIER=only
if [ "$CHANGED" = 1 ] && [ -z "$ONLY" ]; then
    # The plan is made here (git is here; the map is the copy the last full gate brought back) and is printed in the log.
    # In commit mode the pinned commit's own selector judges it (copied out of git next to the real one, so its paths
    # hold), not whatever the checkout holds by now; if it can't be had or run, the full tier. One run gives the mode
    # and the list.
    WT=""; SEL=scripts/test-impact.js
    if [ "$MODE" = worktree ]; then WT="--worktree"
    else SEL="$(mktemp scripts/.test-impact-pinned.XXXXXX)" && git show "$SHA:scripts/test-impact.js" > "$SEL" || { rm -f "$SEL"; SEL=""; }
    fi
    PLAN=""; [ -n "$SEL" ] && PLAN="$(node "$SEL" select $WT $HEADARG)"
    [ "$MODE" = commit ] && [ -n "$SEL" ] && rm -f "$SEL"
    [ -n "$PLAN" ] || PLAN="mode: full (the selector could not be run)"
    echo "$PLAN"
    case "$PLAN" in
        "mode: selected"*) TIER=changed; ONLY="$(printf '%s\n' "$PLAN" | sed -n 's/^  \(test\/[^ ]*\.test\.js\)  <- .*/\1/p' | paste -sd' ' -)"
            [ -n "$ONLY" ] || TIER=full ;;
        "mode: none"*) TIER=changed; ONLY="-" ;;
        *) TIER=full ;;
    esac
fi
mkdir -p .gate-logs
LOG=".gate-logs/$(date -u +%Y%m%dT%H%M%SZ)-$REPO-$TIER.log"
B='$HOME/pigtv-build'; G="$B/gate-$REPO"

# One gate at a time on the Mac: a lock folder; a lock older than 3 h is reported, not taken over.
if ! mac "mkdir -p $B && mkdir $B/gate.lock 2>/dev/null && echo \"$REPO \$(date -u +%FT%TZ)\" > $B/gate.lock/owner"; then
    OWNER="$(mac "cat $B/gate.lock/owner 2>/dev/null")"
    if [ -n "$(mac "find $B/gate.lock -maxdepth 0 -mmin +180 2>/dev/null")" ]; then
        echo "mac-gate: STALE lock (older than 3 h, owner: $OWNER). Check the Mac, then: ssh $HOST 'rm -rf ~/pigtv-build/gate.lock'" >&2
    else
        echo "mac-gate: another gate run is in progress on the Mac (owner: $OWNER)" >&2
    fi
    exit 4
fi
trap 'mac "rm -rf $B/gate.lock" >/dev/null 2>&1' EXIT

START=$(date +%s)
{
    echo "== export $WHAT -> Mac"
    mac "mkdir -p $G && rm -rf $G/src && mkdir -p $G/src"
    if [ "$MODE" = worktree ]; then
        rsync -a -e "ssh ${SSH_OPTS[*]}" --exclude .git --exclude node_modules --exclude data --exclude user_data --exclude coverage \
            --exclude .gate-log --exclude .gate-logs --exclude .test-impact.json --exclude .claude ./ "$HOST:pigtv-build/gate-server/src/" || exit 1
    else
        ( set -o pipefail; git archive "$SHA" | mac "tar -x -C $G/src" ) || { echo "GATE-STEP-FAILED export"; exit 1; }
    fi
    echo "== run on the Mac"
    # A map is trusted only from an exported commit (a worktree run's tree is not the commit it is stamped with)
    IMPACT_CLEAN=0; [ "$MODE" = commit ] && IMPACT_CLEAN=1
    mac "REPO_G=$G ONLY='$ONLY' TIER=$TIER IMPACT_COMMIT=$SHA IMPACT_CLEAN=$IMPACT_CLEAN sh -s" <<'REMOTE'
export PATH=/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:$PATH
unset PIGTV_SKIP_PERF
# a throwaway TMPDIR: a full /tmp hangs tests (AGENTS memory)
export TMPDIR="$REPO_G/tmp"; rm -rf "$TMPDIR"; mkdir -p "$TMPDIR"
cd "$REPO_G/src" || exit 1
node -v
HASH=$(shasum -a 256 package-lock.json | cut -d' ' -f1)
if [ -d "$REPO_G/node_modules" ] && [ "$(cat "$REPO_G/lock.sha" 2>/dev/null)" = "$HASH" ]; then
    echo "== node_modules reused (package-lock unchanged)"
else
    echo "== npm ci (package-lock changed)"; rm -rf "$REPO_G/node_modules" "$REPO_G/lock.sha"
    npm ci --no-audit --no-fund || { echo "GATE-STEP-FAILED npm ci"; exit 1; }
    mv node_modules "$REPO_G/node_modules"; echo "$HASH" > "$REPO_G/lock.sha"
fi
ln -s "$REPO_G/node_modules" node_modules
RC=0
if [ "$TIER" = only ]; then
    echo "== node --test $ONLY"; node --test $ONLY || RC=1
elif [ "$TIER" = changed ]; then
    if [ "$ONLY" = "-" ]; then echo "== no test file reads a changed file"
    else echo "== node --test (the change's test files, speed budgets on) $ONLY"; node --test $ONLY || RC=1; fi
    echo "== verify-build.sh"; bash scripts/verify-build.sh . || { RC=1; echo "GATE-STEP-FAILED verify-build"; }
else
    # npm test, traced: every test file with the speed budgets on, and the test impact map as a by-product (D-82)
    echo "== every test file (speed budgets on), recording the test impact map"
    rm -f "$REPO_G/impact-map.json"   # never bring back an earlier run's map
    PIGTV_IMPACT_COMMIT="$IMPACT_COMMIT" PIGTV_IMPACT_CLEAN="$IMPACT_CLEAN" node scripts/test-impact.js record --map "$REPO_G/impact-map.json" || RC=1
    echo "== verify-build.sh"; bash scripts/verify-build.sh . || { RC=1; echo "GATE-STEP-FAILED verify-build"; }
fi
rm -rf "$TMPDIR"
[ $RC = 0 ] && echo "GATE-RESULT PASS" || echo "GATE-RESULT FAIL"
exit $RC
REMOTE
} >"$LOG" 2>&1
RC=$?
SECS=$(( $(date +%s) - START ))

if [ $RC = 0 ] && grep -q "^GATE-RESULT PASS" "$LOG"; then RES=PASS; else RES=FAIL; RC=1; fi
# Only a passing full run of a commit replaces the map the next --changed plan trusts; a failed or worktree run
# leaves the last trusted map as it was. Fetched to a temp name and moved into place whole.
if [ "$TIER" = full ] && [ "$MODE" = commit ] && [ "$RES" = PASS ]; then
    scp -q "${SSH_OPTS[@]}" "$HOST:pigtv-build/gate-$REPO/impact-map.json" .test-impact.json.tmp 2>/dev/null \
        && mv -f .test-impact.json.tmp .test-impact.json || rm -f .test-impact.json.tmp
fi
# failed test names: spec reporter "✖ name" or TAP "not ok N - name"; first 10, unique, skipping the file-level and summary lines
FAILED="$(grep -E '^\s*(✖|not ok [0-9]+ -)' "$LOG" | sed -E 's/^\s*(✖|not ok [0-9]+ -) *//; s/ \([0-9.]+ms\)$//' \
    | grep -vE '^(failing tests:|$)' | awk '!s[$0]++' | head -10 | paste -sd'|' -)"
grep -q "GATE-STEP-FAILED" "$LOG" && FAILED="$FAILED${FAILED:+|}$(grep -m1 GATE-STEP-FAILED "$LOG" | sed 's/GATE-STEP-FAILED //')"
echo "$(date -u +%FT%TZ) $REPO $WHAT $TIER $RES ${SECS}s ${FAILED:--}" >> .gate-log
COUNTS="$(grep -E '^(ℹ|#) (tests|pass|fail|skipped) ' "$LOG" | sed -E 's/^(ℹ|#) //' | paste -sd' ' -)"
echo "mac-gate $REPO $WHAT: $RES in ${SECS}s ${COUNTS:+($COUNTS)}"
[ -n "$FAILED" ] && echo "failed: $FAILED"
echo "log: $LOG"
exit $RC
