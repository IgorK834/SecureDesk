import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from 'pg';
import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  canonicalize,
  computeEntryHash,
  GENESIS_HASH,
} from '../../apps/backend/src/server/audit/chain';
import {
  openLegacySqliteConnection,
  runMigrations,
} from '../../apps/backend/src/server/db/migrate';

import { verifyAuditChain } from '../../apps/backend/src/server/audit/verify';
import { createDb } from '../../apps/backend/src/server/db/connection';
import { importSqliteDatabase } from '../../apps/backend/scripts/migrate-sqlite-to-pg';
import { createTestDb, databaseUrl } from '../helpers/postgres';

const serviceMigrator = process.env.PG_IMPORT_TEST_DATABASE_URL;
const serviceApp = process.env.PG_IMPORT_TEST_APP_URL;
const useService = Boolean(serviceMigrator && serviceApp);

async function targetUrls() {
  if (useService) {
    for (const url of [serviceMigrator!, serviceApp!]) {
      expect(new URL(url).pathname).toBe('/securedesk_import_test');
    }
    return { migratorUrl: serviceMigrator!, appUrl: serviceApp! };
  }
  const fixture = await createTestDb();
  const url = new URL(fixture.$client.options.connectionString!);
  return {
    migratorUrl: url.href,
    appUrl: databaseUrl('DATABASE_URL', url.pathname.slice(1)),
  };
}

