#!/bin/sh
# Checks scripts/init-secrets.sh against an openssl that ends its lines in CRLF, like a
# Windows build does. No Docker needed; CI runs it in the check job.
#   1. new secrets come out as hex and a plain LF, never a CR
#   2. a secret file left with a CR by an older version is repaired, and the RabbitMQ and
#      Valkey user files hashed from it are rebuilt
#   3. those hashes are of the password without the CR, the one the API sends
#   4. a second run changes nothing
#   5. a password file replaced after the user files were made gets those files rebuilt
set -eu
repo=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

mkdir -p "$tmp/app/scripts" "$tmp/bin"
cp "$repo/scripts/init-secrets.sh" "$tmp/app/scripts/"
cp "$repo/.env.example" "$tmp/app/"
real=$(command -v openssl)
# A stand-in openssl: `rand -hex` and base64 encoding answer in CRLF; everything else is the
# real one.
cat > "$tmp/bin/openssl" <<SH
#!/bin/sh
if [ "\$1" = rand ] && [ "\$2" = -hex ]; then "$real" "\$@" | sed 's/\$/\r/'
elif [ "\$1" = base64 ] && [ "\$2" != -d ]; then "$real" "\$@" | sed 's/\$/\r/'
else exec "$real" "\$@"; fi
SH
chmod +x "$tmp/bin/openssl"
export PATH="$tmp/bin:$PATH"

fail=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got '$2', want '$3'"; fail=1; fi; }
cr=$(printf '\r')
crs() { grep -l "$cr" "$tmp/app/secrets/"* 2>/dev/null | wc -l | tr -d ' '; }

# 1. A fresh run.
sh "$tmp/app/scripts/init-secrets.sh" > /dev/null
check "the stand-in openssl ends its line in CRLF" "$(openssl rand -hex 1 | tail -c 2 | od -An -c | tr -d ' \n')" '\r\n'
check "no secret file holds a CR" "$(crs)" 0
check "a secret is 48 hex digits and a newline" \
  "$(grep -c '^[0-9a-f]\{48\}$' "$tmp/app/secrets/db_migrator_password")" 1

# 2. An older run left CRs behind, and hashed them into the broker and cache user files.
for f in db_migrator_password rabbitmq_api_password valkey_app_password; do
  printf '%s\r\n' "$(tr -d '\n' < "$tmp/app/secrets/$f")" > "$tmp/app/secrets/$f"
done
echo stale > "$tmp/app/secrets/rabbitmq_users.json"
echo stale > "$tmp/app/secrets/valkey_users.acl"
out=$(sh "$tmp/app/scripts/init-secrets.sh" 2>&1)
check "the CRs are repaired" "$(crs)" 0
check "it says which files it repaired" "$(echo "$out" | grep -c '^repaired secrets/')" 3
check "it says the database volume must be made again" "$(echo "$out" | grep -c 'docker compose down -v')" 1
check "the RabbitMQ users are rebuilt" "$(grep -c stale "$tmp/app/secrets/rabbitmq_users.json")" 0
check "the Valkey users are rebuilt" "$(grep -c stale "$tmp/app/secrets/valkey_users.acl")" 0

# 3. The hashes match the password as the API reads it (trimmed).
pw=$(tr -d '\r\n' < "$tmp/app/secrets/valkey_app_password")
want=$(printf '%s' "$pw" | "$real" dgst -sha256 -r | cut -d' ' -f1)
check "the Valkey hash is of the password without a CR" \
  "$(grep -c "^user ff_app on #$want " "$tmp/app/secrets/valkey_users.acl")" 1
hash=$(sed -n 's/.*"name": "ff_api", "password_hash": "\([^"]*\)".*/\1/p' "$tmp/app/secrets/rabbitmq_users.json")
printf '%s' "$hash" | "$real" base64 -d -A > "$tmp/h"
head -c 4 "$tmp/h" > "$tmp/salt"
pw=$(tr -d '\r\n' < "$tmp/app/secrets/rabbitmq_api_password")
want=$({ cat "$tmp/salt"; printf '%s' "$pw"; } | "$real" dgst -sha256 -binary | od -An -tx1 | tr -d ' \n')
got=$(tail -c 32 "$tmp/h" | od -An -tx1 | tr -d ' \n')
check "the RabbitMQ hash is of the password without a CR" "$got" "$want"

# 4. A second run changes nothing.
before=$(cat "$tmp/app/secrets/"* | "$real" dgst -sha256 -r)
out=$(sh "$tmp/app/scripts/init-secrets.sh" 2>&1)
check "a second run changes nothing" "$(cat "$tmp/app/secrets/"* | "$real" dgst -sha256 -r)" "$before"
check "and repairs nothing" "$(echo "$out" | grep -c '^repaired')" 0

# 5. A password replaced after the user files were made: the old hashes would only get
# "not authorized", so both files are rebuilt from the passwords as they are now.
"$real" rand -hex 24 > "$tmp/app/secrets/rabbitmq_admin_password"
"$real" rand -hex 24 > "$tmp/app/secrets/valkey_admin_password"
out=$(sh "$tmp/app/scripts/init-secrets.sh" 2>&1)
check "it says the RabbitMQ users didn't match" "$(echo "$out" | grep -c "rabbitmq_users.json didn't match")" 1
check "it says the Valkey users didn't match" "$(echo "$out" | grep -c "valkey_users.acl didn't match")" 1
hash=$(sed -n 's/.*"name": "ff_admin", "password_hash": "\([^"]*\)".*/\1/p' "$tmp/app/secrets/rabbitmq_users.json")
printf '%s' "$hash" | "$real" base64 -d -A > "$tmp/h"
head -c 4 "$tmp/h" > "$tmp/salt"
want=$({ cat "$tmp/salt"; tr -d '\r\n' < "$tmp/app/secrets/rabbitmq_admin_password"; } | "$real" dgst -sha256 -binary | od -An -tx1 | tr -d ' \n')
got=$(tail -c 32 "$tmp/h" | od -An -tx1 | tr -d ' \n')
check "the new RabbitMQ admin hash is of the new password" "$got" "$want"
want=$(tr -d '\r\n' < "$tmp/app/secrets/valkey_admin_password" | "$real" dgst -sha256 -r | cut -d' ' -f1)
check "the new Valkey admin hash is of the new password" \
  "$(grep -c "^user ff_admin on #$want " "$tmp/app/secrets/valkey_users.acl")" 1
out=$(sh "$tmp/app/scripts/init-secrets.sh" 2>&1)
check "and the run after that rebuilds nothing" "$(echo "$out" | grep -c "didn't match")" 0

exit $fail
