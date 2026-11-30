import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicalize, computeEntryHash, GENESIS_HASH } from '../../audit/chain';
import { createMigratedDb } from '../__fixtures__/test-db';
import { type AppDb } from '../connection';
import { MIGRATIONS_FOLDER, openLegacySqliteConnection, runMigrations } from '../migrate';
import { auditLog } from './index';

const values = {
  id: randomUUID(),
  occurredAt: '2026-11-26T09:15:03.123Z',
  actorType: 'ANONYMOUS' as const,
  action: 'AUTH_LOGIN_FAILURE',
  description: 'Sign-in refused.',
  outcome: 'FAILURE' as const,
  details: '{"reason":"BAD_CREDENTIALS"}',
  requestId: 'test-request',
  prevHash: '0'.repeat(64),
  entryHash: 'a'.repeat(64),
};

describe('audit_log constraints on a fresh database', () => {
  let db: AppDb;

  beforeEach(async () => {
    db = await createMigratedDb();
  });
  afterEach(async () => await db.$client.end());

  it('SEC-76 aborts UPDATE, DELETE, TRUNCATE and conflicting updates', async () => {
    await db.insert(auditLog).values(values);
    for (const sql of [
      'UPDATE audit_log SET description = description',
      'DELETE FROM audit_log',
      'TRUNCATE audit_log',
    ]) {
      await expect(db.$client.query(sql)).rejects.toThrow('audit_log is append-only');
    }
    await expect(
      db
        .insert(auditLog)
        .values(values)
        .onConflictDoUpdate({
          target: auditLog.id,
          set: { description: values.description },
        }),
    ).rejects.toMatchObject({ cause: { code: '23514', message: 'audit_log is append-only' } });
    expect((await db.$client.query('SELECT id FROM audit_log')).rows).toEqual([{ id: values.id }]);
  });

  it.each([
    ['actorType', 'ROBOT'],
    ['outcome', 'UNKNOWN'],
    ['prevHash', 'a'.repeat(63)],
    ['entryHash', 'a'.repeat(65)],
  ])('refuses invalid %s at the database boundary', async (field, value) => {
    await expect(db.insert(auditLog).values({ ...values, [field]: value })).rejects.toMatchObject({
      cause: { code: '23514' },
    });
  });

  it('has the expected time and lookup indexes', async () => {
    const indexes = (
      await db.$client.query<{ definition: string }>(
        "SELECT indexdef AS definition FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'audit_log'",
      )
    ).rows.map(({ definition }) => definition.match(/\(([^)]+)\)$/)?.[1]?.split(', '));
    expect(indexes).toEqual(
      expect.arrayContaining([
        ['occurred_at'],
        ['action', 'occurred_at'],
        ['actor_user_id', 'occurred_at'],
        ['subject_login', 'occurred_at'],
        ['subject_login', 'action', 'seq'],
        ['subject_ref', 'occurred_at'],
      ]),
    );
  });
});

function copyMigrationsBefore(target: string, idx: number): void {
  mkdirSync(join(target, 'meta'), { recursive: true });
  const journal = JSON.parse(
    readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'),
  ) as {
    entries: { idx: number; tag: string }[];
  };
  journal.entries = journal.entries.filter((entry) => entry.idx < idx);
  for (const { tag } of journal.entries) {
    copyFileSync(join(MIGRATIONS_FOLDER, tag + '.sql'), join(target, tag + '.sql'));
  }
  writeFileSync(join(target, 'meta/_journal.json'), JSON.stringify(journal));
}

it('upgrades a Module 2 database without changing users, security events or foreign keys', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'securedesk-audit-upgrade-'));
  const path = join(folder, 'upgrade.sqlite');
  const module2 = join(folder, 'module2');
  try {
    copyMigrationsBefore(module2, 6);

    const legacy = drizzle(openLegacySqliteConnection(path));
    const sqlite = legacy.$client;
    try {
      runMigrations(legacy, module2);
      sqlite.exec(`
        INSERT INTO roles (id,name,description) VALUES ('EMPLOYEE','Employee','Employee');
        INSERT INTO users
          (id,login,login_normalized,first_name,last_name,role_id,password_hash,created_at,updated_at,must_change_password)
        VALUES ('fixture-user','employee1','employee1','Test','User','EMPLOYEE','fixture-hash',1,1,0);
        INSERT INTO security_events (id,type,severity,user_id,details,request_id,occurred_at)
        VALUES ('fixture-event','ACCOUNT_LOCKED','WARNING','fixture-user','{}','pre-upgrade-request',1);
      `);
      const users = sqlite.prepare('SELECT * FROM users').all();
      const events = sqlite.prepare('SELECT * FROM security_events').all();
      runMigrations(legacy);
      runMigrations(legacy);
      expect(sqlite.prepare('SELECT * FROM users').all()).toEqual(users);
      expect(sqlite.prepare('SELECT * FROM security_events').all()).toEqual(events);
      expect(sqlite.pragma('foreign_key_check')).toEqual([]);
      expect(sqlite.prepare('SELECT * FROM audit_log').all()).toEqual([]);
    } finally {
      sqlite.close();
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

it('adds the detection index to an existing audit database without changing its chain', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'securedesk-detection-upgrade-'));
  const legacy = drizzle(openLegacySqliteConnection(join(folder, 'upgrade.sqlite')));
  const sqlite = legacy.$client;
  try {
    const prior = join(folder, 'prior');
    copyMigrationsBefore(prior, 8);
    runMigrations(legacy, prior);
    const entry = {
      ...values,
      seq: 1,
      actorUserId: null,
      actorLogin: null,
      subjectLogin: null,
      subjectRef: null,
      ip: null,
      prevHash: GENESIS_HASH,
    };
    const hash = computeEntryHash(GENESIS_HASH, canonicalize(entry));
    sqlite
      .prepare(
        `
      INSERT INTO audit_log (seq,id,occurred_at,actor_type,action,description,outcome,details,request_id,prev_hash,entry_hash)
      VALUES (1,@id,@occurredAt,@actorType,@action,@description,@outcome,@details,@requestId,@prevHash,@hash)
    `,
      )
      .run({ ...entry, hash });
    const rows = sqlite.prepare('SELECT * FROM audit_log').all();
    const index = 'audit_log_subject_login_action_seq_idx';
    expect(sqlite.pragma('index_info(' + index + ')')).toHaveLength(0);
    runMigrations(legacy);
    expect(sqlite.pragma('index_info(' + index + ')')).toMatchObject([
      { name: 'subject_login' },
      { name: 'action' },
      { name: 'seq' },
    ]);
    expect(sqlite.prepare('SELECT * FROM audit_log').all()).toEqual(rows);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
  } finally {
    sqlite.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
