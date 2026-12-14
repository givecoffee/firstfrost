#!/bin/sh
# QA for the queued frost checks (ADR-012): the API answers 202 at once, the worker
# does the work, and a stopped worker or a broker restart loses nothing. Drives the real API with curl and reads
# queue depths from the broker. Prints PASS or FAIL per check and exits non-zero if any
# check fails. Needs curl and jq, and the full stack (docker compose up -d --wait).
#
#   sh scripts/mq-qa.sh
#
# The worker takes WORK_DELAY_MS (default 3000) per check on purpose, so the backlog is
# visible. Poison messages and duplicates are covered by apps/worker/test/worker.test.ts.
set -u
# Without curl or jq every request or id below comes back empty and the run fails in ways
# that point at the API, so stop before the first request and say which tool is missing.
for tool in curl jq; do
  command -v "$tool" >/dev/null 2>&1 || { echo "mq-qa.sh needs $tool on PATH. Install it, then run this again." >&2; exit 2; }
done
COMPOSE=${COMPOSE:-docker compose}
BASE=${BASE:-http://127.0.0.1:8081}
failed=0
pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; failed=1; }
check() { if [ "$2" = "$3" ]; then pass "$1 ($2)"; else fail "$1: expected $3, got $2"; fi; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

api() {
  if [ $# -ge 4 ]; then
    curl -s -o "$tmp/body" -D "$tmp/head" -w '%{http_code}' -b "$3" -c "$3" -X "$1" \
      -H 'content-type: application/json' --data "$4" "$BASE$2"
  else
    curl -s -o "$tmp/body" -D "$tmp/head" -w '%{http_code}' -b "$3" -c "$3" -X "$1" "$BASE$2"
  fi
}
body() { jq -r "$1" "$tmp/body"; }
# Ready and unacknowledged counts for a queue, as the broker sees them. The broker refreshes
# these counts about every 5 seconds, so a read straight after a publish can be behind.
depth() {
  $COMPOSE exec -T rabbitmq rabbitmqctl list_queues -q name messages_ready messages_unacknowledged \
    | awk -v q="$1" '$1 == q { print $2 " ready, " $3 " in progress" }'
}
# status JAR ID: the job's status now.
status() { api GET "/api/frost-checks/$2" "$1" > /dev/null; body .check.status; }
# wait_done JAR SECONDS ID...: waits until every job is completed or failed.
wait_done() {
  jar=$1 limit=$2; shift 2
  i=0
  while [ $i -lt "$limit" ]; do
    left=0
    for id in "$@"; do case "$(status "$jar" "$id")" in completed|failed) ;; *) left=$((left + 1)) ;; esac; done
    [ $left -eq 0 ] && return 0
    sleep 1; i=$((i + 1))
  done
  return 1
}
queue() { # queue JAR GARDEN LOW: posts a check, prints "status ms id"
  t=$(curl -s -o "$tmp/body" -D "$tmp/head" -w '%{http_code} %{time_total}' -b "$1" -c "$1" -X POST \
    -H 'content-type: application/json' --data "{\"lowC\":$3}" "$BASE/api/gardens/$2/frost-checks")
  echo "${t%% *} $(awk "BEGIN{printf \"%d\", ${t##* } * 1000}") $(body .check.id)"
}

run=$(date +%s)
J=$tmp/a.jar
check "0a. register" "$(api POST /api/auth/register "$J" "{\"email\":\"mq-$run@example.com\",\"password\":\"correct horse battery staple\"}")" 201
api GET /api/crops "$J" > /dev/null
basil=$(body '.crops[] | select(.name == "Basil") | .id')
kale=$(body '.crops[] | select(.name == "Kale") | .id')
check "0b. create a garden with basil and kale growing" "$(api POST /api/gardens "$J" \
  "{\"name\":\"MQ QA $run\",\"plantings\":[{\"cropId\":\"$basil\",\"label\":\"Genovese\",\"plantedOn\":\"2026-09-20\"},{\"cropId\":\"$kale\",\"label\":\"Lacinato\",\"plantedOn\":\"2026-09-20\"}]}")" 201
