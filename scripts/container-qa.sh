#!/bin/sh
# QA for the container images and the Compose stack: image size and user, endpoints,
# scaling to 3, self-healing, and resource limits. Run against the full stack after
# `docker compose build` and `docker compose up -d --wait`. Prints PASS or FAIL per check and
# exits non-zero if any check fails. Leaves the stack at the replica count it found.
#
#   sh scripts/container-qa.sh
#   COMPOSE="docker compose -p other" LB=http://127.0.0.1:8081 sh scripts/container-qa.sh
set -u
COMPOSE=${COMPOSE:-docker compose}
LB=${LB:-http://127.0.0.1:8081}
TAG=${FF_TAG:-local}
failed=0
pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; failed=1; }
healthy_count() { n=0; for id in $($COMPOSE ps -q api); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$id")" = healthy ] && n=$((n + 1)); done; echo $n; }

# 1. Images: tagged, lean, non-root, and the API image has no shell or package manager.
images=$(docker image ls --format '{{.Repository}}:{{.Tag}}  {{.Size}}' | grep -E "^firstfrost-(api|web|worker):$TAG ")
printf '%s\n' "$images" | sed 's/^/  /'
[ "$(printf '%s\n' "$images" | grep -c .)" -eq 3 ] && pass "1a. all three images built and tagged $TAG" \
  || fail "1a. expected firstfrost-api, -web and -worker:$TAG (run docker compose build)"
for img in firstfrost-api firstfrost-web firstfrost-worker; do
  user=$(docker image inspect -f '{{.Config.User}}' "$img:$TAG" 2>/dev/null)
  case "$user" in ''|root|0|0:*) fail "1b. $img:$TAG runs as '${user:-root}'" ;;
    *) pass "1b. $img:$TAG runs as $user, not root" ;; esac
done
# Measured as the unpacked filesystem (docker export), because `docker image inspect .Size`
# means different things on different image stores: the download size on some, the disk
# usage (download plus unpacked) on Docker Desktop.
size=0
if cid=$(docker create "firstfrost-api:$TAG" 2>/dev/null); then
  size=$(docker export "$cid" | wc -c | tr -d ' \r')
  docker rm "$cid" > /dev/null
fi
[ "$size" -gt 0 ] && [ "$size" -lt 210000000 ] && pass "1c. API image unpacks to $((size / 1000000)) MB (budget 210 MB)" \
  || fail "1c. API image unpacks to $((size / 1000000)) MB (budget 210 MB)"
for svc in api worker; do
  id=$($COMPOSE ps -q $svc | head -n 1)
  if docker exec "$id" sh -c true > /dev/null 2>&1; then fail "1d. the $svc container has a shell"
  else pass "1d. the $svc container has no shell to exec into"; fi
  if docker exec "$id" npm -v > /dev/null 2>&1; then fail "1d. the $svc container has npm"
  else pass "1d. the $svc container has no npm"; fi
done
echo "Processes (UID 1000 is node, 65534 is nobody, 100 is rabbitmq):"
for svc in api worker lb rabbitmq; do
  id=$($COMPOSE ps -q $svc | head -n 1)
  docker top "$id" -o uid,pid,comm | sed "s/^/  $svc  /"
  uid=$(docker top "$id" -o uid,pid | awk 'NR == 2 { print $1 }')
  [ "$uid" != 0 ] && pass "1e. $svc process runs as UID $uid" || fail "1e. $svc process runs as root"
done

# 2. Endpoints through the load balancer.
page=$(curl -s -o /dev/null -w '%{http_code} %{content_type}' --max-time 5 "$LB/")
case "$page" in "200 text/html"*) pass "2a. web page: $page" ;; *) fail "2a. web page: $page" ;; esac
csp=$(curl -s -D - -o /dev/null --max-time 5 "$LB/" | tr -d '\r' | grep -ci '^content-security-policy:')
[ "$csp" -eq 1 ] && pass "2b. web page sends a Content-Security-Policy" || fail "2b. no CSP on the web page"
body=$(curl -s --max-time 5 "$LB/api/healthz")
echo "  /api/healthz: $body"
case "$body" in *'"status":"ok"'*'"instance":"'*'"uptimeSeconds":'*) pass "2c. healthz is ok and shows the replica (container hostname) and its uptime" ;;
  *) fail "2c. healthz: $body" ;; esac

