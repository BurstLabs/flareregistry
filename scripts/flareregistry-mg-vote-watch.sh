#!/usr/bin/env bash
# Refresh Management Group eligibility soon after a vote closes, instead of at the next 6-hourly run.
#
# Closing a vote moves the window of proposals the contract counts for non-participation, so the list
# of members anyone can remove changes at that moment. Install in /home/deploy/scripts/ with:
#
#   */5 * * * * /usr/bin/flock -n /tmp/flareregistry-mg-vote-watch.lock /home/deploy/scripts/flareregistry-mg-vote-watch.sh
#
# The state file is written only after a pass succeeds, so a failed pass, or one that finds the
# 6-hourly run holding the lock, is tried again on the next tick. It holds the line read BEFORE the
# pass, so a vote that closes during the pass triggers another one.
#
# The variables exist for scripts/check-mg-vote-watch.sh; cron uses the defaults.
set -Eeuo pipefail
APP=${APP:-/home/deploy/flareregistry}
LOG=${LOG:-/home/deploy/backups/flareregistry-mg-vote-watch.log}
STATE=${STATE:-/home/deploy/backups/flareregistry-mg-vote-watch.state}
PASS_LOCK=${PASS_LOCK:-/tmp/flareregistry-mg-elig.lock}
READ_VOTES=${READ_VOTES:-scripts/mg-finished-proposals.mjs}
PASS=${PASS:-/home/deploy/scripts/flareregistry-mg-eligibility.sh}
cd "$APP"
set -a; source .env 2>/dev/null || true; set +a
log() { echo "$(date '+%Y-%m-%dT%H:%M:%S%z') $*" >> "$LOG"; }

NOW=$(node "$READ_VOTES" 2>>"$LOG") || { log "could not read the proposals"; exit 1; }
[ -n "$NOW" ] || { log "empty proposal list"; exit 1; }
[ "$NOW" != "$(cat "$STATE" 2>/dev/null || true)" ] || exit 0

log "finished votes changed, now $NOW: running the eligibility pass"
if /usr/bin/flock -n "$PASS_LOCK" "$PASS"; then
  echo "$NOW" > "$STATE.tmp" && mv "$STATE.tmp" "$STATE"
  log "pass done"
else
  log "pass failed or already running, trying again on the next tick"
  exit 1
fi
