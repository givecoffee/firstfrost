#!/bin/sh
# Zero-downtime update of the API replicas. `docker compose up -d` replaces every replica at
# once, so if the new build never gets healthy, nothing is left to serve (tested: 240 of 250
# requests got 502). This starts the new replicas first, waits until they are healthy, and
# only then retires the old ones, one at a time, while the load balancer routes to whatever
# is up. A build that fails its health check is removed and the old replicas stay. ADR-010.
#
# Build the new images first, then run this with the same FF_TAG (and GIT_SHA):
#   FF_TAG=1.4.0 GIT_SHA=$(git rev-parse --short HEAD) docker compose build
#   FF_TAG=1.4.0 sh scripts/rolling-update.sh
#
# Migrations run first, so they must keep working with the code that is still running
# (add columns and tables; remove things only in a later release).
set -eu
COMPOSE=${COMPOSE:-docker compose}

old=$($COMPOSE ps -q api)
count=$(printf '%s\n' "$old" | grep -c . || true)
[ "$count" -ge 1 ] || { echo "No API replicas are running. Start the stack first."; exit 1; }
echo "Updating $count API replicas to firstfrost-api:${FF_TAG:-local}"

echo "1. Migrations"
$COMPOSE run --rm --no-deps migrate

echo "2. Start $count new replicas beside the old ones and wait until they are healthy"
# --no-recreate leaves the old replicas alone; only the added ones use the new image.
if ! $COMPOSE up -d --no-deps --no-recreate --scale api=$((count * 2)) --wait --wait-timeout 90 api; then
  # A build that never gets healthy never takes traffic from the old replicas.
  echo "The new replicas did not become healthy. Removing them; the old ones keep serving."
  for id in $($COMPOSE ps -aq api); do
    printf '%s\n' "$old" | grep -qx "$id" || docker rm -f "$id" > /dev/null
  done
  exit 1
fi

echo "3. Retire the old replicas one at a time"
for id in $old; do
  name=$(docker inspect -f '{{.Name}}' "$id" | tr -d /)
  # SIGTERM: the replica finishes what it is serving. The load balancer re-reads Docker's
  # DNS every 2s and retries a request that can't reach a replica, so nothing is dropped.
  docker stop "$id" > /dev/null
  docker rm "$id" > /dev/null
  echo "   retired $name"
  sleep 2
done

echo "Done. Now serving:"
$COMPOSE ps api --format '  {{.Name}}  {{.Image}}  {{.Status}}'