# 3. Scale to 3 and wait for all three to be healthy.
start=$($COMPOSE ps -q api | grep -c .)
$COMPOSE up -d --no-recreate --no-build --scale api=3 --wait api > /dev/null 2>&1
h=$(healthy_count)
[ "$h" -eq 3 ] && pass "3a. scaled to 3 replicas, all healthy" || fail "3a. scaled to 3, $h healthy"
seen=$(for _ in 1 2 3 4 5 6 7 8 9; do curl -s -o /dev/null -D - --max-time 5 "$LB/api/healthz" \
  | tr -d '\r' | sed -n 's/^[Xx]-[Ii]nstance: //p'; done | sort -u | grep -c .)
[ "$seen" -eq 3 ] && pass "3b. the load balancer sends traffic to all 3" || fail "3b. only $seen of 3 answered"

# 4. Self-healing. The app process in one replica dies; Docker's restart policy starts it
#    again, and the load balancer serves every request meanwhile.
victim=$($COMPOSE ps -q api | head -n 1)
before=$(docker inspect -f '{{.RestartCount}}' "$victim")
codes=$(mktemp)
( i=0; while [ $i -lt 60 ]; do curl -s -o /dev/null -w '%{http_code}\n' --max-time 6 "$LB/api/healthz"
    i=$((i + 1)); sleep 0.25; done ) > "$codes" &
loop=$!
sleep 1
docker exec "$victim" node -e "process.kill(1, 'SIGTERM')"
back=0; i=0
while [ $i -lt 30 ]; do
  s=$(docker inspect -f '{{.State.Status}} {{.RestartCount}} {{.State.Health.Status}}' "$victim")
  case "$s" in "running $((before + 1)) healthy") back=1; break ;; esac
  sleep 1; i=$((i + 1))
done
wait $loop
[ "$back" -eq 1 ] && pass "4a. the crashed replica was restarted by Docker and is healthy again (${i}s)" \
  || fail "4a. replica state: $s"
bad=$(grep -vc '^200$' "$codes")
[ "$bad" -eq 0 ] && pass "4b. 60/60 requests answered 200 during the crash" || fail "4b. $bad of 60 failed"

# 4c. `docker kill` is different: Docker records it as the operator stopping the container on
#     purpose, so no restart policy brings it back. Compose puts it back on the next `up`.
victim=$($COMPOSE ps -q api | tail -n 1)
docker kill "$victim" > /dev/null
sleep 3
state=$(docker inspect -f '{{.State.Status}}' "$victim")
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 6 "$LB/api/healthz")
[ "$state" = exited ] && [ "$code" = 200 ] \
  && pass "4c. after docker kill the replica stays down, as Docker intends, and the site still answers 200" \
  || fail "4c. after docker kill: state=$state, site=$code"
$COMPOSE up -d --no-recreate --no-build --scale api=3 --wait api > /dev/null 2>&1
h=$(healthy_count)
[ "$h" -eq 3 ] && pass "4d. docker compose up put it back: 3 healthy" || fail "4d. $h of 3 healthy after up"

# 5. Every service has CPU and memory limits, and the app containers have read-only roots.
for id in $($COMPOSE ps -aq); do
  name=$(docker inspect -f '{{.Name}}' "$id" | tr -d /)
  set -- $(docker inspect -f '{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.ReadonlyRootfs}}' "$id")
  [ "$1" -gt 0 ] && [ "$2" -gt 0 ] \
    && pass "5a. $name limited to $(awk "BEGIN{print $1/1e9}") CPU, $(($2 / 1048576)) MB" \
    || fail "5a. $name has no CPU or memory limit"
  case "$name" in *postgres*) ;; *) [ "$3" = true ] && pass "5b. $name root filesystem is read-only" \
    || fail "5b. $name root filesystem is writable" ;; esac
done

$COMPOSE up -d --no-recreate --no-build --scale api="$start" api > /dev/null 2>&1
echo "Back to $start replicas."
[ "$failed" -eq 0 ] && echo "All checks passed." || echo "Some checks failed."
exit "$failed"
