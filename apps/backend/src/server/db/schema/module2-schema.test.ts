import { drizzle } from 'drizzle-orm/better-sqlite3';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureError, createMigratedDb, insertUser, postgresCode } from '../__fixtures__/test-db';
import { type AppDb } from '../connection';
import { MIGRATIONS_FOLDER, openLegacySqliteConnection, runMigrations } from '../migrate';
import {
  ALERT_STATUSES,
  HONEYTOKEN_KINDS,
  LOGIN_ATTEMPT_KINDS,
  LOGIN_ATTEMPT_OUTCOMES,
  SECURITY_EVENT_SEVERITIES,
  captchaChallenges,
  honeytokens,
  loginAttempts,
  securityEvents,
  securitySettings,
} from '.';

// Task 7.1: the tables of Module 2 refuse what the application should never write, at the
// database level, and arrive on an existing Module 1 database without losing a row.

let db: AppDb;
beforeEach(async () => {
  db = await createMigratedDb();
});
afterEach(async () => await db.$client.end());

const attempt = (overrides: Partial<typeof loginAttempts.$inferInsert> = {}) => ({
  ipKey: '203.0.113.5',
  kind: 'CREDENTIAL' as const,
  outcome: 'FAILED' as const,
  ...overrides,
});
const event = (overrides: Partial<typeof securityEvents.$inferInsert> = {}) => ({
  type: 'ACCOUNT_LOCKED',
  severity: 'WARNING' as const,
  requestId: 'req-1',
  details: '{}',
  ...overrides,
});
const trap = (overrides: Partial<typeof honeytokens.$inferInsert> = {}) => ({
  id: 'account-trap-backup-admin',
  kind: 'ACCOUNT_TRAP' as const,
  label: 'Trap account',
  ...overrides,
});

describe('login_attempts', () => {
  it('stores an attempt with its defaults and no resolution yet', async () => {
    await db
      .insert(loginAttempts)
      .values(attempt({ loginNormalized: 'admin', outcome: 'PENDING' }));

    expect(await db.select().from(loginAttempts)).toMatchObject([
      { loginNormalized: 'admin', ipKey: '203.0.113.5', outcome: 'PENDING', resolvedAt: null },
    ]);
  });

  it('accepts every kind and every outcome the code names', async () => {
    for (const kind of LOGIN_ATTEMPT_KINDS) {
      for (const outcome of LOGIN_ATTEMPT_OUTCOMES) {
        await db.insert(loginAttempts).values(attempt({ kind, outcome }));
      }
    }

    expect(await db.select().from(loginAttempts)).toHaveLength(
      LOGIN_ATTEMPT_KINDS.length * LOGIN_ATTEMPT_OUTCOMES.length,
    );
  });

  it('refuses an unknown kind at the database level', async () => {
    const error = await captureError(
      async () =>
        await db.$client.query(
          "INSERT INTO login_attempts (id, ip_key, kind, outcome, occurred_at) VALUES (gen_random_uuid(), 'x', 'SMOKE_SIGNAL', 'FAILED', now())",
        ),
    );

    expect(postgresCode(error)).toBe('23514');
  });

  it('refuses an unknown outcome at the database level', async () => {
    const error = await captureError(
      async () =>
        await db.$client.query(
          "INSERT INTO login_attempts (id, ip_key, kind, outcome, occurred_at) VALUES (gen_random_uuid(), 'x', 'CREDENTIAL', 'MAYBE', now())",
        ),
    );

    expect(postgresCode(error)).toBe('23514');
  });

  it('requires an address key', async () => {
    const error = await captureError(
      async () => await db.insert(loginAttempts).values(attempt({ ipKey: undefined as never })),
    );

    expect(postgresCode(error)).toBe('23502');
  });
});

