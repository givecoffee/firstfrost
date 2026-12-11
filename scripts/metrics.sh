#!/bin/sh
# Prints one API replica's Prometheus metrics (ADR-014). The metrics port isn't published
# or proxied, so this asks the replica itself, from inside its container.
#
#   sh scripts/metrics.sh          # replica 1
#   sh scripts/metrics.sh 2        # replica 2
#   sh scripts/metrics.sh | grep http_requests_total
set -eu
COMPOSE=${COMPOSE:-docker compose}
$COMPOSE exec -T --index "${1:-1}" api node -e \
  "fetch('http://127.0.0.1:9464/metrics').then(r => r.text()).then(t => process.stdout.write(t))"
