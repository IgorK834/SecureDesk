import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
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

const migratorUrl = process.env.PG_IMPORT_TEST_DATABASE_URL;
const appUrl = process.env.PG_IMPORT_TEST_APP_URL;

it.skipIf(!migratorUrl || !appUrl)(
  'imports every seeded table, preserves audit hashes, rolls back a corrupt source and refuses reuse',
  { timeout: 30_000 },
  async () => {
    for (const url of [migratorUrl!, appUrl!]) {
      expect(new URL(url).pathname).toBe('/securedesk_import_test');
    }
    const directory = mkdtempSync(path.join(tmpdir(), 'securedesk-import-test-'));
    const source = path.join(directory, 'seeded.sqlite');
    const corrupt = path.join(directory, 'corrupt.sqlite');
    const target = new Client({ connectionString: migratorUrl });
    const app = new Client({ connectionString: appUrl });
    const db = drizzle(openLegacySqliteConnection(source));
    const env = {
      ...process.env,
      AUDIT_ANCHOR_PATH: '',
      DATABASE_MIGRATOR_URL: migratorUrl!,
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
        VALUES (?, 'imported', 'imported', 'Imported', 'Fixture', 'EMPLOYEE', 'fixture-hash', 1, 1, 0)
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

      const rejected = spawnSync('npm', ['run', 'db:import:sqlite', '--', corrupt], {
        env,
        encoding: 'utf8',
      });
      expect(rejected.status).toBe(1);
      expect(rejected.stderr).toContain('sequence 1: HASH_MISMATCH');
      await target.connect();
      expect(
        (await target.query('SELECT count(*)::int AS count FROM audit_log')).rows[0]?.count,
      ).toBe(0);
      expect((await target.query('SELECT count(*)::int AS count FROM users')).rows[0]?.count).toBe(
        0,
      );

      expect(
        execFileSync('npm', ['run', 'db:import:sqlite', '--', source], { env, encoding: 'utf8' }),
      ).toContain('INTACT. Row counts matched.');
      const migrated = await target.query(
        'SELECT seq::int, prev_hash, entry_hash FROM audit_log ORDER BY seq',
      );
      expect(migrated.rows.slice(0, sourceAudit.length)).toEqual(sourceAudit);
      expect(migrated.rows).toHaveLength(sourceAudit.length + 1);
      expect(
        (await target.query('SELECT count(*)::int AS count FROM tickets')).rows[0]?.count,
      ).toBe(5);
      const { rows: attempts } = await target.query(
        'SELECT outcome FROM login_attempts ORDER BY sequence',
      );
      expect(attempts.map(({ outcome }) => outcome)).toEqual(kinds);
      await expect(target.query('TRUNCATE audit_log')).rejects.toThrow('audit_log is append-only');

      await app.connect();
      await expect(app.query('DELETE FROM audit_log')).rejects.toMatchObject({ code: '42501' });
      await expect(app.query('CREATE TABLE unexpected (id int)')).rejects.toMatchObject({
        code: '42501',
      });
      const repeated = spawnSync('npm', ['run', 'db:import:sqlite', '--', source], {
        env,
        encoding: 'utf8',
      });
      expect(repeated.status).toBe(1);
      expect(repeated.stderr).toContain('PostgreSQL target is not empty');
    } finally {
      db.$client.close();
      await target.end();
      await app.end();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
