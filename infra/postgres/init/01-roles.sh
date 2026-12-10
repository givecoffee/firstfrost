#!/bin/sh
# Runs once, as the postgres superuser, the first time the data volume is created.
# Sets up least-privilege roles:
#   ff_migrator  owns the schema and runs migrations (DDL)
#   ff_app       what the API logs in as: read/write rows only, no DDL, no ops schema
# Passwords come from Docker secrets (files), never from environment variables.
# FF_CREATE_TEST_DB=true (compose.dev.yaml only) adds firstfrost_test with the same setup.
set -eu

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v migrator_pw="$(cat /run/secrets/db_migrator_password)" \
  -v app_pw="$(cat /run/secrets/db_app_password)" <<'SQL'
CREATE ROLE ff_migrator LOGIN PASSWORD :'migrator_pw';
CREATE ROLE ff_app      LOGIN PASSWORD :'app_pw' CONNECTION LIMIT 20;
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
