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

for name in db_superuser_password db_migrator_password db_app_password \
  mongo_root_password mongo_migrator_password mongo_app_password; do
  if [ ! -s "secrets/$name" ]; then
    openssl rand -hex 24 > "secrets/$name"
    echo "created secrets/$name"
  fi
  # Also fixes files made by earlier versions of this script.
  chmod 644 "secrets/$name"
done

if [ ! -f .env ]; then
  cp .env.example .env
  echo "created .env from .env.example"
fi