G=$(body .garden.id)
api GET /api/healthz "$J" > /dev/null
check "0c. health check sees the broker" "$(body .checks.rabbitmq)" ok

# 1. One check: 202 straight away, then the worker's answer.
set -- $(queue "$J" "$G" -2)
check "1a. POST answers 202 Accepted" "$1" 202
[ "$2" -lt 100 ] && pass "1b. answered in $2 ms (under 100 ms)" || fail "1b. took $2 ms"
loc=$(tr -d '\r' < "$tmp/head" | awk 'tolower($1) == "location:" { print $2 }')
check "1c. Location points at the job" "$loc" "/api/frost-checks/$3"
one=$3
wait_done "$J" 20 "$one" && pass "1d. the worker finished it" || fail "1d. not finished after 20 s"
api GET "/api/frost-checks/$one" "$J" > /dev/null
check "1e. basil is at risk at -2 °C, kale isn't" "$(body '[.check.result.atRisk[].crop] | join(",")')" Basil

# 2. A burst of five: all accepted at once, then worked through one by one.
ids=""
for low in -1 -2 -3 -4 -5; do
  set -- $(queue "$J" "$G" "$low")
  [ "$1" = 202 ] || fail "2a. burst check $low answered $1"
  ids="$ids $3"; printf '  %s °C -> %s in %s ms\n' "$low" "$1" "$2"
done
pass "2a. five checks accepted without waiting"
sleep 6 # let the broker's counts catch up (see depth)
echo "  frost.checks 6 s after the burst: $(depth frost.checks)"
# shellcheck disable=SC2086
wait_done "$J" 60 $ids && pass "2b. all five finished" || fail "2b. burst not finished after 60 s"

# 3. Stop the worker: jobs wait on the queue, survive a broker restart, and finish once the
# worker is back.
$COMPOSE stop worker > /dev/null 2>&1
set -- $(queue "$J" "$G" -6); a=$3
set -- $(queue "$J" "$G" -7); b=$3
i=0 # wait for the broker's counts to show both messages (see depth), up to 15 s
while [ $i -lt 15 ]; do
  case "$(depth frost.checks)" in "2 ready"*) break ;; esac
  sleep 1; i=$((i + 1))
done
echo "  frost.checks with the worker stopped: $(depth frost.checks)"
check "3a. first job still queued with no worker" "$(status "$J" "$a")" queued
check "3b. second job still queued with no worker" "$(status "$J" "$b")" queued
case "$(depth frost.checks)" in "2 ready"*) pass "3c. both messages are waiting on the queue" ;;
  *) fail "3c. queue shows $(depth frost.checks)" ;; esac
$COMPOSE restart rabbitmq > /dev/null 2>&1
i=0 # the broker takes a while to load its queues; rabbitmqctl fails until it has
while [ $i -lt 60 ]; do
  case "$(depth frost.checks 2> /dev/null)" in "2 ready"*) break ;; esac
  sleep 1; i=$((i + 1))
done
echo "  frost.checks after a broker restart: $(depth frost.checks 2> /dev/null)"
case "$(depth frost.checks 2> /dev/null)" in "2 ready"*) pass "3d. both messages survived a broker restart" ;;
  *) fail "3d. after a broker restart the queue shows $(depth frost.checks 2> /dev/null)" ;; esac
$COMPOSE start worker > /dev/null 2>&1
wait_done "$J" 60 "$a" "$b" && pass "3e. restarted worker finished both" || fail "3e. not finished after restart"

# 4. Nothing ended up in the dead-letter queue.
echo "  frost.checks.dead: $(depth frost.checks.dead)"
case "$(depth frost.checks.dead)" in "0 ready"*) pass "4a. dead-letter queue is empty" ;;
  *) fail "4a. dead-letter queue has messages: $(depth frost.checks.dead)" ;; esac
echo "Worker log (last 12 lines):"
$COMPOSE logs --no-log-prefix --tail 12 worker | sed 's/^/  /'

[ "$failed" -eq 0 ] && echo "All checks passed." || echo "Some checks failed."
exit "$failed"
