#!/bin/sh
# Week 08 QA for logs, metrics and alerts (ADR-014). Checks that the API writes one JSON
# line per request with the fields an on-call person searches by, that an error is logged
# with its type and a stack that points at the source, that Prometheus scrapes every
# replica, that a burst of real errors and slow requests makes the alerts go pending, then
# firing, then reach Alertmanager, that they clear when the traffic is healthy again, that
# stopping the API fires ApiDown, and that Grafana shows the dashboard from its files.
# Prints PASS or FAIL per check and exits non-zero if any fails. Takes about 7 minutes,
# most of it waiting out the alerts' `for` windows, which is the point of them.
#
#   DIAG_ROUTES=true docker compose --profile observability up -d --wait
#   sh scripts/obs-qa.sh
#
# Needs curl and jq, and the stack started as above: the fault routes (/api/diag) are off
# unless DIAG_ROUTES=true. Leave them off anywhere real people use the app.
set -u
COMPOSE=${COMPOSE:-docker compose}
BASE=${BASE:-http://127.0.0.1:8081}
PROM=${PROM:-http://127.0.0.1:9090}
AM=${AM:-http://127.0.0.1:9093}
GRAFANA=${GRAFANA:-http://127.0.0.1:3000}
failed=0
pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; failed=1; }
check() { if [ "$2" = "$3" ]; then pass "$1 ($2)"; else fail "$1: expected $3, got $2"; fi; }
note() { printf '      %s\n' "$1"; }
tmp=$(mktemp -d)
loops=
stop_loops() { [ -n "$loops" ] && kill $loops 2>/dev/null; loops=; }
cleanup() { stop_loops; rm -rf "$tmp"; }
trap cleanup EXIT
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
replicas() { $COMPOSE ps --status running -q api | wc -l | tr -d ' '; }
api_logs() { $COMPOSE logs --no-log-prefix --since "$started" api 2>/dev/null; }
promq() { curl -s --get "$PROM/api/v1/query" --data-urlencode "query=$1" | jq -r '.data.result[0].value[1] // "none"'; }
# The state of one alert in Prometheus: inactive, pending or firing.
alert_state() {
  curl -s "$PROM/api/v1/alerts" |
    jq -r --arg a "$1" '[.data.alerts[] | select(.labels.alertname == $a) | .state] | if length == 0 then "inactive" elif any(. == "firing") then "firing" else "pending" end'
}
# Seconds until an alert reaches a state, or "timeout" after $3 seconds.
wait_for() {
  i=0
  while [ "$(alert_state "$1")" != "$2" ]; do
    [ "$i" -ge "$3" ] && { echo timeout; return; }
    sleep 1; i=$((i + 1))
  done
  echo "$i"
}
in_am() {
  curl -s --get "$AM/api/v2/alerts" --data-urlencode "filter=alertname=\"$1\"" |
    jq -r '[.[] | select(.status.state == "active")] | length'
}
started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
run=$(date +%s)

check "0a. fault routes are on (DIAG_ROUTES=true)" "$(code "$BASE/api/diag/fast")" 200

echo "1. Structured logs"
code -H "X-Request-Id: obs-qa-$run" "$BASE/api/diag/fast" > /dev/null
# Not code(): it already names -o /dev/null, and curl writes one URL to the first -o only.
curl -s -H "X-Request-Id: obs-qa-err-$run" -o "$tmp/err.json" -w '%{http_code}' \
  "$BASE/api/diag/error" > "$tmp/err.code"
sleep 2
api_logs > "$tmp/api.log"
line=$(jq -Rc --arg id "obs-qa-$run" 'fromjson? | select(.requestId == $id)' < "$tmp/api.log" | head -n 1)
note "$line"
fields=$(printf '%s' "$line" | jq -r '[
    (.time | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$")),
    .level == "info", .service == "api", .route == "/api/diag/fast",
    .status_code == 200, (.ms | type == "number"), .msg == "request"
  ] | all' 2> /dev/null)
check "1a. a request is one JSON line: ISO time, level name, service, request id, route, status_code, ms" "${fields:-missing}" true
check "1b. the error answers 500" "$(cat "$tmp/err.code")" 500
leak=$(grep -c -e 'InjectedFailure' -e 'routes\.ts' -e '    at ' "$tmp/err.json")
check "1c. the visitor gets no error type or stack" "$leak" 0
err=$(jq -Rc --arg id "obs-qa-err-$run" 'fromjson? | select(.requestId == $id and .err)' < "$tmp/api.log" | head -n 1)
note "$(printf '%s' "$err" | jq -c '{time, level, requestId, route, err: {type: .err.type, message: .err.message}}')"
stack=$(printf '%s' "$err" | jq -r '[.level == "error", .err.type == "InjectedFailure", (.err.stack | test("src/diag/routes\\.ts:[0-9]+"))] | all' 2> /dev/null)
check "1d. the error is logged at error level with its type and a stack into the source" "${stack:-missing}" true
reqline=$(jq -Rr --arg id "obs-qa-err-$run" 'fromjson? | select(.requestId == $id and .msg == "request") | "\(.level) \(.status_code)"' < "$tmp/api.log")
check "1e. its request line has the same request id, at error level" "$reqline" "error 500"
notjson=$(grep -v '^[[:space:]]*$' "$tmp/api.log" | jq -R 'fromjson? // "x" | type' | grep -vc '"object"')
check "1f. every API log line since the start is JSON" "$notjson" 0

echo "2. Metrics"
# By container id: after earlier QA scales the API, replica 1 may no longer exist.
docker exec "$($COMPOSE ps -q --status running api | head -n 1)" node -e \
  "fetch('http://127.0.0.1:9464/metrics').then(r=>r.text()).then(t=>process.stdout.write(t))" > "$tmp/metrics.txt" 2>&1
grep -E '^http_requests_total\{|^http_request_duration_seconds_bucket\{|^forecast_cache_results_total\{' "$tmp/metrics.txt" | head -n 3 |
  while IFS= read -r m; do note "$m"; done
check "2a. a replica serves Prometheus metrics on its own port" \
  "$(grep -c '^# TYPE http_request_duration_seconds histogram' "$tmp/metrics.txt")" 1
check "2b. the metrics port isn't reachable through the load balancer" "$(code "$BASE/api/metrics")" 404
want=$(replicas); i=0
while [ "$(curl -s "$PROM/api/v1/targets?state=active" | jq '[.data.activeTargets[] | select(.labels.job == "api" and .health == "up")] | length')" != "$want" ] && [ "$i" -lt 30 ]; do
  sleep 1; i=$((i + 1))
done
check "2c. Prometheus scrapes every API replica (found by DNS)" \
  "$(curl -s "$PROM/api/v1/targets?state=active" | jq '[.data.activeTargets[] | select(.labels.job == "api" and .health == "up")] | length')" "$want"
i=0
while [ "$(promq 'sum(http_requests_total{job="api", route="/api/diag/error", status_code="500"})')" = none ] && [ "$i" -lt 20 ]; do
  sleep 1; i=$((i + 1))
done
check "2d. Prometheus counted the 500 by route and status" \
  "$(promq 'sum(http_requests_total{job="api", route="/api/diag/error", status_code="500"}) >= bool 1')" 1
check "2e. the alert rules are loaded" \
  "$(curl -s "$PROM/api/v1/rules" | jq -c '[.data.groups[].rules[].name] | sort')" '["ApiDown","ApiHighErrorRate","ApiSlowResponses"]'

echo "3. Alerts: about 30% errors and slow requests among steady healthy traffic"
for _ in 1 2; do (while :; do curl -s -o /dev/null "$BASE/api/diag/fast"; sleep 0.2; done) & loops="$loops $!"; done
(while :; do curl -s -o /dev/null "$BASE/api/diag/error?rate=0.3"; sleep 0.1; done) & loops="$loops $!"
for _ in 1 2 3; do (while :; do curl -s -o /dev/null "$BASE/api/diag/slow?ms=800"; done) & loops="$loops $!"; done
check "3a. ApiHighErrorRate goes pending (seconds)" "$(wait_for ApiHighErrorRate pending 60 | grep -c '^[0-9]')" 1
note "error ratio: $(promq 'sum(rate(http_requests_total{job="api", route!="/api/healthz", status_code=~"5.."}[1m])) / sum(rate(http_requests_total{job="api", route!="/api/healthz"}[1m]))')"
t=$(wait_for ApiHighErrorRate firing 120)
check "3b. then fires once it has lasted its 1-minute window" "$(echo "$t" | grep -c '^[0-9]')" 1
note "fired ${t} s after going pending"
i=0; while [ "$(in_am ApiHighErrorRate)" = 0 ] && [ "$i" -lt 30 ]; do sleep 1; i=$((i + 1)); done
check "3c. Alertmanager has ApiHighErrorRate" "$(in_am ApiHighErrorRate)" 1
t=$(wait_for ApiSlowResponses firing 200)
check "3d. ApiSlowResponses fires after its 2-minute window" "$(echo "$t" | grep -c '^[0-9]')" 1
note "p95: $(promq 'histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{job="api", route!="/api/healthz"}[2m])))') s"
check "3e. the summary names the problem in words" \
  "$(curl -s "$PROM/api/v1/alerts" | jq -r '[.data.alerts[] | select(.labels.alertname == "ApiHighErrorRate") | .annotations.runbook] | first')" \
  docs/runbooks/api-alerts.md#apihigherrorrate

# Errors and slow requests stop; the healthy traffic keeps going, so the alert clears
# because the ratio fell, not because the traffic did.
stop_loops
for _ in 1 2; do (while :; do curl -s -o /dev/null "$BASE/api/diag/fast"; sleep 0.2; done) & loops="$loops $!"; done
t=$(wait_for ApiHighErrorRate inactive 150)
check "3f. ApiHighErrorRate clears once requests succeed again" "$(echo "$t" | grep -c '^[0-9]')" 1
note "cleared after ${t} s"
stop_loops

echo "4. Alerts: every API replica stopped"
$COMPOSE stop api > /dev/null 2>&1
t=$(wait_for ApiDown firing 120)
check "4a. ApiDown fires" "$(echo "$t" | grep -c '^[0-9]')" 1
note "fired ${t} s after the replicas stopped"
i=0; while [ "$(in_am ApiDown)" = 0 ] && [ "$i" -lt 30 ]; do sleep 1; i=$((i + 1)); done
check "4b. Alertmanager has ApiDown" "$(in_am ApiDown)" 1
$COMPOSE start api > /dev/null 2>&1
i=0; while [ "$(code "$BASE/api/healthz")" != 200 ] && [ "$i" -lt 60 ]; do sleep 1; i=$((i + 1)); done
t=$(wait_for ApiDown inactive 60)
check "4c. ApiDown clears when the API is back" "$(echo "$t" | grep -c '^[0-9]')" 1

echo "5. Grafana"
pw=$(cat secrets/grafana_admin_password)
check "5a. Grafana is healthy" "$(curl -s "$GRAFANA/api/health" | jq -r .database)" ok
check "5b. it refuses requests without a login" "$(code "$GRAFANA/api/dashboards/uid/firstfrost-api")" 401
check "5c. the FirstFrost API dashboard is provisioned from its file" \
  "$(curl -s -u "admin:$pw" "$GRAFANA/api/dashboards/uid/firstfrost-api" | jq '.dashboard.panels | length')" 13
check "5d. its data source reaches Prometheus" \
  "$(curl -s -u "admin:$pw" "$GRAFANA/api/datasources/uid/prometheus/health" | jq -r .status)" OK

echo "6. Where things can reach"
check "6a. Grafana can't reach an API replica" \
  "$($COMPOSE exec -T grafana wget -T 3 -qO- http://api:9464/metrics > /dev/null 2>&1 && echo reached || echo refused)" refused
check "6b. Prometheus can't reach the database" \
  "$($COMPOSE exec -T prometheus wget -T 3 -qO- http://postgres:5432 > /dev/null 2>&1 && echo reached || echo refused)" refused
for s in prometheus:9090 alertmanager:9093 grafana:3000; do
  check "6c. ${s%%:*} is published on loopback only" "$($COMPOSE port "${s%%:*}" "${s##*:}" | cut -d: -f1)" 127.0.0.1
done

[ "$failed" -eq 0 ] && echo "All observability checks passed." || echo "Some observability checks failed."
exit "$failed"
