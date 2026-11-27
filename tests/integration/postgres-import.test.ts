import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from 'pg';
import { expect, it } from 'vitest';
import { createDb } from '../../apps/backend/src/server/db/connection';
import { runMigrations } from '../../apps/backend/src/server/db/migrate';
import { seedDatabase } from '../../apps/backend/src/server/db/seeds';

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
    const db = createDb(source);
    const env = {
      ...process.env,
      AUDIT_ANCHOR_PATH: '',
      DATABASE_MIGRATOR_URL: migratorUrl!,
    };
    try {
      runMigrations(db);
      await seedDatabase(db, { demoTickets: true });
      await db.$client.backup(corrupt);
      const sourceAudit = db.$client
        .prepare('SELECT seq, prev_hash, entry_hash FROM audit_log ORDER BY seq')
        .all();
      const bad = createDb(corrupt);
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
