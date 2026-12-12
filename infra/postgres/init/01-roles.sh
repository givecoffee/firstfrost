#!/bin/sh
# Runs once, as the postgres superuser, the first time the data volume is created.
# Sets up least-privilege roles:
#   ff_migrator  owns the schema and runs migrations (DDL)
#   ff_app       what the API logs in as: read/write rows only, no DDL, no ops schema
# Passwords come from Docker secrets (files), never from environment variables.
# FF_CREATE_TEST_DB=true (compose.dev.yaml only) adds firstfrost_test with the same setup.
set -eu

# Read the passwords into variables first: a failed $(cat) inside a command's
# arguments doesn't trip set -e, and the roles would be created with empty passwords.
read_secret() {
  # tr drops a CR as well as the newline, so the password set here is the one the API and
  # the migrator send: they read the same file and trim it (see scripts/init-secrets.sh).
  value=$(tr -d '\r\n' < "/run/secrets/$1") || {
    echo "01-roles.sh: can't read /run/secrets/$1 (see scripts/init-secrets.sh)" >&2
    exit 1
  }
  [ -n "$value" ] || { echo "01-roles.sh: /run/secrets/$1 is empty" >&2; exit 1; }
  printf '%s' "$value"
}
migrator_pw=$(read_secret db_migrator_password)
app_pw=$(read_secret db_app_password)

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v migrator_pw="$migrator_pw" \
  -v app_pw="$app_pw" <<'SQL'
CREATE ROLE ff_migrator LOGIN PASSWORD :'migrator_pw';
-- The API and the worker share ff_app. Budget: up to 6 API replicas (the autoscaler's
-- maximum), doubled for a moment during a rolling update, at DB_POOL_MAX=4 each, plus the
-- worker's 3: 12 x 4 + 3 = 51. Postgres allows 100 in all, so 60 leaves room for the
-- migrator and an admin session. Raise the two together (ADR-013).
CREATE ROLE ff_app      LOGIN PASSWORD :'app_pw' CONNECTION LIMIT 60;
SQL

databases="firstfrost"
if [ "${FF_CREATE_TEST_DB:-false}" = "true" ]; then
  databases="$databases firstfrost_test"
fi

for db in $databases; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres -v db="$db" <<'SQL'
CREATE DATABASE :"db" OWNER ff_migrator;
REVOKE ALL ON DATABASE :"db" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"db" TO ff_app;
SQL

  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$db" <<'SQL'
-- Only the migrator may create objects in public.
ALTER SCHEMA public OWNER TO ff_migrator;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO ff_app;
-- Every table ff_migrator creates in public is automatically usable (rows only) by ff_app.
-- Tables in other schemas, like ops.schema_migrations, get nothing.
ALTER DEFAULT PRIVILEGES FOR ROLE ff_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ff_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ff_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO ff_app;
SQL
done
