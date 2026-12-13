#!/bin/sh
# QA for the load balancer: distribution, failover, isolation, health.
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

# 1. Round-robin: 12 requests, every replica answers, and the load is shared evenly.
# Caddy finds the replicas through Docker's DNS (`dynamic a`, refreshed every 2s) and rotates
# through them in the order DNS returned them. Docker shuffles that order on each lookup, so
# when the list refreshes the rotation can start again on the replica that just answered.
# That makes an occasional back-to-back repeat normal, so this checks the totals instead of
# a strict A-B-A-B pattern. One curl sends all 12 on one connection, so they usually fit in
# one refresh window; on a slow shell they can span several.
seq_file=$(mktemp)
set --
for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do set -- "$@" -o /dev/null "$LB/api/healthz"; done
curl -s --max-time 10 -w '%header{x-instance}\n' "$@" | tr -d '\r' | grep . > "$seq_file"
echo "Who answered:"; sort "$seq_file" | uniq -c | sed 's/^/  /'
answered=$(grep -c . "$seq_file")
distinct=$(sort -u "$seq_file" | grep -c .)
repeats=$(uniq -d "$seq_file" | grep -c .)
spread=$(sort "$seq_file" | uniq -c | awk 'NR == 1 { lo = hi = $1 } { if ($1 < lo) lo = $1; if ($1 > hi) hi = $1 } END { print hi - lo }')
if [ "$answered" -eq 12 ] && [ "$distinct" -eq "$count" ] && [ "$spread" -le 2 ]; then
  pass "1. round-robin: all $count replicas answered, totals within 2 of each other (back-to-back repeats: $repeats)"
else
  fail "1. round-robin (answered=$answered of 12, replicas=$distinct of $count, spread=$spread)"
fi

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
# On Docker Desktop (Windows, macOS) the containers run in a VM, so a curl from your own
# shell can't reach a container address whatever the config says (3b). 3d asks again from
# inside the Docker host itself (the VM there, the server on Linux), which is the check the
# isolated gateway actually decides. It runs wget from the load balancer's image, which has
# it, so nothing is pulled. It first reaches the load balancer on the public network, which
# has a normal gateway, so a PASS below can't come from a probe that never worked.
lb_id=$($COMPOSE ps -q lb | head -n 1)
lb_image=$(docker inspect -f '{{.Config.Image}}' "$lb_id")
lb_edge_ip=$(docker inspect -f '{{range $n, $v := .NetworkSettings.Networks}}{{$n}} {{$v.IPAddress}}{{"\n"}}{{end}}' "$lb_id" | sed -n 's/.*_edge //p')
from_docker_host() {
  docker run --rm --network host --entrypoint wget "$lb_image" -q -T 3 -O- "$1" > /dev/null 2>&1
}
if from_docker_host "http://$lb_edge_ip:8080/lb/healthz"; then
  pass "3d. probe: the Docker host reaches the load balancer on the public network at $lb_edge_ip"
else
  fail "3d. probe: the Docker host couldn't reach the load balancer at $lb_edge_ip, so 3d can't be trusted"
fi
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
    if from_docker_host "http://$ip:8080/api/healthz"; then
      fail "3d. the Docker host reached $name directly at $ip:8080"
    else
      pass "3d. the Docker host can't reach $name at $ip:8080"
    fi
  done
done
# Only a FirstFrost replica sends X-Instance, so another program on port 8080 (a local web
# server, say) is reported, not counted as a leak.
on8080=$(curl -s -o /dev/null -D - --max-time 3 http://127.0.0.1:8080/api/healthz | tr -d '\r')
if printf '%s\n' "$on8080" | grep -qi '^x-instance:'; then
  fail "3c. a FirstFrost replica answers on host port 8080"
elif [ -n "$on8080" ]; then
  pass "3c. no replica on host port 8080 (another program answers there, not FirstFrost)"
else
  pass "3c. nothing answers on host port 8080"
fi

# 4. Health through the load balancer.
lb=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$LB/lb/healthz")
api=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$LB/api/healthz")
[ "$lb" = 200 ] && [ "$api" = 200 ] && pass "4. load balancer 200, API through it 200" \
  || fail "4. health: lb=$lb api=$api"

rm -f "$seq_file" "$codes"
[ $failed -eq 0 ] && echo "All checks passed." || echo "Some checks failed."
exit $failed