describe('security_events', () => {
  it('stores an event with no alert and no acknowledgement by default', async () => {
    await db.insert(securityEvents).values(event());

    expect(await db.select().from(securityEvents)).toMatchObject([
      { type: 'ACCOUNT_LOCKED', alertStatus: 'NONE', acknowledgedAt: null, acknowledgedBy: null },
    ]);
  });

  it('accepts every severity and alert status the code names', async () => {
    for (const severity of SECURITY_EVENT_SEVERITIES) {
      for (const alertStatus of ALERT_STATUSES) {
        await db.insert(securityEvents).values(event({ severity, alertStatus }));
      }
    }

    expect(await db.select().from(securityEvents)).toHaveLength(
      SECURITY_EVENT_SEVERITIES.length * ALERT_STATUSES.length,
    );
  });

  it.each([
    ['severity', 'FATAL', 'NONE'],
    ['alert_status', 'WARNING', 'ALMOST'],
  ])('refuses an unknown %s at the database level', async (_column, severity, alertStatus) => {
    const error = await captureError(
      async () =>
        await db.$client.query(
          "INSERT INTO security_events (id, type, severity, occurred_at, details, request_id, alert_status) VALUES (gen_random_uuid(), 't', $1, now(), '{}', 'r', $2)",
          [severity, alertStatus],
        ),
    );

    expect(postgresCode(error)).toBe('23514');
  });

  it('keeps pointing at a real user and a real honeytoken (foreign keys)', async () => {
    const adminId = await insertUser(db, { login: 'ADMIN' });
    await db.insert(honeytokens).values(trap());
    await db
      .insert(securityEvents)
      .values(event({ userId: adminId, acknowledgedBy: adminId, honeytokenId: trap().id }));

    for (const overrides of [
      { userId: '00000000-0000-4000-8000-000000000099' },
      { acknowledgedBy: '00000000-0000-4000-8000-000000000099' },
      { honeytokenId: 'no-such-token' },
    ]) {
      const error = await captureError(
        async () => await db.insert(securityEvents).values(event(overrides)),
      );
      expect(postgresCode(error), JSON.stringify(overrides)).toBe('23503');
    }
  });
});

describe('honeytokens', () => {
  it('stores a trap enabled and never triggered by default', async () => {
    await db.insert(honeytokens).values(trap({ loginNormalized: 'backup_admin' }));

    expect(await db.select().from(honeytokens)).toMatchObject([
      { enabled: true, triggerCount: 0, lastTriggeredAt: null, alertUrlEnv: null },
    ]);
  });

  it('accepts every kind the code names and refuses any other', async () => {
    for (const kind of HONEYTOKEN_KINDS) {
      await db.insert(honeytokens).values(trap({ id: kind, kind }));
    }
    const error = await captureError(
      async () =>
        await db.$client.query(
          "INSERT INTO honeytokens (id, kind, label, created_at) VALUES ('x', 'DNS', 'l', now())",
        ),
    );

    expect(await db.select().from(honeytokens)).toHaveLength(HONEYTOKEN_KINDS.length);
    expect(postgresCode(error)).toBe('23514');
  });

  it('allows one trap per login, and any number of tokens without a login', async () => {
    await db.insert(honeytokens).values(trap({ loginNormalized: 'backup_admin' }));
    await db.insert(honeytokens).values(trap({ id: 'aws-1', kind: 'AWS_KEYS' }));
    await db.insert(honeytokens).values(trap({ id: 'aws-2', kind: 'AWS_KEYS' }));

    const error = await captureError(
      async () =>
        await db
          .insert(honeytokens)
          .values(trap({ id: 'second', loginNormalized: 'backup_admin' })),
    );

    expect(postgresCode(error)).toBe('23505');
  });
});

describe('captcha_challenges', () => {
  it('stores a challenge as an unconsumed MAC with an expiry', async () => {
    await db.insert(captchaChallenges).values({
      purpose: 'login',
      answerMac: 'mac',
      expiresAt: new Date(Date.now() + 120_000),
      ipKey: '203.0.113.5',
    });

    expect(await db.select().from(captchaChallenges)).toMatchObject([
      { purpose: 'login', answerMac: 'mac', consumedAt: null },
    ]);
  });
});

