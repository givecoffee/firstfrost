#!/bin/sh
# QA for autoscaling (ADR-013): a k6 traffic spike on the forecast endpoint while
# the autoscaler watches the api replicas. Checks that it scales out under load, that the
# load balancer keeps every request answered while replicas join, and that it scales back
# in once the spike is over. Prints PASS or FAIL per check and exits non-zero if any fails.
#
#   sh scripts/scale-qa.sh
#
# Needs curl, jq, Node 26 on the host (for the autoscaler), Docker (k6 runs in a container,
# scripts/spike.sh), and the full stack (docker compose up -d --wait). Settings, all
# optional: VUS (default 40), HOLD (default 90s), STABILIZATION in seconds (default 30;
# the autoscaler's own default is 60).
set -u
COMPOSE=${COMPOSE:-docker compose}
BASE=${BASE:-http://127.0.0.1:8081}
NODE=${NODE:-node}
STABILIZATION=${STABILIZATION:-30}
failed=0
pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; failed=1; }
check() { if [ "$2" = "$3" ]; then pass "$1 ($2)"; else fail "$1: expected $3, got $2"; fi; }
tmp=$(mktemp -d)
scaler=
cleanup() { [ -n "$scaler" ] && kill "$scaler" 2>/dev/null; rm -rf "$tmp"; }
trap cleanup EXIT
api() { curl -s -o /dev/null -w '%{http_code}' "$BASE$1"; }
replicas() { $COMPOSE ps --status running -q api | wc -l | tr -d ' '; }

check "0a. starts at the minimum" "$(replicas)" 2

# The autoscaler runs on the host, in the background, logging one JSON line per check.
$NODE tools/autoscaler/src/main.ts --format json --interval 5 --min 2 --max 6 --target 50 \
  --stabilization "$STABILIZATION" > "$tmp/scale.log" 2> "$tmp/scale.err" &
scaler=$!
sleep 6

# The spike (scripts/spike.sh). k6 exits non-zero when a threshold fails: errors over 1%,
# or cache hits slower than 500 ms at the 95th percentile.
spike_started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
echo "      running the spike (${VUS:-40} users, ${HOLD:-90s} hold); k6 prints its summary when it ends"
HOLD=${HOLD:-90s} sh scripts/spike.sh > "$tmp/k6.txt" 2>&1
k6_status=$?
head -n 1 "$tmp/k6.txt"
sed -n '/THRESHOLDS/,$p' "$tmp/k6.txt"
check "1a. k6 thresholds held" "$k6_status" 0

# Anything that wasn't a 200 during the spike, as the load balancer saw it, and what the
# API replicas logged at warn or above. Ids in paths are folded so the list stays short.
echo "Answers other than 200 at the load balancer during the spike (count, status, path):"
$COMPOSE logs --no-log-prefix --since "$spike_started" lb 2>/dev/null |
  jq -Rr 'fromjson? | select(.msg == "handled request" and .status != 200)
    | "\(.status) \(.request.uri | gsub("/[0-9a-f-]{36}"; "/:id"))"' | sort | uniq -c | sort -rn | head -n 10
echo "API warnings and errors during the spike (count, message):"
$COMPOSE logs --no-log-prefix --since "$spike_started" api 2>/dev/null |
  jq -Rr 'fromjson? | select(.level == "warn" or .level == "error" or .level == "fatal") | "\(.msg) \(.err.message // "")"' | sort | uniq -c | sort -rn | head -n 10
# A failed request during the spike is a bug, not noise: the spike is 40 users, and the
# first run of this script found 572 answers of 500 from Postgres' connection limit.
api_errors=$($COMPOSE logs --no-log-prefix --since "$spike_started" api 2>/dev/null |
  jq -Rc 'fromjson? | select(.level == "error" or .level == "fatal")' | wc -l | tr -d ' ')
echo "Load balancer warnings and errors during the spike (count, message):"
$COMPOSE logs --no-log-prefix --since "$spike_started" lb 2>/dev/null |
  jq -Rr 'fromjson? | select(.level == "warn" or .level == "error") | "\(.msg) \(.error // "" | .[0:120])"' | sort | uniq -c | sort -rn | head -n 10

peak=$(jq -s 'map(.replicas) | max' "$tmp/scale.log")
ups=$(jq -s 'map(select(.action == "scale-up")) | length' "$tmp/scale.log")
[ "${peak:-0}" -gt 2 ] && pass "1b. scaled out under load (peak ${peak} replicas, ${ups} scale-ups)" \
  || fail "1b. never scaled past 2 (peak ${peak:-none})"
check "1c. no API errors during the spike" "$api_errors" 0
first_up=$(jq -rs 'map(select(.action == "scale-up")) | first | "\(.time) at \(.avgUtilization * 100 | round)% of reservation"' "$tmp/scale.log")
[ "$ups" -gt 0 ] && echo "      first scale-up: $first_up"

# After the spike: the window holds the extra replicas for STABILIZATION seconds, then lets go.
limit=$((STABILIZATION + 60)); i=0
echo "      waiting for the scale-in (the ${STABILIZATION} s window, up to ${limit} s)"
while [ $i -lt $limit ] && [ "$(replicas)" -gt 2 ]; do sleep 5; i=$((i + 5)); done
check "2a. scaled back in to the minimum after the spike (in about ${i} s)" "$(replicas)" 2
downs=$(jq -s 'map(select(.action == "scale-down")) | length' "$tmp/scale.log")
[ "$downs" -gt 0 ] && pass "2b. the autoscaler did it ($downs scale-downs)" || fail "2b. no scale-down in the autoscaler's log"
check "2c. the API still answers after scaling in" "$(api /api/healthz)" 200

kill "$scaler" 2>/dev/null; wait "$scaler" 2>/dev/null; scaler=
echo "Autoscaler log (one line per check):"
jq -c '{time: .time[11:19], replicas, ready, avg: .avgUtilization, action, desired}' "$tmp/scale.log"
[ -s "$tmp/scale.err" ] && { echo "Autoscaler errors:"; cat "$tmp/scale.err"; }

[ $failed -eq 0 ] && echo "All autoscaling checks passed." || echo "Some autoscaling checks failed."
exit $failed
