import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeClock } from '../../../../../tests/helpers/fake-clock';
import { appendAuditEntry } from '../audit/append';
import { createMigratedDb, insertUser, rejectAuditInserts } from '../db/__fixtures__/test-db';
import type { AppDb } from '../db/connection';
import {
  auditLog,
  captchaChallenges,
  loginAttempts,
  securityEvents,
  securitySettings,
} from '../db/schema';
import { PURGE_INTERVAL_MS, purgeExpired, purgeIfDue } from './purge';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = new Date('2030-06-01T12:00:00.000Z');
const fakeClock = new FakeClock(T0);
const ago = (ms: number) => new Date(T0.getTime() - ms);

let db: AppDb;
beforeEach(async () => {
  fakeClock.set(T0);
  fakeClock.install();
  db = await createMigratedDb();
});
afterEach(async () => {
  fakeClock.uninstall();
  await db.$client.end();
});

const fixtureId = (label: string) =>
  createHash('sha256')
    .update(label)
    .digest('hex')
    .slice(0, 32)
    .replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5');
const fixtureIds = (...labels: string[]) => labels.map(fixtureId).sort();

const attempt = async (id: string, occurredAt: Date) =>
  await db
    .insert(loginAttempts)
    .values({ id: fixtureId(id), ipKey: 'ip', kind: 'CREDENTIAL', outcome: 'FAILED', occurredAt });
const challenge = async (id: string, createdAt: Date) =>
  await db.insert(captchaChallenges).values({
    id: fixtureId(id),
    purpose: 'login',
    answerMac: 'mac',
    createdAt,
    expiresAt: new Date(createdAt.getTime() + 120_000),
    ipKey: 'ip',
  });
const event = async (
  id: string,
  occurredAt: Date,
  severity: 'INFO' | 'WARNING' | 'CRITICAL' = 'INFO',
  acknowledged = false,
) => {
  const values: typeof securityEvents.$inferInsert = {
    id: fixtureId(id),
    type: 'ACCOUNT_LOCKED',
    severity,
    occurredAt,
    details: '{}',
    requestId: 'r',
  };
  if (acknowledged) {
    values.acknowledgedAt = occurredAt;
    values.acknowledgedBy = await insertUser(db, { login: `ack-${id}` });
  }
  await db.insert(securityEvents).values(values);
};
const ids = async (
  table: typeof loginAttempts | typeof captchaChallenges | typeof securityEvents,
) => ((await db.select({ id: table.id }).from(table)) as { id: string }[]).map((r) => r.id).sort();