describe('security_settings login-protection columns', () => {
  it.each([
    ['maxFailedLoginAttempts', 2],
    ['maxFailedLoginAttempts', 21],
    ['ipFailedAttemptLimit', 4],
    ['ipFailedAttemptLimit', 501],
    ['sprayingDistinctLoginThreshold', 2],
    ['sprayingDistinctLoginThreshold', 51],
    ['securityEventRetentionDays', 6],
    ['securityEventRetentionDays', 366],
  ] as const)('refuses %s = %i at the database level', async (column, value) => {
    const error = await captureError(
      async () => await db.insert(securitySettings).values({ id: 1, [column]: value }),
    );

    expect(postgresCode(error)).toBe('23514');
  });

  it('gives a bare row the Module 2 defaults', async () => {
    await db.insert(securitySettings).values({ id: 1 });

    expect((await db.select().from(securitySettings))[0]).toMatchObject({
      maxFailedLoginAttempts: 5,
      ipFailedAttemptLimit: 20,
      sprayingDistinctLoginThreshold: 8,
      securityEventRetentionDays: 90,
    });
  });
});

describe('migration 0004 on a Module 1 database', () => {
  let folder: string;
  let file: string;
  beforeEach(() => {
    folder = mkdtempSync(path.join(os.tmpdir(), 'securedesk-module1-'));
    file = path.join(folder, 'module1.sqlite');
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  /** The migrations folder as Module 1 shipped it: everything before 0004. */
  function module1Migrations(): string {
    const target = path.join(folder, 'migrations');
    cpSync(MIGRATIONS_FOLDER, target, { recursive: true });
    const journalPath = path.join(target, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
      entries: { tag: string }[];
    };
    journal.entries = journal.entries.filter((entry) => Number(entry.tag.slice(0, 4)) < 4);
    writeFileSync(journalPath, JSON.stringify(journal));
    return target;
  }

  it('keeps the existing rows, adds the new tables and leaves no foreign-key violation', async () => {
    const upgraded = drizzle(openLegacySqliteConnection(file));
    try {
      runMigrations(upgraded, module1Migrations());
      const adminId = 'legacy-admin';
      upgraded.$client.exec(`
        INSERT INTO roles (id,name,description) VALUES ('ADMIN','Administrator','Administrator');
        INSERT INTO users (id,login,login_normalized,first_name,last_name,role_id,password_hash,created_at,updated_at,must_change_password)
        VALUES ('legacy-admin','ADMIN','admin','Test','Administrator','ADMIN','fixture-hash',1,1,0);
        INSERT INTO security_settings (id,min_password_length,session_idle_timeout_minutes,updated_at,updated_by)
        VALUES (1,16,9,1,'legacy-admin');
      `);
      expect(upgraded.$client.pragma('table_info(security_settings)')).toHaveLength(7);

      runMigrations(upgraded);

      expect(upgraded.$client.prepare('SELECT * FROM security_settings').all()).toMatchObject([
        {
          id: 1,
          min_password_length: 16,
          session_idle_timeout_minutes: 9,
          updated_by: adminId,
          max_failed_login_attempts: 5,
          ip_failed_attempt_limit: 20,
          spraying_distinct_login_threshold: 8,
          security_event_retention_days: 90,
        },
      ]);
      expect(upgraded.$client.prepare('SELECT login FROM users').all()).toEqual([
        { login: 'ADMIN' },
      ]);
      expect(upgraded.$client.prepare('SELECT id FROM login_attempts').all()).toEqual([]);
      expect(upgraded.$client.pragma('foreign_key_check')).toEqual([]);
    } finally {
      upgraded.$client.close();
    }
  });
});
