// CLI wrapper for `npm run db:seed` / `db:seed:test`. Modules are imported lazily so that a bad
// database configuration is reported as a readable message instead of an import-time stack trace.
import path from 'node:path';
import { DrizzleQueryError } from 'drizzle-orm';

async function main(): Promise<void> {
  try {
    const { createDb } = await import('../src/server/db/connection');
    const { postgresUrl, assertPostgresRole } = await import('../src/server/db/postgres-config');
    const { seedDatabase } = await import('../src/server/db/seeds');
    const { INITIAL_CREDENTIALS_FILE, appendInitialCredentials, prepareCredentialsFile } =
      await import('../src/server/db/seeds/credentials-file');
    const { clock } = await import('../src/server/time/clock');

    const url = postgresUrl('DATABASE_MIGRATOR_URL');

    // Test runs read the passwords from seedDatabase()'s return value; nothing is written to disk.
    const persist = process.env.NODE_ENV !== 'test';
    const file = path.resolve(INITIAL_CREDENTIALS_FILE);
    if (persist) prepareCredentialsFile(file);

    // Demo tickets are for development and test databases only.
    const demoTickets = process.env.NODE_ENV !== 'production';
    const { privateFilePath } = await import('../src/server/security/private-file');
    const anchor = process.env.AUDIT_ANCHOR_PATH?.trim();
    const db = createDb(
      url,
      undefined,
      anchor ? privateFilePath(anchor, 'AUDIT_ANCHOR_PATH') : undefined,
    );
    const { created, skipped, ticketsCreated } = await (async () => {
      try {
        const client = await db.$client.connect();
        try {
          await assertPostgresRole(client, 'DATABASE_MIGRATOR_URL');
        } finally {
          client.release();
        }
        return await seedDatabase(db, { demoTickets });
      } finally {
        await db.$client.end();
      }
    })();

    if (created.length === 0) {
      console.log(`db:seed OK - nothing to create, all ${skipped.length} seed accounts exist.`);
    } else if (persist) {
      appendInitialCredentials(file, created, clock.now());
      console.log(
        `db:seed OK - created ${created.length} account(s), ${skipped.length} already existed`,
      );
      console.log(`Initial credentials (owner-only, not shown here): ${file}`);
    } else {
      console.log(
        `db:seed OK (NODE_ENV=test) - created ${created.length} account(s), ${skipped.length} already existed`,
      );
      console.log('Passwords are not persisted in test mode; seedDatabase() returns them.');
    }
    if (ticketsCreated > 0) console.log(`db:seed OK - created ${ticketsCreated} demo ticket(s).`);
  } catch (error) {
    const message =
      error instanceof DrizzleQueryError
        ? 'PostgreSQL rejected the seed operation.'
        : error instanceof Error
          ? error.message
          : 'Unknown seed error.';
    console.error(`db:seed failed: ${message}`);
    process.exitCode = 1;
  }
}

void main();