describe('purgeExpired', () => {
  it('SEC-78 preserves every audit row after ten years and appends the purge result', async () => {
    for (const requestId of ['fixture-one', 'fixture-two']) {
      await appendAuditEntry(db, {
        actorType: 'SYSTEM',
        action: 'AUTH_LOGIN_FAILURE',
        outcome: 'FAILURE',
        details: { reason: 'BAD_CREDENTIALS' },
        requestId,
      });
    }
    await attempt('old-attempt', T0);
    await challenge('old-challenge', T0);
    await event('old-event', T0, 'CRITICAL');
    const before = await db.select().from(auditLog).orderBy(auditLog.seq);
    fakeClock.set('2040-06-01T12:00:00.000Z');

    expect(await purgeExpired(db)).toEqual({
      loginAttempts: 1,
      captchaChallenges: 1,
      securityEvents: 1,
    });
    const rows = await db.select().from(auditLog).orderBy(auditLog.seq);
    expect(rows.slice(0, before.length)).toEqual(before);
    expect(rows.slice(before.length)).toMatchObject([{ action: 'RETENTION_PURGED' }]);
  });

  it('removes login attempts older than 24 hours and keeps the rest', async () => {
    await attempt('old', ago(24 * HOUR + 1));
    await attempt('edge', ago(24 * HOUR));
    await attempt('recent', ago(23 * HOUR + 59 * 60_000));
    await attempt('now', T0);

    const result = await purgeExpired(db);

    expect(result.loginAttempts).toBe(1);
    expect(await ids(loginAttempts)).toStrictEqual(fixtureIds('edge', 'now', 'recent'));
    expect(await db.select().from(auditLog)).toMatchObject([
      {
        action: 'RETENTION_PURGED',
        actorType: 'SYSTEM',
        actorUserId: null,
        actorLogin: null,
        ip: null,
        details: '{"attemptsRemoved":1,"challengesRemoved":0,"eventsRemoved":0}',
        requestId: expect.any(String),
      },
    ]);
  });

  it('rolls back retention deletions if the audit insert fails', async () => {
    await attempt('old', ago(2 * DAY));
    await rejectAuditInserts(db);

    await expect((async () => await purgeExpired(db))()).rejects.toThrow(
      expect.objectContaining({ code: 'AUDIT_UNAVAILABLE' }),
    );
    expect(await ids(loginAttempts)).toEqual(fixtureIds('old'));
  });

  it('removes CAPTCHA challenges created more than 1 hour ago and keeps the rest', async () => {
    await challenge('old', ago(HOUR + 1));
    await challenge('edge', ago(HOUR));
    await challenge('recent', ago(59 * 60_000));

    const result = await purgeExpired(db);

    expect(result.captchaChallenges).toBe(1);
    expect(await ids(captchaChallenges)).toStrictEqual(fixtureIds('edge', 'recent'));
  });

  describe('security events, with the default retention of 90 days', () => {
    it.each(['INFO', 'WARNING'] as const)(
      'removes a %s event past the horizon, keeps a younger one',
      async (severity) => {
        await event('old', ago(90 * DAY + 1), severity);
        await event('edge', ago(90 * DAY), severity);
        await event('young', ago(89 * DAY), severity);

        const result = await purgeExpired(db);

        expect(result.securityEvents).toBe(1);
        expect(await ids(securityEvents)).toStrictEqual(fixtureIds('edge', 'young'));
      },
    );

    it('keeps an unacknowledged CRITICAL event past the horizon until it is twice as old', async () => {
      await event('critical-100d', ago(100 * DAY), 'CRITICAL');
      await event('critical-179d', ago(180 * DAY - 1), 'CRITICAL');
      await event('critical-181d', ago(180 * DAY + 1), 'CRITICAL');

      await purgeExpired(db);

      expect(await ids(securityEvents)).toStrictEqual(fixtureIds('critical-100d', 'critical-179d'));
    });

    it('treats an acknowledged CRITICAL event like any other', async () => {
      await event('acked-old', ago(91 * DAY), 'CRITICAL', true);
      await event('acked-young', ago(10 * DAY), 'CRITICAL', true);
      await event('unacked-old', ago(91 * DAY), 'CRITICAL');

      await purgeExpired(db);

      expect(await ids(securityEvents)).toStrictEqual(fixtureIds('acked-young', 'unacked-old'));
    });

    it('keeps an unacknowledged CRITICAL event younger than the horizon, of course', async () => {
      await event('fresh', ago(DAY), 'CRITICAL');

      expect((await purgeExpired(db)).securityEvents).toBe(0);
    });
  });

  it('follows security_event_retention_days, for the horizon and for the double horizon', async () => {
    await db.insert(securitySettings).values({ id: 1, securityEventRetentionDays: 7 });
    await event('info-8d', ago(8 * DAY));
    await event('info-6d', ago(6 * DAY));
    await event('crit-13d', ago(13 * DAY), 'CRITICAL');
    await event('crit-15d', ago(15 * DAY), 'CRITICAL');

    await purgeExpired(db);

    expect(await ids(securityEvents)).toStrictEqual(fixtureIds('crit-13d', 'info-6d'));
  });

  it('uses the injected time rather than the clock', async () => {
    await attempt('a', ago(2 * DAY));

    expect((await purgeExpired(db, new Date(T0.getTime() - 10 * DAY))).loginAttempts).toBe(0);
    expect((await purgeExpired(db, T0)).loginAttempts).toBe(1);
  });

  it('reports zero on empty tables and touches no other table', async () => {
    await insertUser(db, { login: 'ADMIN' });

    expect(await purgeExpired(db)).toStrictEqual({
      loginAttempts: 0,
      captchaChallenges: 0,
      securityEvents: 0,
    });
    expect((await db.$client.query('SELECT COUNT(*)::int AS n FROM users')).rows[0]).toStrictEqual({
      n: 1,
    });
  });
});

describe('purgeIfDue', () => {
  it('runs the first time, then at most every 5 minutes', async () => {
    await attempt('a', ago(2 * DAY));
    expect(await purgeIfDue(db)).toStrictEqual({
      loginAttempts: 1,
      captchaChallenges: 0,
      securityEvents: 0,
    });

    await attempt('b', ago(2 * DAY));
    fakeClock.advance(PURGE_INTERVAL_MS - 1);
    expect(await purgeIfDue(db)).toBeUndefined();
    expect(await ids(loginAttempts)).toStrictEqual(fixtureIds('b'));

    fakeClock.advance(1);
    expect(await purgeIfDue(db)).toMatchObject({ loginAttempts: 1 });
    expect(await ids(loginAttempts)).toStrictEqual(fixtureIds());
  });

  it('throttles each database on its own', async () => {
    const other = await createMigratedDb();
    try {
      await purgeIfDue(db);

      expect(await purgeIfDue(other)).toBeDefined();
      expect(await purgeIfDue(db)).toBeUndefined();
    } finally {
      await other.$client.end();
    }
  });

  it('never throws: a failing purge is reported as "did not run"', async () => {
    const broken = await createMigratedDb();
    await broken.$client.end();

    expect(await purgeIfDue(broken)).toBeUndefined();
  });
});
