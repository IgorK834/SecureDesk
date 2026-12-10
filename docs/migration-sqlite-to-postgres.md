# Import a SecureDesk SQLite database into PostgreSQL

The local PostgreSQL instance has separate bootstrap, schema migration and application roles. The
importer creates the PostgreSQL schema, copies development or demo rows and verifies the audit chain.
The API uses PostgreSQL through the application role. SQLite remains supported as an import source.

## Prepare the target

Create `.env.postgres` once at the repository root. The file is ignored by Git. The example uses
three independently generated passwords and the Compose port `55432` on loopback.

```bash
(
  umask 077
  set -C
  bootstrap_password=$(openssl rand -hex 32)
  migrator_password=$(openssl rand -hex 32)
  app_password=$(openssl rand -hex 32)
  cat > .env.postgres <<EOF
POSTGRES_PASSWORD=$bootstrap_password
SECUREDESK_MIGRATOR_PASSWORD=$migrator_password
SECUREDESK_APP_PASSWORD=$app_password
DATABASE_MIGRATOR_URL=postgresql://securedesk_migrator:$migrator_password@127.0.0.1:55432/securedesk
DATABASE_URL=postgresql://securedesk_app:$app_password@127.0.0.1:55432/securedesk
EOF
)
npm run db:up
npm run db:migrate:postgres
```

Compose creates the roles on first initialization. Keep the credentials with the volume. The
migrator owns the schema, and the application role can operate on app data without schema creation
rights. It can only insert and select on `audit_log`. PostgreSQL triggers protect the audit chain
from mutation and preserve the built-in `ADMIN` account.

## Copy and verify

1. Stop local writers. Keep an owner-readable backup made with SQLite's backup API or `.backup`
   command, along with the audit head anchor if one exists. A plain copy of a live WAL-mode
   database file can miss recent commits.
2. Run `npm run db:import:sqlite -- /absolute/path/to/database.sqlite`. The configured
   `AUDIT_ANCHOR_PATH` applies to the selected source when set.
3. Confirm `INTACT` and review the reported table counts. The import uses a private SQLite
   snapshot, applies pending legacy migrations to that snapshot and checks every table for column
   parity. It preserves legacy audit sequence numbers and hashes, verifies the chain on both sides,
   then adds one `DATA_IMPORTED` entry. A validation error rolls back the data transaction.
4. Set `DATABASE_URL` in the application's environment to the application role on the imported
   database. Verify `/api/health` and the audit chain before directing traffic to the new deployment.
   Keep the original SQLite database and anchor. `npm run db:down` stops the local PostgreSQL
   service and retains its volume.

The importer refuses a target with application rows. For a trial import, use a fresh PostgreSQL
database.

## Roll back

1. Stop writes to PostgreSQL and retain its volume or take a backup. Any writes made after
   cutover need separate reconciliation before serving requests from the SQLite backup.
2. Restore the SQLite backup and its matching audit anchor to owner-only paths. Start the prior
   SQLite-capable release configured with those restored paths.
3. Check health and verify the restored audit chain before routing traffic back to that release.
