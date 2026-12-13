#!/bin/sh
# QA for polyglot persistence (ADR-011): gardens and plantings in Postgres, planting
# journals in MongoDB. Drives the real API with curl, then looks at what each database
# stored, as the database sees it. Prints PASS or FAIL per check and exits non-zero if any
# check fails. Needs curl and jq.
#
#   sh scripts/data-qa.sh                                  (full stack, through the load balancer)
#   BASE=http://127.0.0.1:8080 COMPOSE="docker compose -f compose.yaml -f compose.dev.yaml" \
#     sh scripts/data-qa.sh                                (pnpm dev:api against the dev databases)
set -u
# Without jq every id below comes back empty and the run fails in a long cascade of 404s,
# so stop before the first request and say which tool is missing.
for tool in curl jq; do
  command -v "$tool" >/dev/null 2>&1 || { echo "data-qa.sh needs $tool on PATH. Install it, then run this again." >&2; exit 2; }
done
COMPOSE=${COMPOSE:-docker compose}
BASE=${BASE:-http://127.0.0.1:8081}
failed=0
pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; failed=1; }
check() { if [ "$2" = "$3" ]; then pass "$1 ($2)"; else fail "$1: expected $3, got $2"; fi; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# api METHOD PATH JAR [JSON]: prints the status; the body lands in $tmp/body.
api() {
  if [ $# -ge 4 ]; then
    curl -s -o "$tmp/body" -w '%{http_code}' -b "$3" -c "$3" -X "$1" \
      -H 'content-type: application/json' --data "$4" "$BASE$2"
  else
    curl -s -o "$tmp/body" -w '%{http_code}' -b "$3" -c "$3" -X "$1" "$BASE$2"
  fi
}
body() { jq -r "$1" "$tmp/body"; }
psql_q() { $COMPOSE exec -T postgres psql -U postgres -d firstfrost -v ON_ERROR_STOP=1 "$@"; }
# As ff_app, the API's own Mongo user: what it can and can't do is the point.
mongo_q() {
  $COMPOSE exec -T mongo sh -c 'mongosh --quiet -u ff_app -p "$(cat /run/secrets/mongo_app_password)" \
    --authenticationDatabase admin firstfrost --eval "$1"' sh "$1"
}

run=$(date +%s)
A=$tmp/a.jar B=$tmp/b.jar
pw='correct horse battery staple'
check "0. register account A" "$(api POST /api/auth/register "$A" "{\"email\":\"qa-a-$run@example.com\",\"password\":\"$pw\"}")" 201
check "0. register account B" "$(api POST /api/auth/register "$B" "{\"email\":\"qa-b-$run@example.com\",\"password\":\"$pw\"}")" 201

# ---- 1. SQL: create, read, update, constraints ------------------------------
check "1a. crops list" "$(api GET /api/crops "$A")" 200
kale=$(body '.crops[] | select(.name == "Kale") | .id')
garlic=$(body '.crops[] | select(.name == "Garlic") | .id')

check "1b. create a garden with a planting, in one transaction" "$(api POST /api/gardens "$A" \
  "{\"name\":\"QA bed $run\",\"plantings\":[{\"cropId\":\"$kale\",\"label\":\"Lacinato\",\"plantedOn\":\"2026-09-20\"}]}")" 201
garden=$(body .garden.id)
planting=$(body '.garden.plantings[0].id')
echo "      garden $garden, planting $planting"

check "1c. same name again, other case, is refused" "$(api POST /api/gardens "$A" "{\"name\":\"qa BED $run\"}")" 409
check "1d. unknown crop is refused" "$(api POST /api/gardens "$A" \
  "{\"name\":\"Rollback $run\",\"plantings\":[{\"cropId\":\"$garlic\",\"plantedOn\":\"2026-10-15\"},{\"cropId\":\"00000000-0000-7000-8000-000000000000\",\"plantedOn\":\"2026-10-15\"}]}")" 400
check "1e. ...and nothing from that request was saved" \
  "$(psql_q -tAc "SELECT count(*) FROM gardens WHERE name = 'Rollback $run'")" 0
check "1f. add a second planting" "$(api POST "/api/gardens/$garden/plantings" "$A" \
  "{\"cropId\":\"$garlic\",\"plantedOn\":\"2026-10-20\",\"status\":\"planned\"}")" 201
check "1g. patch one field" "$(api PATCH "/api/plantings/$planting" "$A" '{"status":"harvested"}')" 200
check "1h. ...and the others keep their values" "$(body .planting.label)" Lacinato
check "1i. bad date (Feb 30) is a 400" "$(api POST "/api/gardens/$garden/plantings" "$A" \
  "{\"cropId\":\"$kale\",\"plantedOn\":\"2026-02-30\"}")" 400
check "1j. SQL-looking name is stored as text" "$(api POST /api/gardens "$A" \
  "{\"name\":\"Bed'); DROP TABLE gardens; -- $run\"}")" 201

echo "  Postgres, the garden as rows (3NF: crop data lives once, in crops):"
psql_q -c "SELECT g.name AS garden, p.label, c.name AS crop, c.frost_tolerance, p.planted_on, p.status
             FROM gardens g JOIN plantings p ON p.garden_id = g.id JOIN crops c ON c.id = p.crop_id
            WHERE g.id = '$garden' ORDER BY p.planted_on" | sed 's/^/    /'
check "1k. the database itself refuses an orphan planting" \
  "$(psql_q -tAc "INSERT INTO plantings (garden_id, crop_id, planted_on) VALUES (gen_random_uuid(), '$kale', '2026-01-01')" 2>&1 \
    | grep -c 'violates foreign key constraint')" 1

# ---- 2. Owner isolation -----------------------------------------------------
check "2a. B reading A's garden" "$(api GET "/api/gardens/$garden" "$B")" 404
check "2b. B deleting A's planting" "$(api DELETE "/api/plantings/$planting" "$B")" 404
check "2c. a non-UUID id never reaches a query" "$(api GET "/api/gardens/1%20OR%201=1" "$A")" 404

# ---- 3. NoSQL: journal documents --------------------------------------------
check "3a. start the planting's journal" "$(api POST "/api/plantings/$planting/journal" "$A" '{}')" 201
check "3b. a second journal for it is refused" "$(api POST "/api/plantings/$planting/journal" "$A" '{}')" 409
for entry in '{"kind":"water","note":"Deep soak","liters":4.5}' \
             '{"kind":"observe","note":"Aphids on two leaves"}' \
             '{"kind":"harvest","note":"First picking","grams":340}' \
             '{"kind":"frost","note":"Row cover on","lowC":-3,"covered":true}'; do
  check "3c. add $(printf '%s' "$entry" | jq -r .kind) entry" "$(api POST "/api/plantings/$planting/journal/entries" "$A" "$entry")" 201
done
entry=$(body .entry.id)
check "3d. an observation without a note" "$(api POST "/api/plantings/$planting/journal/entries" "$A" '{"kind":"observe","note":""}')" 400
check "3e. an operator object instead of text" \
  "$(api POST "/api/plantings/$planting/journal/entries" "$A" '{"kind":"observe","note":{"$ne":""}}')" 400
check "3f. edit one entry in place" "$(api PATCH "/api/plantings/$planting/journal/entries/$entry" "$A" '{"note":"Covered at dusk"}')" 200
check "3g. read the whole history in one request" "$(api GET "/api/plantings/$planting/journal" "$A")" 200
check "3h. ...with every entry embedded" "$(body .journal.entryCount)" 4
check "3i. B reading A's journal" "$(api GET "/api/plantings/$planting/journal" "$B")" 404
check "3j. rename the garden" "$(api PATCH "/api/gardens/$garden" "$A" "{\"name\":\"QA bed renamed $run\"}")" 200

echo "  MongoDB, the same planting as one document:"
mongo_q "printjson(db.journals.findOne({ _id: '$planting' }, { 'entries.at': 0 }))" | sed 's/^/    /'
check "3k. the copied garden name followed the rename" \
  "$(mongo_q "print(db.journals.findOne({ _id: '$planting' }).garden.name)")" "QA bed renamed $run"
check "3l. the validator refuses a malformed document" \
  "$(mongo_q "try { db.journals.insertOne({ _id: 'nope', admin: true }); print('inserted') } catch (e) { print(e.code) }")" 121
check "3m. the API's user can't drop the collection" \
  "$(mongo_q "try { db.journals.drop(); print('dropped') } catch (e) { print(e.codeName) }")" Unauthorized
check "3n. listing uses the owner_recent index" \
  "$(mongo_q "const p = db.journals.find({ ownerId: 'x' }).sort({ updatedAt: -1 }).explain(); print(JSON.stringify(p.queryPlanner.winningPlan).includes('owner_recent'))")" true

# ---- 4. Delete cascades across both stores ----------------------------------
check "4a. delete the garden" "$(api DELETE "/api/gardens/$garden" "$A")" 204
check "4b. its plantings are gone (ON DELETE CASCADE)" \
  "$(psql_q -tAc "SELECT count(*) FROM plantings WHERE garden_id = '$garden'")" 0
check "4c. its journals are gone (the API's cleanup)" \
  "$(mongo_q "print(db.journals.countDocuments({ gardenId: '$garden' }))")" 0

# ---- 5. MongoDB down: only the journals go ---------------------------------
# Postgres is the source of truth. With MongoDB stopped, gardens keep working (through the
# load balancer too: a 503 from the API doesn't bench a replica), journal requests get a
# 503 in plain words, and garden changes still succeed. Once MongoDB is back, the owner's
# journal list repairs what the outage left undone.
api POST /api/gardens "$A" "{\"name\":\"Outage kept $run\",\"plantings\":[{\"cropId\":\"$kale\",\"plantedOn\":\"2026-09-20\"}]}" >/dev/null
kept=$(body .garden.id) kept_p=$(body '.garden.plantings[0].id')
api POST /api/gardens "$A" "{\"name\":\"Outage gone $run\",\"plantings\":[{\"cropId\":\"$garlic\",\"plantedOn\":\"2026-10-15\"}]}" >/dev/null
gone=$(body .garden.id) gone_p=$(body '.garden.plantings[0].id')
api POST "/api/plantings/$kept_p/journal" "$A" '{}' >/dev/null
api POST "/api/plantings/$gone_p/journal" "$A" '{}' >/dev/null

$COMPOSE stop mongo >/dev/null 2>&1
check "5a. MongoDB down: the journal list" "$(api GET /api/journals "$A")" 503
check "5b. ...says so in plain words" "$(body .error)" "Journals are unavailable right now. Try again in a few minutes."
ok=0
for _ in 1 2 3; do
  api GET /api/journals "$A" >/dev/null
  [ "$(api GET /api/gardens "$A")" = 200 ] && ok=$((ok + 1))
done
check "5c. gardens still load between journal requests" "$ok" 3
check "5d. rename a garden" "$(api PATCH "/api/gardens/$kept" "$A" "{\"name\":\"Outage renamed $run\"}")" 200
check "5e. delete a garden" "$(api DELETE "/api/gardens/$gone" "$A")" 204
check "5f. ...gone from Postgres" "$(psql_q -tAc "SELECT count(*) FROM gardens WHERE id = '$gone'")" 0

$COMPOSE up -d --wait mongo >/dev/null 2>&1
for _ in $(seq 1 20); do
  [ "$(api GET /api/journals "$A")" = 200 ] && break
  sleep 1
done
check "5g. MongoDB back: the journal list" "$(api GET /api/journals "$A")" 200
check "5h. ...shows the new garden name" \
  "$(body "[.journals[] | select(.id == \"$kept_p\")][0].garden.name")" "Outage renamed $run"
check "5i. ...and the deleted garden's journal is gone" \
  "$(mongo_q "print(db.journals.countDocuments({ _id: '$gone_p' }))")" 0
api DELETE "/api/gardens/$kept" "$A" >/dev/null

echo
[ "$failed" -eq 0 ] && echo "All data checks passed." || echo "Some data checks FAILED."
exit "$failed"
