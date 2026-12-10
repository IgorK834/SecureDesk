import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { Client } from 'pg';
import { readAuditAnchor } from '../src/server/audit/anchor';
import {
  type AuditEntryContent,
  canonicalDetails,
  canonicalize,
  computeEntryHash,
  GENESIS_HASH,
} from '../src/server/audit/chain';
import { validateAuditEvent } from '../src/server/audit/events';
import { inspectAuditRow } from '../src/server/audit/verify';
import { resolveDbPath } from '../src/server/db/config';
import { inMigrationTransaction, migratePostgres } from '../src/server/db/migrate-postgres';
import { runMigrations } from '../src/server/db/migrate';
import { postgresUrl } from '../src/server/db/postgres-config';
import type { AuditLogRow } from '../src/server/db/schema';

const tables = [
  'roles',
  'permissions',
  'role_permissions',
  'users',
  'password_history',
  'sessions',
  'tickets',
  'security_settings',
  'login_attempts',
  'honeytokens',
  'security_events',
  'captcha_challenges',
  'audit_log',
  'canary_webhook_receipts',
  'loki_ship_cursor',
] as const;

const auditColumns = `
  seq, id, occurred_at AS "occurredAt", actor_type AS "actorType", actor_user_id AS "actorUserId",
  actor_login AS "actorLogin", subject_login AS "subjectLogin", subject_ref AS "subjectRef", ip,
  action, description, outcome, details, request_id AS "requestId", prev_hash AS "prevHash",
  entry_hash AS "entryHash"
`;
const auditSelect = `SELECT ${auditColumns} FROM audit_log ORDER BY seq`;

type Value = null | number | string;
type Column = { name: string; type: string };

function identifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function convert(value: Value, { name, type }: Column): Value | Date {
  if (value === null) return null;
  if (type === 'boolean') {
    if (value === 0 || value === 1) return value === 1 ? 'true' : 'false';
    throw new Error(`Expected a Boolean value in ${name}.`);
  }
  if (type === 'timestamp with time zone') {
    if (typeof value === 'number' && Number.isSafeInteger(value) && Math.abs(value) <= 8.64e15) {
      return new Date(value);
    }
    throw new Error(`Expected an epoch-millisecond timestamp in ${name}.`);
  }
  return value;
}

function verifyRows(rows: Iterable<AuditLogRow>, anchor?: ReturnType<typeof readAuditAnchor>) {
  let seq = 0;
  let hash = GENESIS_HASH;
  let anchorMatches = anchor?.status !== 'PRESENT';
  for (const row of rows) {
    const problem = inspectAuditRow(row, seq, hash);
    if (problem) throw new Error(`Audit verification failed at sequence ${seq + 1}: ${problem}.`);
    seq = row.seq;
    hash = row.entryHash;
    if (anchor?.status === 'PRESENT' && seq === anchor.anchor.seq) {
      anchorMatches = hash === anchor.anchor.hash;
    }
  }
  if (anchor?.status === 'INVALID' || !anchorMatches) {
    throw new Error('Source audit head anchor does not match the audit chain.');
  }
  return { seq, hash };
}

async function copyTable(
  source: Database.Database,
  target: Client,
  table: (typeof tables)[number],
) {
  const tableName = identifier(table);
  const sourceColumns = source
    .prepare<[string], { name: string }>('SELECT name FROM pragma_table_info(?)')
    .all(table);
  const { rows: columns } = await target.query<Column>(
    `SELECT column_name AS name, data_type AS type FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1
       AND (table_name, column_name) <> ('login_attempts', 'sequence') ORDER BY ordinal_position`,
    [table],
  );
  const expected = new Set(sourceColumns.map(({ name }) => name));
  if (
    !expected.size ||
    columns.length !== expected.size ||
    columns.some(({ name }) => !expected.has(name))
  ) {
    throw new Error(`SQLite and PostgreSQL column names differ for ${table}.`);
  }

  const fields = columns.map(({ name }) => identifier(name)).join(', ');
  const placeholders = columns.map((_, index) => `$${index + 1}`).join(', ');
  const values = table === 'audit_log' ? 'OVERRIDING SYSTEM VALUE VALUES' : 'VALUES';
  const insert = `INSERT INTO ${tableName} (${fields}) ${values} (${placeholders})`;
  const order =
    table === 'audit_log' ? ' ORDER BY seq' : table === 'login_attempts' ? ' ORDER BY rowid' : '';
  const select = `SELECT ${fields} FROM ${tableName}${order}`;
  let copied = 0;
  for (const row of source.prepare<[], Record<string, Value>>(select).iterate()) {
    try {
      await target.query(
        insert,
        columns.map((column) => convert(row[column.name] ?? null, column)),
      );
    } catch (error) {
      const code = typeof error === 'object' && error && 'code' in error ? ` (${error.code})` : '';
      throw new Error(`Could not copy row ${copied + 1} of ${table}${code}.`);
    }
    copied++;
  }
  // eslint-disable-next-line no-restricted-syntax -- The table name comes from the fixed import list and is quoted.
  const count = await target.query<{ count: string }>(`SELECT count(*) FROM ${tableName}`);
  if (count.rows[0]?.count !== String(copied)) throw new Error(`Row count mismatch for ${table}.`);
  return copied;
}

