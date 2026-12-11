#!/bin/sh
# Week 03 QA for the load balancer: distribution, failover, isolation, health.
# Run against the full stack (`docker compose up -d`). Prints PASS or FAIL per check
# and exits non-zero if any check fails.
#
#   sh scripts/lb-qa.sh
#   COMPOSE="docker compose -p other" LB=http://127.0.0.1:8081 sh scripts/lb-qa.sh
set -u
COMPOSE=${COMPOSE:-docker compose}
LB=${LB:-http://127.0.0.1:8081}
failed=0
pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; failed=1; }
instance() { curl -s -o /dev/null -D - --max-time 5 "$LB/api/healthz" | tr -d '\r' | sed -n 's/^[Xx]-[Ii]nstance: //p'; }

replicas=$($COMPOSE ps -q api)
count=$(printf '%s\n' "$replicas" | grep -c .)
echo "API replicas running: $count"
[ "$count" -ge 2 ] || { fail "need at least 2 replicas (docker compose up -d --scale api=2)"; exit 1; }

# 1. Round-robin: 12 requests, every replica answers, and no replica answers twice in a row.
seq_file=$(mktemp)
for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do instance; done > "$seq_file"
echo "Who answered:"; sort "$seq_file" | uniq -c | sed 's/^/  /'
distinct=$(sort -u "$seq_file" | grep -c .)
repeats=$(uniq -d "$seq_file" | grep -c .)
[ "$distinct" -eq "$count" ] && [ "$repeats" -eq 0 ] \
  && pass "1. round-robin across all $count replicas" \
  || fail "1. round-robin (distinct=$distinct of $count, back-to-back repeats=$repeats)"

# 2. Failover: stop one replica in the middle of 40 requests. Every request must still get 200.
victim=$(printf '%s\n' "$replicas" | head -n 1)
codes=$(mktemp)
( i=0; while [ $i -lt 40 ]; do
    curl -s -o /dev/null -w '%{http_code}\n' --max-time 6 "$LB/api/healthz"; i=$((i + 1)); sleep 0.1
  done ) > "$codes" &
loop=$!
sleep 1
docker stop "$victim" > /dev/null
wait $loop
bad=$(grep -vc '^200$' "$codes")
[ "$bad" -eq 0 ] && pass "2a. failover: 40/40 answered 200 while a replica stopped" \
  || fail "2a. failover: $bad of 40 were not 200 ($(sort "$codes" | uniq -c | tr '\n' ' '))"
docker start "$victim" > /dev/null
printf 'Waiting for the stopped replica to rejoin'
seen=0; i=0
while [ $i -lt 30 ]; do
  for _ in 1 2 3 4; do instance; done | sort -u | grep -c . | grep -q "^$count$" && { seen=1; break; }
  printf '.'; sleep 2; i=$((i + 1))
done
echo
[ "$seen" -eq 1 ] && pass "2b. the restarted replica is back in rotation" || fail "2b. restarted replica never rejoined"

# 3. Isolation: no replica publishes a port, and the host can't reach one directly.
for id in $replicas; do
  name=$(docker inspect -f '{{.Name}}' "$id" | tr -d /)
  ports=$(docker port "$id")
  [ -z "$ports" ] && pass "3a. $name publishes no port" || fail "3a. $name publishes: $ports"
  for ip in $(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$id"); do
    if curl -s -o /dev/null --max-time 3 "http://$ip:8080/api/healthz"; then
      fail "3b. host reached $name directly at $ip:8080"
    else
      pass "3b. host can't reach $name at $ip:8080"
    fi
  done
done
curl -s -o /dev/null --max-time 3 http://127.0.0.1:8080/api/healthz \
  && fail "3c. something answers on host port 8080" || pass "3c. nothing answers on host port 8080"

# 4. Health through the load balancer.
lb=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$LB/lb/healthz")
api=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$LB/api/healthz")
[ "$lb" = 200 ] && [ "$api" = 200 ] && pass "4. load balancer 200, API through it 200" \
  || fail "4. health: lb=$lb api=$api"

rm -f "$seq_file" "$codes"
[ $failed -eq 0 ] && echo "All checks passed." || echo "Some checks failed."
exit $failed
