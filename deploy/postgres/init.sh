#!/bin/sh
set -eu

: "${SECUREDESK_MIGRATOR_PASSWORD:?Set SECUREDESK_MIGRATOR_PASSWORD}"
: "${SECUREDESK_APP_PASSWORD:?Set SECUREDESK_APP_PASSWORD}"
if [ "$SECUREDESK_MIGRATOR_PASSWORD" = "$SECUREDESK_APP_PASSWORD" ] ||
  [ "$SECUREDESK_MIGRATOR_PASSWORD" = "$POSTGRES_PASSWORD" ] ||
  [ "$SECUREDESK_APP_PASSWORD" = "$POSTGRES_PASSWORD" ]; then
  echo 'PostgreSQL roles require separate passwords.' >&2
  exit 1
fi

psql --no-psqlrc --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set ON_ERROR_STOP=1 <<'SQL'
\getenv migrator_password SECUREDESK_MIGRATOR_PASSWORD
\getenv app_password SECUREDESK_APP_PASSWORD
\getenv database_name POSTGRES_DB
BEGIN;
CREATE ROLE securedesk_migrator LOGIN PASSWORD :'migrator_password';
CREATE ROLE securedesk_app LOGIN PASSWORD :'app_password';
REVOKE ALL ON DATABASE :"database_name" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"database_name" TO securedesk_migrator, securedesk_app;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO securedesk_migrator;
GRANT USAGE ON SCHEMA public TO securedesk_app;
COMMIT;
SQL
