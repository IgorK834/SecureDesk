import { performance } from 'node:perf_hooks';
import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { expect, it } from 'vitest';
import { createTestDb, databaseUrl } from '../../../../../tests/helpers/postgres';
import { assertPostgresRole } from './postgres-config';
import { roles } from './schema';

it('clones a migrated and isolated database in under two seconds', async () => {
  const started = performance.now();
  const first = await createTestDb();
  expect(await first.select().from(roles)).toEqual([]);
  expect(performance.now() - started).toBeLessThan(2_000);

  await first.insert(roles).values({ id: 'TEST', name: 'Test', description: 'Fixture' });
  const second = await createTestDb();
  expect(await second.select().from(roles)).toEqual([]);
});

it('checks effective application privileges even when the connection has the correct role name', async () => {
  const db = await createTestDb();
  const name = new URL(db.$client.options.connectionString!).pathname.slice(1);
  const app = new Client({ connectionString: databaseUrl('DATABASE_URL', name) });
  const owner = new Client({ connectionString: databaseUrl('DATABASE_MIGRATOR_URL', name) });
  try {
    await Promise.all([app.connect(), owner.connect()]);
    await expect(assertPostgresRole(app, 'DATABASE_URL')).resolves.toBeUndefined();
    await expect(assertPostgresRole(owner, 'DATABASE_MIGRATOR_URL')).resolves.toBeUndefined();
    await expect(assertPostgresRole(owner, 'DATABASE_URL')).rejects.toThrow(
      'Unexpected PostgreSQL privileges',
    );
    await owner.query('GRANT CREATE ON SCHEMA public TO securedesk_app');
    await expect(assertPostgresRole(app, 'DATABASE_URL')).rejects.toThrow(
      'Unexpected PostgreSQL privileges',
    );
  } finally {
    await Promise.all([app.end(), owner.end()]);
  }
});

it.each([
  ['40001', sql`DO $$ BEGIN RAISE EXCEPTION 'fixture' USING ERRCODE = '40001'; END; $$`],
  ['40P01', sql`DO $$ BEGIN RAISE EXCEPTION 'fixture' USING ERRCODE = '40P01'; END; $$`],
])(
  'retries PostgreSQL SQLSTATE %s with a fresh transaction, at most three times',
  async (code, failure) => {
    const db = await createTestDb();
    let attempts = 0;
    await db.transaction(async (tx) => {
      await tx.insert(roles).values({ id: 'TEST', name: 'Test', description: 'Fixture' });
      if (++attempts < 3) await tx.execute(failure);
    });
    expect(attempts).toBe(3);
    expect(await db.select().from(roles)).toHaveLength(1);

    attempts = 0;
    await expect(
      db.transaction(async (tx) => {
        attempts++;
        await tx.execute(failure);
      }),
    ).rejects.toMatchObject({ cause: { code } });
    expect(attempts).toBe(3);
  },
);

it('rolls back a PostgreSQL constraint violation without retrying', async () => {
  const db = await createTestDb();
  let attempts = 0;
  await expect(
    db.transaction(async (tx) => {
      attempts++;
      await tx.insert(roles).values([
        { id: 'TEST', name: 'First', description: 'Fixture' },
        { id: 'TEST', name: 'Duplicate', description: 'Fixture' },
      ]);
    }),
  ).rejects.toMatchObject({ cause: { code: '23505' } });
  expect(attempts).toBe(1);
  expect(await db.select().from(roles)).toEqual([]);
});
