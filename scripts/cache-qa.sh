#!/bin/sh
# Week 07 QA for the forecast cache (ADR-013): cache-aside through Valkey, the least-privilege
# cache user, failing open when Valkey is down, and the egress proxy that lets the API reach
# the forecast source and nothing else. Drives the real API with curl, reads Valkey with
# valkey-cli as the admin user, and prints PASS or FAIL per check. Exits non-zero if any
# check fails. Needs curl and jq, and the full stack (docker compose up -d --wait).
#
#   sh scripts/cache-qa.sh
#
# CI runs the stack with FORECAST_SOURCE=simulated, so the checks don't depend on a third
# party being up. Stops and restarts Valkey on the way, and leaves it running.
set -u
COMPOSE=${COMPOSE:-docker compose}
BASE=${BASE:-http://127.0.0.1:8081}
TTL=${FORECAST_TTL_SECONDS:-900}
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
header() { tr -d '\r' < "$tmp/head" | awk -v h="$(echo "$1" | tr 'A-Z' 'a-z'):" 'tolower($1) == h { $1 = ""; sub(/^ /, ""); print }'; }
# valkey USER COMMAND...: runs a command as that Valkey user, with the password from its secret.
valkey() {
  # The password goes in on stdin from the host's secret file, so it's never on a command
  # line. The Valkey container only mounts the admin password, not the app's.
  who=$1; shift
  pw=secrets/valkey_app_password
  [ "$who" = ff_admin ] && pw=secrets/valkey_admin_password
  $COMPOSE exec -T valkey sh -c 'IFS= read -r REDISCLI_AUTH; export REDISCLI_AUTH; exec valkey-cli --user "$0" --no-auth-warning "$@"' "$who" "$@" < "$pw" 2>&1
}
forecast() { api GET "/api/gardens/$2/forecast" "$1"; }
# ms JAR PATH: the whole request's time in whole milliseconds, as the client sees it.
ms() { curl -s -o /dev/null -w '%{time_total}' -b "$1" "$BASE$2" | awk '{ printf "%d", $1 * 1000 }'; }

run=$(date +%s)
J=$tmp/a.jar
check "0a. register" "$(api POST /api/auth/register "$J" "{\"email\":\"cache-$run@example.com\",\"password\":\"correct horse battery staple\"}")" 201
# 45.523, -122.676 rounds to the 0.1° cell 45.5, -122.7. The rounding is the privacy step.
check "0b. create a garden with a location" "$(api POST /api/gardens "$J" \
  "{\"name\":\"Cache QA $run\",\"kind\":\"outdoor\",\"plantings\":[],\"location\":{\"lat\":45.523,\"lon\":-122.676}}")" 201
G=$(body .garden.id)
check "0c. the API stores the rounded location only" "$(body '"\(.garden.location.lat),\(.garden.location.lon)"')" "45.5,-122.7"
api GET /api/healthz "$J" > /dev/null
check "0d. health check sees Valkey" "$(body .checks.valkey)" ok
key="forecast:v1:45.5:-122.7"
valkey ff_admin DEL "$key" > /dev/null

# 1. Cache-aside: the first request misses and fills the cache, the next one hits.
check "1a. first request answers" "$(forecast "$J" "$G")" 200
check "1b. ...from the source (X-Cache)" "$(header X-Cache)" MISS
check "1c. seven nights in the answer" "$(body '.forecast.nights | length')" 7
miss_ms=$(header Server-Timing | sed -n 's/.*source;dur=\([0-9.]*\).*/\1/p')
[ -n "$miss_ms" ] && pass "1d. Server-Timing shows the source call (${miss_ms} ms)" || fail "1d. no source timing in: $(header Server-Timing)"
check "1e. second request answers" "$(forecast "$J" "$G")" 200
check "1f. ...from the cache" "$(header X-Cache)" HIT
hit_ms=$(header Server-Timing | sed -n 's/.*cache;dur=\([0-9.]*\).*/\1/p')
[ -n "$hit_ms" ] && pass "1g. Server-Timing shows the cache read (${hit_ms} ms)" || fail "1g. no cache timing in: $(header Server-Timing)"
check "1h. the body says HIT too" "$(body .cache)" HIT
# The rubric's bar: hits under 20 ms. The median of five, end to end through the load
# balancer, so one slow scheduling blip on a shared CI runner doesn't decide it.
hits=$(for _ in 1 2 3 4 5; do ms "$J" "/api/gardens/$G/forecast"; echo; done | sort -n | tr '\n' ' ')
median=$(echo "$hits" | awk '{ print $3 }')
[ "$median" -lt 20 ] && pass "1i. cache hits take ${median} ms (median of ${hits% }ms; under 20)" \
  || fail "1i. cache hits took a median ${median} ms (${hits% }ms)"

# 2. What's in Valkey: one key per 0.1° cell, with the TTL plus up to 10% jitter.
check "2a. the key is named for the rounded cell" "$(valkey ff_admin EXISTS "$key")" 1
ttl=$(valkey ff_admin TTL "$key")
if [ "$ttl" -gt 0 ] 2>/dev/null && [ "$ttl" -le $((TTL + TTL / 10)) ]; then
  pass "2b. it expires on its own (TTL ${ttl} s, at most $((TTL + TTL / 10)))"
else fail "2b. TTL was $ttl"; fi
valkey ff_admin GET "$key" > "$tmp/cached"
check "2c. the stored value is the forecast JSON" "$(jq -r '.nights | length' "$tmp/cached" 2>/dev/null)" 7
# A garden next door is in the same cell, so it shares the cached answer.
api POST /api/gardens "$J" "{\"name\":\"Next door $run\",\"kind\":\"outdoor\",\"plantings\":[],\"location\":{\"lat\":45.51,\"lon\":-122.69}}" > /dev/null
forecast "$J" "$(body .garden.id)" > /dev/null
check "2d. a garden in the same cell gets a hit" "$(header X-Cache)" HIT

# 3. The API's Valkey user can only touch forecast keys.
check "3a. the app user can read its own keys" "$(valkey ff_app GET "$key" | jq -r '.nights | length' 2>/dev/null)" 7
case "$(valkey ff_app GET "session:anything")" in *NOPERM*) pass "3b. ...but no other key (NOPERM)" ;; *) fail "3b. the app user read a non-forecast key" ;; esac
case "$(valkey ff_app FLUSHALL)" in *NOPERM*) pass "3c. ...and can't wipe the cache (NOPERM)" ;; *) fail "3c. the app user ran FLUSHALL" ;; esac
case "$(valkey ff_app CONFIG GET maxmemory)" in *NOPERM*) pass "3d. ...or read the server config (NOPERM)" ;; *) fail "3d. the app user ran CONFIG" ;; esac
case "$($COMPOSE exec -T valkey valkey-cli PING 2>&1)" in *NOAUTH*) pass "3e. no login, no access (NOAUTH)" ;; *) fail "3e. Valkey answered without a login" ;; esac

