import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { advanceAuditAnchor } from '../audit/anchor';
import { logEvent } from '../security/log-event';
import * as schema from './schema';

type AuditHook = (db: AppDb, entries: readonly schema.AuditLogRow[]) => void;

export function createDb(
  connectionString: string,
  afterAuditCommit?: AuditHook,
  anchorFile?: string,
) {
  const pool = new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 15_000,
  });
  pool.on('error', () => logEvent('db.pool.error', 'system'));
  const address = new URL(connectionString);
  const databaseKey = address.host + address.pathname;
  const db = Object.assign(drizzle(pool, { schema }), { anchorFile, databaseKey });
  const transaction = db.transaction.bind(db);
  db.transaction = async (run, options) => {
    for (let attempt = 0; ; attempt++) {
      const entries: schema.AuditLogRow[] = [];
      let result;
      try {
        result = await transaction(async (tx) => {
          // Services previously used BEGIN IMMEDIATE to serialize state transitions. Take
          // the database-wide application lock before reading any state in each transaction.
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('securedesk-writes'))`);
          return trackAuditWrites(tx, entries, anchorFile, run);
        }, options);
      } catch (error) {
        if (attempt === 2 || !retryableTransactionError(error)) throw error;
        continue;
      }
      if (entries.length) {
        await advanceAuditAnchor(db);
        afterAuditCommit?.(db, entries);
      }
      return result;
    }
  };
  return db;
}

export type AppDb = ReturnType<typeof createDb>;
export type AppTransaction = Parameters<Parameters<AppDb['transaction']>[0]>[0];

// Next.js can load the connection and its callers from separate server bundles.
const auditWrites = Symbol.for('securedesk.auditWrites');
type TrackedTransaction = AppTransaction & {
  [auditWrites]?: { entries: schema.AuditLogRow[]; anchorFile: string | undefined };
};

async function trackAuditWrites<T>(
  tx: AppTransaction,
  entries: schema.AuditLogRow[],
  anchorFile: string | undefined,
  run: (tx: AppTransaction) => Promise<T>,
): Promise<T> {
  (tx as TrackedTransaction)[auditWrites] = { entries, anchorFile };
  const savepoint = tx.transaction.bind(tx);
  tx.transaction = async (nested) => {
    const child: schema.AuditLogRow[] = [];
    const result = await savepoint((inner) => trackAuditWrites(inner, child, anchorFile, nested));
    entries.push(...child);
    return result;
  };
  return run(tx);
}

function retryableTransactionError(error: unknown): boolean {
  for (let depth = 0; depth < 5 && error && typeof error === 'object'; depth++) {
    if ('code' in error && (error.code === '40001' || error.code === '40P01')) return true;
    error = 'cause' in error ? error.cause : undefined;
  }
  return false;
}

export function markAuditAppended(tx: AppTransaction, row: schema.AuditLogRow): void {
  (tx as TrackedTransaction)[auditWrites]?.entries.push(row);
}

export function transactionAnchorFile(tx: AppTransaction): string | undefined {
  return (tx as TrackedTransaction)[auditWrites]?.anchorFile;
}
