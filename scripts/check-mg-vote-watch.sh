#!/usr/bin/env bash
# Checks flareregistry-mg-vote-watch.sh with a stand-in chain reader and pass. No network, no database.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
D=$(mktemp -d); trap 'rm -rf "$D"' EXIT
export APP=$D LOG=$D/log STATE=$D/state PASS_LOCK=$D/lock READ_VOTES=$D/read.mjs PASS=$D/pass.sh
cat > "$D/read.mjs" <<'JS'
import { readFileSync } from "node:fs";
const v = readFileSync(process.env.APP + "/votes", "utf8").trim();
if (v === "FAIL") process.exit(1);
console.log(v);
JS
printf '#!/usr/bin/env bash\necho x >> "$APP/runs"\nexit "$(cat "$APP/rc")"\n' > "$D/pass.sh"; chmod +x "$D/pass.sh"
: > "$D/runs"; echo 0 > "$D/rc"; bad=0
tick() { bash "$HERE/flareregistry-mg-vote-watch.sh"; }
expect() { # name, total passes so far, saved line
  local runs saved; runs=$(wc -l < "$D/runs"); saved=$(cat "$STATE" 2>/dev/null)
  if [ "$runs" = "$2" ] && [ "$saved" = "$3" ]; then echo "ok   $1"
  else echo "FAIL $1: passes $runs (want $2), saved '$saved' (want '$3')"; bad=1; fi
}
OLD=15:4,16:4,17:4,18:4,19:3
NEW=$OLD,20:4,21:4,22:4,23:4
echo "$OLD" > "$D/votes"; tick; expect "first tick runs a pass" 1 "$OLD"
tick; expect "nothing closed, no pass" 1 "$OLD"
echo FAIL > "$D/votes"; tick; expect "unreadable chain, no pass, line kept" 1 "$OLD"
echo "$NEW" > "$D/votes"; echo 1 > "$D/rc"; tick; expect "votes 20 to 23 closed, failed pass is not saved" 2 "$OLD"
exec 9>"$PASS_LOCK"; flock 9; tick; expect "6-hourly run holds the lock, no second pass" 2 "$OLD"; exec 9>&-
echo 0 > "$D/rc"; tick; expect "retried on the next tick" 3 "$NEW"
tick; expect "quiet again" 3 "$NEW"
exit $bad
