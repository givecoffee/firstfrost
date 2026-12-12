#!/bin/sh
# A k6 traffic spike on one garden's forecast (loadtest/forecast.js), for the autoscaling demo
# and for scripts/scale-qa.sh. Registers a throwaway user, gives them a garden with a
# location, warms the cache, then runs k6 in a container and prints its summary. Exits with
# k6's status (non-zero if a threshold failed). Needs curl, jq and Docker.
#
#   sh scripts/spike.sh                    # 40 users, 15 s ramp, 60 s hold, 10 s down
#   VUS=60 HOLD=120s sh scripts/spike.sh
#
# Run `pnpm autoscale` in another terminal to watch it scale.
set -u
BASE=${BASE:-http://127.0.0.1:8081}
K6_IMAGE=grafana/k6:2.4.0@sha256:3d8e5c7f1d53ec59408c2ffbd9943602a0985ffcbd4a2430ec00f3ffca89796e
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
api() {
  curl -s -o "$tmp/body" -w '%{http_code}' -b "$tmp/jar" -c "$tmp/jar" -X "$1" \
    -H 'content-type: application/json' ${3:+--data "$3"} "$BASE$2"
}
need() { [ "$1" = "$2" ] || { echo "spike: $3 answered $1" >&2; exit 2; }; }

run=$(date +%s)
need "$(api POST /api/auth/register "{\"email\":\"spike-$run@example.com\",\"password\":\"correct horse battery staple\"}")" 201 register
need "$(api POST /api/gardens "{\"name\":\"Spike $run\",\"kind\":\"outdoor\",\"plantings\":[],\"location\":{\"lat\":40.0,\"lon\":-105.3}}")" 201 "create garden"
garden=$(jq -r .garden.id "$tmp/body")
need "$(api GET "/api/gardens/$garden/forecast")" 200 "first forecast"
# The session cookie from curl's jar (HttpOnly cookies are written with a #HttpOnly_ prefix).
cookie=$(awk -F '\t' 'NF == 7 && (!/^#/ || /^#HttpOnly_/) { print $6 "=" $7; exit }' "$tmp/jar")
echo "garden $garden, cache warmed; spiking ${VUS:-40} users for ${HOLD:-60s}"

# k6 reaches the app on the host's loopback. Linux: share the host's network. Docker
# Desktop (macOS, Windows) can't, so it goes through host.docker.internal instead.
net="--network host" target=$BASE
if [ "$(uname -s)" != Linux ]; then net="" target=$(echo "$BASE" | sed 's#//127\.0\.0\.1#//host.docker.internal#; s#//localhost#//host.docker.internal#'); fi
# shellcheck disable=SC2086
docker run --rm -i $net -e BASE="$target" -e COOKIE="$cookie" -e GARDEN="$garden" \
  -e VUS="${VUS:-40}" -e RAMP="${RAMP:-15s}" -e HOLD="${HOLD:-60s}" -e DOWN="${DOWN:-10s}" \
  "$K6_IMAGE" run --quiet - < loadtest/forecast.js
