import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { Pool } from 'pg';
import { type AppDb, createDb } from '../../apps/backend/src/server/db/connection';
import { privateFilePath } from '../../apps/backend/src/server/security/private-file';

let admin: Pool | undefined;
const allocations = new Map<string, Promise<string>>();
const connections = new Set<AppDb>();

function administration(): Pool {
  if (!process.env.DATABASE_TEST_ADMIN_URL || !process.env.DATABASE_TEST_TEMPLATE) {
    throw new Error('Start database tests with the PostgreSQL test runner.');
  }
  admin ??= new Pool({
    connectionString: process.env.DATABASE_TEST_ADMIN_URL,
    max: 2,
    allowExitOnIdle: true,
  });
  return admin;
}

export async function createTestDatabase(): Promise<string> {
  const name = 'securedesk_test_' + randomBytes(8).toString('hex');
  const template = process.env.DATABASE_TEST_TEMPLATE;
  if (template !== 'securedesk_template') throw new Error('Invalid PostgreSQL test template.');
  await administration().query(`CREATE DATABASE ${name} TEMPLATE securedesk_template`);
  return name;
}

export function databaseUrl(variable: 'DATABASE_URL' | 'DATABASE_MIGRATOR_URL', database: string) {
  const url = new URL(process.env[variable] ?? '');
  url.pathname = '/' + database;
  return url.href;
}

export async function createTestDb(
  filename = ':memory:',
  afterAuditCommit?: Parameters<typeof createDb>[1],
): Promise<AppDb> {
  const key = filename === ':memory:' ? randomBytes(8).toString('hex') : filename;
  let allocation = allocations.get(key);
  if (!allocation) {
    allocation = createTestDatabase();
    allocations.set(key, allocation);
  }
  const database = await allocation;
  const anchor =
    process.env.AUDIT_ANCHOR_PATH?.trim() ||
    (filename === ':memory:'
      ? undefined
      : path.join(path.dirname(filename), 'audit', path.basename(filename) + '.head-anchor.json'));
  const db = createDb(
    databaseUrl('DATABASE_MIGRATOR_URL', database),
    afterAuditCommit,
    anchor ? privateFilePath(anchor, 'AUDIT_ANCHOR_PATH') : undefined,
  );
  connections.add(db);
  return db;
}

export async function cleanTestDatabases(): Promise<void> {
  for (const db of connections) {
    if (!db.$client.ending) await db.$client.end();
  }
  connections.clear();
  for (const entry of await Promise.allSettled(allocations.values())) {
    if (entry.status === 'fulfilled') {
      await administration().query(`DROP DATABASE ${entry.value} WITH (FORCE)`);
    }
  }
  allocations.clear();
  if (admin) {
    await admin.end();
    admin = undefined;
  }
}
