import { assertAuditAnchorConfig } from '../audit/anchor';
import { verifyIfDue } from '../audit/scheduled-verification';
import { queueLokiShipping } from '../audit/ship-loki';
import { detectAfterAuditCommit } from '../detection/engine';
import { privateFilePath } from '../security/private-file';
import { type AppDb, createDb } from './connection';
import { assertPostgresRole, postgresUrl } from './postgres-config';

const globalForDb = globalThis as typeof globalThis & { __securedeskDb?: AppDb };

function getDb(): AppDb {
  if (!globalForDb.__securedeskDb) {
    const configured = process.env.AUDIT_ANCHOR_PATH?.trim();
    const anchor = configured && privateFilePath(configured, 'AUDIT_ANCHOR_PATH');
    globalForDb.__securedeskDb = createDb(
      postgresUrl('DATABASE_URL'),
      (database, entries) => {
        void detectAfterAuditCommit(database, entries);
        void verifyIfDue(database);
        queueLokiShipping(database);
      },
      anchor || undefined,
    );
  }
  return globalForDb.__securedeskDb;
}

export const db: AppDb = new Proxy({} as AppDb, {
  get(_target, property) {
    const database = getDb();
    const value = Reflect.get(database, property);
    return typeof value === 'function' ? value.bind(database) : value;
  },
});

export async function verifyDatabaseConnection(database: AppDb = getDb()): Promise<void> {
  assertAuditAnchorConfig();
  const connection = await database.$client.connect();
  try {
    await assertPostgresRole(connection, 'DATABASE_URL');
    await connection.query('SELECT 1 FROM audit_log LIMIT 1');
  } finally {
    connection.release();
  }
}

export async function closeDatabase(): Promise<void> {
  const active = globalForDb.__securedeskDb;
  delete globalForDb.__securedeskDb;
  if (active) await active.$client.end();
}

export function registerDatabaseShutdown(): void {
  const shutdown = () => void closeDatabase();
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
