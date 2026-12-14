#!/bin/sh
# Creates the database passwords as files in ./secrets (gitignored) and a local .env
# that points at them. Safe to re-run: existing secrets are never overwritten,
# because Postgres and MongoDB only read them the first time its volume is created.
#
# Permissions: the secrets/ folder is 0700, so no other account on this machine can
# reach the files inside it. The files themselves are 0644 because Compose (outside
# Swarm) mounts secrets with the host's permissions, and the containers read them as
# their own non-root users (postgres is uid 70, mongodb is uid 999, the API runs as node). With 0600 that
# works on Docker Desktop, which ignores host permissions, but fails on Linux (CI, trellis).
set -eu
cd "$(dirname "$0")/.."
umask 077
mkdir -p secrets
chmod 700 secrets

# Line endings: a secret is one line of hex and nothing else. On Windows, an openssl built
# for Windows ends its output with CRLF, and the readers don't agree on the CR: Node's
# .trim() drops it, while the Postgres roles script and Postgres's own *_FILE handling keep
# it. The database then holds a password the API never sends ("password authentication
# failed for user ff_migrator"). So CR is stripped when a secret is written, and a file
# that already has one (made by an earlier version of this script) is repaired here.
cr=$(printf '\r')
repaired=""
for name in db_superuser_password db_migrator_password db_app_password \
  mongo_root_password mongo_migrator_password mongo_app_password \
  rabbitmq_admin_password rabbitmq_api_password rabbitmq_worker_password \
  valkey_admin_password valkey_app_password grafana_admin_password; do
  if [ ! -s "secrets/$name" ]; then
    # Into a variable first, so a failing openssl stops the script (set -e) instead of
    # leaving an empty file behind a pipe that succeeded.
    value=$(openssl rand -hex 24)
    printf '%s\n' "$value" | tr -d '\r' > "secrets/$name"
    echo "created secrets/$name"
  elif grep -q "$cr" "secrets/$name"; then
    tr -d '\r' < "secrets/$name" > "secrets/$name.tmp"
    mv "secrets/$name.tmp" "secrets/$name"
    repaired="$repaired $name"
    echo "repaired secrets/$name: removed Windows line endings (CR)"
  fi
  # Also fixes files made by earlier versions of this script.
  chmod 644 "secrets/$name"
done

# The broker and cache user files below are hashes of the passwords, so a hash made from a
# password that still had its CR is wrong now: delete those files and they're rebuilt below.
case "$repaired" in *rabbitmq_*) rm -f secrets/rabbitmq_users.json ;; esac
case "$repaired" in *valkey_*) rm -f secrets/valkey_users.acl ;; esac
# Postgres and MongoDB set their passwords only when the volume is first made, and that
# can't be redone from here: the volume has to be made again, which deletes its data.
case "$repaired" in *db_* | *mongo_*)
  echo "A database password was repaired. If its volume was made with the old one, run" >&2
  echo "  docker compose down -v   (deletes the local database data)" >&2
  echo "then start the stack and run pnpm migrate again." >&2
  ;;
esac

# RabbitMQ users (ADR-012). The broker loads users from a definitions file at boot, and that
# file holds password hashes, not passwords: RabbitMQ's salted SHA-256 format, base64 of a
# 4-byte salt followed by sha256(salt + password). Made once; delete it to rebuild it after
# changing one of the three passwords above, then restart rabbitmq.
rabbit_hash() {
  salt=$(mktemp secrets/.salt.XXXXXX)
  openssl rand 4 > "$salt"
  { cat "$salt"; tr -d '\r\n' < "secrets/$1"; } | openssl dgst -sha256 -binary > "$salt.h"
  cat "$salt" "$salt.h" | openssl base64 -A | tr -d '\r\n'
  rm -f "$salt" "$salt.h"
}
# Whether a user's hash in rabbitmq_users.json still matches its password file. The file is
# made once, so a password file replaced later would leave a hash nothing can log in with,
# and the broker only answers "not authorized". Reuses the stored salt to recompute.
rabbit_hash_ok() {
  stored=$(sed -n "s/.*\"name\": \"$1\", \"password_hash\": \"\([^\"]*\)\".*/\1/p" secrets/rabbitmq_users.json)
  [ -n "$stored" ] || return 1
  check=$(mktemp secrets/.check.XXXXXX)
  printf '%s' "$stored" | openssl base64 -d -A > "$check" 2> /dev/null || { rm -f "$check"; return 1; }
  head -c 4 "$check" > "$check.salt"
  { cat "$check.salt"; tr -d '\r\n' < "secrets/$2"; } | openssl dgst -sha256 -binary > "$check.h"
  fresh=$(cat "$check.salt" "$check.h" | openssl base64 -A | tr -d '\r\n')
  rm -f "$check" "$check.salt" "$check.h"
  [ "$fresh" = "$stored" ]
}
if [ -s secrets/rabbitmq_users.json ] && ! { rabbit_hash_ok ff_admin rabbitmq_admin_password &&
  rabbit_hash_ok ff_api rabbitmq_api_password && rabbit_hash_ok ff_worker rabbitmq_worker_password; }; then
  rm -f secrets/rabbitmq_users.json
  echo "secrets/rabbitmq_users.json didn't match the RabbitMQ passwords; rebuilding it."
  echo "Then: docker compose up -d --force-recreate rabbitmq   (restart alone keeps the old file)"