it.skipIf(!useService && !process.env.DATABASE_TEST_ADMIN_URL)(
  'SEC-105 imports the legacy demo fixture, preserves audit hashes, and refuses corrupt or repeated import',
  { timeout: 30_000 },
  async () => {
    const { migratorUrl, appUrl } = await targetUrls();
    const directory = mkdtempSync(path.join(tmpdir(), 'securedesk-import-test-'));
    const source = path.join(directory, 'seeded.sqlite');
    const corrupt = path.join(directory, 'corrupt.sqlite');
    const invalid = path.join(directory, 'invalid.sqlite');
    const target = new Client({ connectionString: migratorUrl });
    const app = createDb(appUrl);
    const db = drizzle(openLegacySqliteConnection(source));
    const env = {
      ...process.env,
      AUDIT_ANCHOR_PATH: '',
      DATABASE_MIGRATOR_URL: migratorUrl,
    };
    try {
      runMigrations(db);
      const user = randomUUID();
      const sqlite = db.$client;
      sqlite.exec(
        "INSERT INTO roles(id,name,description) VALUES ('EMPLOYEE','Employee','Fixture')",
      );
      sqlite
        .prepare(
          `
        INSERT INTO users (id, login, login_normalized, first_name, last_name, role_id,
                           password_hash, created_at, updated_at, must_change_password)
        VALUES (?, 'imported', 'imported', 'Imported', 'Fixture', 'EMPLOYEE', 'fixture-hash', 1, 1, 1)
      `,
        )
        .run(user);
      const ticket = sqlite.prepare(`
        INSERT INTO tickets (id, title, description, created_by_user_id, created_at, updated_at)
        VALUES (?, 'Imported ticket', 'Fixture', ?, 1, 1)
      `);
      for (let i = 0; i < 5; i++) ticket.run(randomUUID(), user);
      const kinds = ['FAILED', 'SUCCESS'];
      const attempt = sqlite.prepare(`
        INSERT INTO login_attempts (id, login_normalized, ip_key, kind, outcome, occurred_at)
        VALUES (?, 'imported', 'fixture', 'CREDENTIAL', ?, 1)
      `);
      for (const outcome of kinds) attempt.run(randomUUID(), outcome);
      const entry = {
        seq: 1,
        id: randomUUID(),
        occurredAt: '2026-11-26T09:00:00.000Z',
        actorType: 'SYSTEM' as const,
        actorUserId: null,
        actorLogin: null,
        subjectLogin: null,
        subjectRef: null,
        ip: null,
        action: 'AUTH_LOGIN_FAILURE',
        outcome: 'FAILURE' as const,
        description: 'Sign-in refused.',
        details: '{"reason":"BAD_CREDENTIALS"}',
        requestId: 'legacy-import-fixture',
      };
      const hash = computeEntryHash(GENESIS_HASH, canonicalize(entry));
      sqlite
        .prepare(
          `
        INSERT INTO audit_log
          (seq,id,occurred_at,actor_type,action,description,outcome,details,request_id,prev_hash,entry_hash)
        VALUES (1,@id,@occurredAt,@actorType,@action,@description,@outcome,@details,@requestId,@genesis,@hash)
      `,
        )
        .run({ ...entry, genesis: GENESIS_HASH, hash });
      await db.$client.backup(corrupt);
      const sourceAudit = db.$client
        .prepare('SELECT seq, prev_hash, entry_hash FROM audit_log ORDER BY seq')
        .all();
      const bad = drizzle(openLegacySqliteConnection(corrupt));
      try {
        bad.$client.exec('DROP TRIGGER audit_log_no_update');
        bad.$client.exec("UPDATE audit_log SET description = 'test fixture changed' WHERE seq = 1");
      } finally {
        bad.$client.close();
      }

      await expect(importSqliteDatabase(corrupt, migratorUrl)).rejects.toThrow(
        'sequence 1: HASH_MISMATCH',
      );
      await sqlite.backup(invalid);
      const invalidSource = openLegacySqliteConnection(invalid);
      try {
        invalidSource
          .prepare(
            "INSERT INTO users (id, login, login_normalized, first_name, last_name, role_id, password_hash, created_at, updated_at, must_change_password) VALUES ('fixture-no-uuid', 'invalid', 'invalid', 'Fixture', 'Invalid', 'EMPLOYEE', 'fixture-hash', 1, 1, 0)",
          )
          .run();
      } finally {
        invalidSource.close();
      }
      await expect(importSqliteDatabase(invalid, migratorUrl)).rejects.toThrow(
        /Could not copy row \d+ of users \(22P02\)/,
      );
      const unknown = openLegacySqliteConnection(invalid);
      try {
        unknown.exec('CREATE TABLE unsupported_fixture (id integer)');
      } finally {
        unknown.close();
      }
      await expect(importSqliteDatabase(invalid, migratorUrl)).rejects.toThrow(
        'unexpected set of tables',
      );

      const anchorDir = path.join(directory, 'audit');
      const anchor = path.join(anchorDir, 'seeded.sqlite.head-anchor.json');
      mkdirSync(anchorDir, { mode: 0o700 });
      const recordedHead = { seq: 1, hash, writtenAt: entry.occurredAt };
      writeFileSync(anchor, JSON.stringify({ ...recordedHead, hash: GENESIS_HASH }), {
        mode: 0o600,
      });
      await expect(importSqliteDatabase(source, migratorUrl)).rejects.toThrow(
        'Source audit head anchor does not match the audit chain',
      );
      writeFileSync(anchor, JSON.stringify(recordedHead));

      await target.connect();
      await target.query('CREATE TABLE unsupported_fixture (id integer)');
      await expect(importSqliteDatabase(source, migratorUrl)).rejects.toThrow(
        'PostgreSQL and SQLite application table names differ',
      );
      await target.query('DROP TABLE unsupported_fixture');
      await target.query('ALTER TABLE users ADD COLUMN unsupported_fixture text');
      await expect(importSqliteDatabase(source, migratorUrl)).rejects.toThrow(
        'SQLite and PostgreSQL column names differ for users',
      );
      await target.query('ALTER TABLE users DROP COLUMN unsupported_fixture');
      const legacyTables = sqlite
        .prepare<[], { name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '__drizzle_migrations' ORDER BY name",
        )
        .all();
      const columns = await target.query<{ table_name: string; column_name: string }>(
        "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name <> 'securedesk_migrations' ORDER BY table_name, column_name",
      );
      expect([...new Set(columns.rows.map(({ table_name }) => table_name))]).toEqual(
        legacyTables.map(({ name }) => name),
      );
      const rowCounts: string[] = [];
      for (const { name } of legacyTables) {
        const source = sqlite
          .prepare<[string], { name: string }>(
            'SELECT name FROM pragma_table_info(?) ORDER BY name',
          )
          .all(name);
        const additions = name === 'login_attempts' ? ['sequence'] : [];
        expect(
          columns.rows
            .filter(({ table_name }) => table_name === name)
            .map(({ column_name }) => column_name),
        ).toEqual([...source.map(({ name }) => name), ...additions].sort());
        const table = '"' + name.replaceAll('"', '""') + '"';
        expect(
          (await target.query(`SELECT count(*)::int AS count FROM ${table}`)).rows[0]?.count,
        ).toBe(0);
        const count = sqlite
          .prepare<[], { count: number }>(`SELECT count(*) AS count FROM ${table}`)
          .get()?.count;
        rowCounts.push(`${name}: ${count}`);
      }

      if (useService) {
        const report = execFileSync('npm', ['run', 'db:import:sqlite', '--', source], {
          env,
          encoding: 'utf8',
        });
        expect(report).toContain('INTACT. Row counts matched.');
        for (const count of rowCounts) expect(report.split('\n')).toContain(count);
      } else {
        const counts = await importSqliteDatabase(source, migratorUrl);
        expect(
          Object.entries(counts)
            .map(([table, count]) => `${table}: ${count}`)
            .sort(),
        ).toEqual(rowCounts.sort());
      }
      expect(
        sqlite.prepare('SELECT seq, prev_hash, entry_hash FROM audit_log ORDER BY seq').all(),
      ).toEqual(sourceAudit);
      const migrated = await target.query(
        'SELECT seq::int, prev_hash, entry_hash FROM audit_log ORDER BY seq',
      );
      expect(
        (
          await target.query(
            "SELECT seq::int, actor_type FROM audit_log WHERE action = 'DATA_IMPORTED'",
          )
        ).rows,
      ).toEqual([{ seq: 2, actor_type: 'SYSTEM' }]);
      expect(
        (
          await target.query(
            "SELECT nextval(pg_get_serial_sequence('audit_log', 'seq'))::int AS seq",
          )
        ).rows,
      ).toEqual([{ seq: 3 }]);
      expect(migrated.rows.slice(0, sourceAudit.length)).toEqual(sourceAudit);
      expect(migrated.rows).toHaveLength(sourceAudit.length + 1);
      expect(await verifyAuditChain(app)).toMatchObject({ status: 'INTACT', checkedEntries: 2 });
      expect(
        (await target.query('SELECT count(*)::int AS count FROM tickets')).rows[0]?.count,
      ).toBe(5);
      const { rows: attempts } = await target.query(
        'SELECT outcome FROM login_attempts ORDER BY sequence',
      );
      expect(attempts.map(({ outcome }) => outcome)).toEqual(kinds);
      await expect(importSqliteDatabase(source, migratorUrl)).rejects.toThrow(
        'PostgreSQL target is not empty',
      );
    } finally {
      db.$client.close();
      await Promise.all([target.end(), app.$client.end()]);
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

it.skipIf(!process.env.DATABASE_TEST_ADMIN_URL)(
  'SEC-97 and SEC-98 prevent audit mutations through PostgreSQL grants and triggers',
  async () => {
    const { migratorUrl, appUrl } = await targetUrls();
    const owner = new Client({ connectionString: migratorUrl });
    const app = new Client({ connectionString: appUrl });
    try {
      await Promise.all([owner.connect(), app.connect()]);
      await owner.query(`INSERT INTO audit_log
      (id, occurred_at, actor_type, action, description, outcome, details, request_id, prev_hash, entry_hash)
      VALUES (gen_random_uuid(), '2026-11-26T09:00:00.000Z', 'SYSTEM', 'DATA_IMPORTED',
        'Fixture', 'SUCCESS', '{}', 'fixture', repeat('0', 64), repeat('1', 64))`);
      for (const statement of [
        "UPDATE audit_log SET description = 'fixture'",
        'DELETE FROM audit_log',
        'TRUNCATE audit_log',
      ]) {
        await expect(app.query(statement)).rejects.toMatchObject({ code: '42501' });
        await expect(owner.query(statement)).rejects.toThrow('audit_log is append-only');
      }
      await expect(app.query('CREATE TABLE unexpected (id int)')).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await Promise.all([owner.end(), app.end()]);
    }
  },
);