async function importSnapshot(source: Database.Database, target: Client, filename: string) {
  const sourceTables = source
    .prepare<[], { name: string }>(
      `
    SELECT name FROM sqlite_master WHERE type = 'table'
      AND name NOT LIKE 'sqlite_%' AND name <> '__drizzle_migrations'
  `,
    )
    .all();
  if (
    sourceTables.length !== tables.length ||
    tables.some((table) => !sourceTables.some(({ name }) => name === table))
  ) {
    throw new Error(
      'The source contains an unexpected set of tables. Use a supported SecureDesk database.',
    );
  }
  const sourceAudit = source.prepare<[], AuditLogRow>(auditSelect);
  const original = verifyRows(sourceAudit.iterate(), readAuditAnchor(filename));
  return inMigrationTransaction(target, async () => {
    await target.query('SET LOCAL search_path = public, pg_catalog');
    const { rows: targetTables } = await target.query<{ name: string }>(
      `SELECT table_name AS name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
         AND table_name <> 'securedesk_migrations'`,
    );
    if (
      targetTables.length !== tables.length ||
      tables.some((table) => !targetTables.some(({ name }) => name === table))
    ) {
      throw new Error('PostgreSQL and SQLite application table names differ.');
    }
    const tableNames = tables.map(identifier).join(', ');
    // eslint-disable-next-line no-restricted-syntax -- Every name comes from the fixed import list and is quoted.
    await target.query(`LOCK TABLE ${tableNames} IN ACCESS EXCLUSIVE MODE`);
    for (const table of tables) {
      // eslint-disable-next-line no-restricted-syntax -- The table name comes from the fixed import list and is quoted.
      const found = await target.query(`SELECT 1 FROM ${identifier(table)} LIMIT 1`);
      if (found.rowCount) throw new Error(`PostgreSQL target is not empty (${table}).`);
    }
    const counts: Record<string, number> = {};
    for (const table of tables) counts[table] = await copyTable(source, target, table);
    const imported = await target.query<Omit<AuditLogRow, 'seq'> & { seq: string }>(auditSelect);
    const verified = verifyRows(imported.rows.map((row) => ({ ...row, seq: Number(row.seq) })));
    if (verified.seq !== original.seq || verified.hash !== original.hash) {
      throw new Error('PostgreSQL audit head differs from the verified SQLite head.');
    }

    const action = 'DATA_IMPORTED';
    const outcome = 'SUCCESS';
    const { description, details } = validateAuditEvent(action, outcome, {
      auditEntries: verified.seq,
    });
    const entry: AuditEntryContent = {
      seq: verified.seq + 1,
      id: randomUUID(),
      occurredAt: new Date().toISOString(),
      actorType: 'SYSTEM' as const,
      actorUserId: null,
      actorLogin: null,
      subjectLogin: null,
      subjectRef: null,
      ip: null,
      action,
      description,
      outcome,
      details: canonicalDetails(details),
      requestId: randomUUID(),
    };
    const hash = computeEntryHash(verified.hash, canonicalize(entry));
    const nextSequence = entry.seq + 1;
    if (!Number.isSafeInteger(nextSequence)) throw new Error('Audit sequence is out of range.');
    await target.query(
      `INSERT INTO audit_log (seq, id, occurred_at, actor_type, action, description, outcome, details,
        request_id, prev_hash, entry_hash) OVERRIDING SYSTEM VALUE
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        entry.seq,
        entry.id,
        entry.occurredAt,
        entry.actorType,
        entry.action,
        entry.description,
        entry.outcome,
        entry.details,
        entry.requestId,
        verified.hash,
        hash,
      ],
    );
    // eslint-disable-next-line no-restricted-syntax -- PostgreSQL requires a literal here, and nextSequence is a checked integer.
    await target.query(`ALTER TABLE audit_log ALTER COLUMN seq RESTART WITH ${nextSequence}`);
    return counts;
  });
}

export async function importSqliteDatabase(filename: string, connectionString: string) {
  const target = new Client({ connectionString });
  const directory = mkdtempSync(path.join(tmpdir(), 'securedesk-sqlite-import-'));
  try {
    const snapshot = path.join(directory, 'snapshot.sqlite');
    const source = new Database(filename, { readonly: true, fileMustExist: true });
    try {
      await source.backup(snapshot);
    } finally {
      source.close();
    }
    const db = drizzle(new Database(snapshot));
    try {
      runMigrations(db);
      await target.connect();
      await migratePostgres(target);
      return await importSnapshot(db.$client, target, filename);
    } finally {
      db.$client.close();
    }
  } finally {
    await target.end();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const [input, ...extra] = process.argv.slice(2);
  if (extra.length) throw new Error('Usage: npm run db:import:sqlite -- [path-to-sqlite-file]');
  const filename = input
    ? path.resolve(process.env.INIT_CWD ?? '.', input)
    : resolveDbPath(process.env, 'DATABASE_PATH');
  const counts = await importSqliteDatabase(filename, postgresUrl('DATABASE_MIGRATOR_URL'));
  for (const [table, count] of Object.entries(counts)) console.log(`${table}: ${count}`);
  console.log('INTACT. Row counts matched. Appended one DATA_IMPORTED audit entry.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'PostgreSQL import failed.');
    process.exitCode = 1;
  });
}