fi
if [ ! -s secrets/rabbitmq_users.json ]; then
  # ff_api may only publish to frost.jobs; ff_worker may only consume frost.checks and send a
  # failed job to frost.retry; neither can log in to the management UI or declare anything.
  # ff_admin is for the management UI and the QA script.
  cat > secrets/rabbitmq_users.json <<JSON
{
  "vhosts": [{ "name": "/" }],
  "users": [
    { "name": "ff_admin", "password_hash": "$(rabbit_hash rabbitmq_admin_password)",
      "hashing_algorithm": "rabbit_password_hashing_sha256", "tags": ["administrator"] },
    { "name": "ff_api", "password_hash": "$(rabbit_hash rabbitmq_api_password)",
      "hashing_algorithm": "rabbit_password_hashing_sha256", "tags": [] },
    { "name": "ff_worker", "password_hash": "$(rabbit_hash rabbitmq_worker_password)",
      "hashing_algorithm": "rabbit_password_hashing_sha256", "tags": [] }
  ],
  "permissions": [
    { "user": "ff_admin", "vhost": "/", "configure": ".*", "write": ".*", "read": ".*" },
    { "user": "ff_api", "vhost": "/", "configure": "^\$", "write": "^frost\\\\.jobs\$", "read": "^\$" },
    { "user": "ff_worker", "vhost": "/", "configure": "^\$", "write": "^frost\\\\.retry\$", "read": "^frost\\\\.checks\$" }
  ]
}
JSON
  echo "created secrets/rabbitmq_users.json"
fi
chmod 644 secrets/rabbitmq_users.json

# Valkey users (ADR-013). Like RabbitMQ, Valkey reads its users from a file at boot, and the
# file holds SHA-256 hashes of the passwords, never the passwords. Made once; delete it to
# rebuild it after changing a password above, then restart valkey.
valkey_hash() { tr -d '\r\n' < "secrets/$1" | openssl dgst -sha256 -r | cut -d' ' -f1; }
# The same check as for RabbitMQ: each user's hash must still match its password file.
if [ -s secrets/valkey_users.acl ] && ! { grep -q "^user ff_app on #$(valkey_hash valkey_app_password) " secrets/valkey_users.acl &&
  grep -q "^user ff_admin on #$(valkey_hash valkey_admin_password) " secrets/valkey_users.acl; }; then
  rm -f secrets/valkey_users.acl
  echo "secrets/valkey_users.acl didn't match the Valkey passwords; rebuilding it."
  echo "Then: docker compose up -d --force-recreate valkey   (restart alone keeps the old file)"
fi
if [ ! -s secrets/valkey_users.acl ]; then
  # default: off, so nothing gets in without a name and a password.
  # ff_app (the API): GET and SET on forecast:* keys, PING for the health check, and naming
  #   its own connection. It can't list keys, flush, read config or run scripts.
  # ff_admin: everything, for valkey-cli, the health check and scripts/cache-qa.sh.
  cat > secrets/valkey_users.acl <<ACL
user default off resetkeys resetchannels -@all
user ff_app on #$(valkey_hash valkey_app_password) resetkeys resetchannels ~forecast:* -@all +get +set +ping +client|setname
user ff_admin on #$(valkey_hash valkey_admin_password) ~* &* +@all
ACL
  echo "created secrets/valkey_users.acl"
fi
chmod 644 secrets/valkey_users.acl

if [ ! -f .env ]; then
  cp .env.example .env
  echo "created .env from .env.example"
fi
