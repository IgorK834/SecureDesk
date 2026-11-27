import { Client } from 'pg';
import { migratePostgres } from '../src/server/db/migrate-postgres';
import { postgresUrl } from '../src/server/db/postgres-config';

async function main(): Promise<void> {
  const client = new Client({ connectionString: postgresUrl('DATABASE_MIGRATOR_URL') });
  try {
    await client.connect();
    await migratePostgres(client);
    console.log('PostgreSQL schema is up to date.');
  } finally {
    await client.end();
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'PostgreSQL migration failed.');
  process.exitCode = 1;
});