# 4. A garden with no location has nothing to forecast.
api POST /api/gardens "$J" "{\"name\":\"Nowhere $run\",\"kind\":\"outdoor\",\"plantings\":[]}" > /dev/null
check "4a. no location answers 409" "$(forecast "$J" "$(body .garden.id)")" 409
check "4b. ...with a plain message" "$(body .error)" "Set the garden's location to see its forecast."

# 5. Valkey down: the API keeps answering straight from the source, and recovers by itself.
$COMPOSE stop valkey > /dev/null 2>&1
check "5a. forecast still answers with Valkey stopped" "$(forecast "$J" "$G")" 200
check "5b. ...straight from the source" "$(header X-Cache)" BYPASS
check "5c. gardens still work" "$(api GET /api/gardens "$J")" 200
api GET /api/healthz "$J" > /dev/null
check "5d. the health check reports Valkey down" "$(body .checks.valkey)" unavailable
check "5e. ...without failing the API (the cache is optional)" "$(body .status)" ok
$COMPOSE start valkey > /dev/null 2>&1
$COMPOSE up -d --wait valkey > /dev/null 2>&1
# The client reconnects on its own within a few seconds; it has no queue of stale commands.
i=0; outcome=BYPASS
while [ $i -lt 20 ] && [ "$outcome" = BYPASS ]; do sleep 1; forecast "$J" "$G" > /dev/null; outcome=$(header X-Cache); i=$((i + 1)); done
check "5f. the cache is back after a restart (in ${i} s)" "$outcome" MISS
forecast "$J" "$G" > /dev/null
check "5g. ...and hits again" "$(header X-Cache)" HIT

# 6. Egress: the API's only way out is the proxy, and the proxy allows one host.
out=$($COMPOSE exec -T api node -e "fetch('https://example.com/', { signal: AbortSignal.timeout(5000) }).then((r) => console.log('reached ' + r.status)).catch((e) => console.log('blocked ' + (e.cause?.code ?? e.name)))" 2>&1 | tail -n 1)
case "$out" in blocked*) pass "6a. the API can't reach other hosts ($out)" ;; *) fail "6a. the API reached example.com: $out" ;; esac
if $COMPOSE logs --no-color egress 2>/dev/null | grep -q 'TCP_DENIED/403 .*CONNECT example.com:443'; then
  pass "6b. the proxy logged the refusal (TCP_DENIED/403)"
else fail "6b. no TCP_DENIED line for example.com in the proxy's log"; fi
out=$($COMPOSE exec -T -e NODE_USE_ENV_PROXY=0 api node -e "fetch('https://example.com/', { signal: AbortSignal.timeout(5000) }).then(() => console.log('reached')).catch((e) => console.log('blocked ' + (e.cause?.code ?? e.name)))" 2>&1 | tail -n 1)
case "$out" in blocked*) pass "6c. ...not even around the proxy: the app network has no route out ($out)" ;; *) fail "6c. the API went around the proxy: $out" ;; esac

[ $failed -eq 0 ] && echo "All forecast cache checks passed." || echo "Some forecast cache checks failed."
exit $failed
