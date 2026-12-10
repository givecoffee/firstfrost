#!/bin/sh
# Creates the database passwords as files in ./secrets (gitignored) and a local .env
# that points at them. Safe to re-run: existing secrets are never overwritten,
# because Postgres only reads them the first time its volume is created.
set -eu
cd "$(dirname "$0")/.."
umask 077
mkdir -p secrets

for name in db_superuser_password db_migrator_password db_app_password; do
  if [ ! -s "secrets/$name" ]; then
    openssl rand -hex 24 > "secrets/$name"
    echo "created secrets/$name"
  fi
done

if [ ! -f .env ]; then
  cp .env.example .env
  echo "created .env from .env.example"
fi
