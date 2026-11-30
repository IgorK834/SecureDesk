import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { db, closeDatabase } from '../../apps/backend/src/server/db/client';
import type { AppDb } from '../../apps/backend/src/server/db/connection';
import { createApiClient } from './api-client';
import { createTestDb } from './postgres';

const globalForDb = globalThis as typeof globalThis & { __securedeskDb?: AppDb };

/** Each test application uses its own migrated PostgreSQL database. */
export async function createTestApp() {
  const directory = mkdtempSync(join(tmpdir(), 'securedesk-integration-'));
  const fixture = join(directory, 'database');
  globalForDb.__securedeskDb = await createTestDb(fixture);

  return {
    client: createApiClient(),
    db,
    async restart() {
      await closeDatabase();
      globalForDb.__securedeskDb = await createTestDb(fixture);
    },
    async cleanup() {
      await closeDatabase();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
