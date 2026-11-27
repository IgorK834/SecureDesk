import { readFileSync } from 'node:fs';
import type { Client } from 'pg';
import { assertPostgresRole } from './postgres-config';

const baseline = new URL('./migrations-postgres/0000_baseline.sql', import.meta.url);

export async function inMigrationTransaction<T>(client: Client, run: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('securedesk-migration'))");
    const result = await run();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

export async function migratePostgres(client: Client): Promise<void> {
  await assertPostgresRole(client, 'DATABASE_MIGRATOR_URL');
  await inMigrationTransaction(client, async () => {
    await client.query('SET LOCAL search_path = public, pg_catalog');
    await client.query(`
      CREATE TABLE IF NOT EXISTS securedesk_migrations (
        version integer PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const applied = await client.query('SELECT 1 FROM securedesk_migrations WHERE version = 0');
    if (applied.rowCount) return;
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Path is a checked-in SQL file relative to this module.
    await client.query(readFileSync(baseline, 'utf8'));
    await client.query('INSERT INTO securedesk_migrations (version) VALUES (0)');
  });
}
