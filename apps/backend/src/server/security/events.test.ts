import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../../../../../tests/helpers/fake-clock';
import { createMigratedDb, insertUser } from '../db/__fixtures__/test-db';
import type { AppDb } from '../db/connection';
import {
  SECURITY_EVENT_SEVERITIES,
  honeytokens,
  securityEvents,
  securitySettings,
} from '../db/schema';
import { SecuritySettingsPatch } from './schemas';
import {
  type AlertDispatcher,
  type SecurityEventRecord,
  clearAlertDispatchers,
  registerAlertDispatcher,
} from './alerts';
import {
  AGGREGATION_BUCKET_MS,
  MAX_USER_AGENT_LENGTH,
  SECURITY_EVENTS,
  type SecurityEventType,
  flushPendingAlerts,
  recordAggregated,
  recordSecurityEvent,
} from './events';

const T0 = new Date('2030-01-01T00:00:00.000Z');
const fakeClock = new FakeClock(T0);

let db: AppDb;
beforeEach(async () => {
  fakeClock.set(T0);
  fakeClock.install();
  db = await createMigratedDb();
  clearAlertDispatchers();
});
afterEach(async () => {
  vi.unstubAllEnvs(); // before the clock: it refuses to be uninstalled in production
  fakeClock.uninstall();
  clearAlertDispatchers();
  vi.useRealTimers();
  await db.$client.end();
});

const rows = async () => await db.select().from(securityEvents);
const row = async (id: string) =>
  (await db.select().from(securityEvents).where(eq(securityEvents.id, id)))[0];

const locked = {
  type: 'ACCOUNT_LOCKED' as const,
  requestId: 'req-1',
  details: { attempts: 5, lockedUntil: '2030-01-01T00:15:00.000Z' },
};
const decoy = {
  type: 'DECOY_RESOURCE_ACCESSED' as const,
  requestId: 'req-2',
  ipKey: '203.0.113.5',
  details: { count: 1, resource: '/api/backup/config' },
};
const captchaFailed = {
  type: 'CAPTCHA_FAILED' as const,
  requestId: 'req-3',
  ipKey: '203.0.113.5',
  details: { form: 'login' as const },
};

const ALL_TYPES = [
  'ACCOUNT_LOCKED',
  'LOGIN_IP_BLOCKED',
  'CAPTCHA_FAILED',
  'CAPTCHA_PROVIDER_ERROR',
  'HONEYPOT_TRIGGERED',
  'HONEYTOKEN_TRIGGERED',
  'HONEYTOKEN_TESTED',
  'DECOY_RESOURCE_ACCESSED',
  'PASSWORD_SPRAYING_SUSPECTED',
  'CHANGE_PASSWORD_BRUTE_FORCE',
  'ACCOUNT_UNLOCKED_BY_ADMIN',
  'IP_BLOCK_CLEARED_BY_ADMIN',
  'SECURITY_SETTINGS_CHANGED',
  'DETECTION_ALERT',
];

describe('the event registry', () => {
  it('has exactly the types of backlog section 6.6', () => {
    expect(Object.keys(SECURITY_EVENTS).sort()).toStrictEqual([...ALL_TYPES].sort());
  });

  it.each(ALL_TYPES)('%s has a severity and a strict details schema', (type) => {
    const definition = SECURITY_EVENTS[type as SecurityEventType];

    if ('severity' in definition) expect(SECURITY_EVENT_SEVERITIES).toContain(definition.severity);
    else expect(definition.details.shape.severity.options).toEqual([...SECURITY_EVENT_SEVERITIES]);
    expect(typeof definition.details.safeParse).toBe('function');
    // Strict: a key the schema does not declare is refused, whatever its name.
    const probe = definition.details.safeParse({ undeclaredKey: 1 });
    expect(probe.success).toBe(false);
  });

  it('makes real honeytoken hits CRITICAL and the marked test event alerting', () => {
    const critical = Object.entries(SECURITY_EVENTS)
      .filter(([, definition]) => 'severity' in definition && definition.severity === 'CRITICAL')
      .map(([type]) => type);
    const alerting = Object.entries(SECURITY_EVENTS)
      .filter(([, definition]) => 'alert' in definition)
      .map(([type]) => type);

    expect(critical.sort()).toStrictEqual(['DECOY_RESOURCE_ACCESSED', 'HONEYTOKEN_TRIGGERED']);
    expect(alerting.sort()).toStrictEqual([
      'DECOY_RESOURCE_ACCESSED',
      'DETECTION_ALERT',
      'HONEYTOKEN_TESTED',
      'HONEYTOKEN_TRIGGERED',
    ]);
  });

  it('aggregates the noisy types', () => {
    const aggregated = Object.entries(SECURITY_EVENTS)
      .filter(([, definition]) => 'aggregated' in definition)
      .map(([type]) => type);

    expect(aggregated.sort()).toStrictEqual([
      'CAPTCHA_FAILED',
      'DECOY_RESOURCE_ACCESSED',
      'HONEYPOT_TRIGGERED',
      'LOGIN_IP_BLOCKED',
    ]);
  });

  it('names every security setting of the patch schema, and no other, in SECURITY_SETTINGS_CHANGED', () => {
    const keys =
      SECURITY_EVENTS.SECURITY_SETTINGS_CHANGED.details.shape.changedKeys.element.options;

    expect([...keys].sort()).toStrictEqual(Object.keys(SecuritySettingsPatch.shape).sort());
  });

  it('declares no details key that its own redaction guard would refuse', () => {
    for (const definition of Object.values(SECURITY_EVENTS)) {
      const keys = Object.keys((definition.details as { shape: object }).shape);
      expect(keys.filter((key) => /password|token|secret|answer|captcha/i.test(key))).toStrictEqual(
        [],
      );
    }
  });
});

describe('recordSecurityEvent', () => {
  it('stores the event with the registry severity and returns its id', async () => {
    const id = await recordSecurityEvent(db, {
      ...locked,
      ipKey: '203.0.113.5',
      loginNormalized: 'admin',
      userAgent: 'Mozilla/5.0',
    });

    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await row(id as string)).toStrictEqual({
      id,
      type: 'ACCOUNT_LOCKED',
      severity: 'WARNING',
      occurredAt: T0,
      ipKey: '203.0.113.5',
      userAgent: 'Mozilla/5.0',
      loginNormalized: 'admin',
      userId: null,
      honeytokenId: null,
      details: JSON.stringify(locked.details),
      requestId: 'req-1',
      acknowledgedAt: null,
      acknowledgedBy: null,
      alertStatus: 'NONE',
      alertAttemptedAt: null,
    });
  });

  it('is synchronous: the row exists when the call returns', async () => {
    const id = await recordSecurityEvent(db, locked);

    expect((await rows()).map((r) => r.id)).toStrictEqual([id]);
  });

  it('links the event to a user and a honeytoken', async () => {
    const userId = await insertUser(db, { login: 'ADMIN' });
    await db.insert(honeytokens).values({ id: 'trap', kind: 'ACCOUNT_TRAP', label: 'Trap' });

    const id = await recordSecurityEvent(db, {
      type: 'HONEYTOKEN_TRIGGERED',
      requestId: 'r',
      userId,
      honeytokenId: 'trap',
      details: { trapKind: 'ACCOUNT_TRAP' },
    });

    expect(await row(id as string)).toMatchObject({ userId, honeytokenId: 'trap' });
  });

  it('cuts the user agent to 200 characters and keeps a shorter one whole', async () => {
    const long = await recordSecurityEvent(db, { ...locked, userAgent: 'x'.repeat(5000) });
    const exact = await recordSecurityEvent(db, { ...locked, userAgent: 'y'.repeat(200) });
    const none = await recordSecurityEvent(db, { ...locked, userAgent: '' });

    expect((await row(long as string))?.userAgent).toHaveLength(MAX_USER_AGENT_LENGTH);
    expect((await row(exact as string))?.userAgent).toBe('y'.repeat(200));
    expect((await row(none as string))?.userAgent).toBeNull();
  });

  describe('refuses an event that does not match the registry', () => {
    it('rejects an undeclared details key', async () => {
      await expect(
        (async () =>
          await recordSecurityEvent(db, {
            ...locked,
            details: { ...locked.details, ipOfTheAttackersMother: 'x' } as never,
          }))(),
      ).rejects.toThrow(/do not match the declared schema/);
      expect(await rows()).toHaveLength(0);
    });

    it.each([
      'password',
      'newPassword',
      'sessionToken',
      'api_secret',
      'answer',
      'captchaResponse',
      'CAPTCHA',
      'Password',
    ])('rejects a details key that looks like a secret: %s', async (key) => {
      await expect(
        (async () =>
          await recordSecurityEvent(db, {
            ...locked,
            details: { ...locked.details, [key]: 'x' } as never,
          }))(),
      ).rejects.toThrow(/looks like a secret/);
      expect(await rows()).toHaveLength(0);
    });

    it('rejects a secret-looking key nested inside the details, and never repeats its value', async () => {
      const attempt = async () =>
        await recordSecurityEvent(db, {
          ...locked,
          details: { ...locked.details, extra: { deep: [{ token: 'hunter2' }] } } as never,
        });

      const result = await attempt().catch((error: unknown) => error);
      expect(result).toBeInstanceOf(Error);
      expect(String(result)).toMatch(/looks like a secret/);
      expect(String(result)).not.toContain('hunter2');
    });

    it('rejects a value of the wrong shape', async () => {
      await expect(
        (async () =>
          await recordSecurityEvent(db, {
            ...locked,
            details: { attempts: 0, lockedUntil: 'tomorrow' },
          }))(),
      ).rejects.toThrow(/declared schema/);
      await expect(
        (async () => await recordSecurityEvent(db, { ...locked, details: {} as never }))(),
      ).rejects.toThrow();
    });

    it('rejects a type that is not in the registry', async () => {
      await expect(
        (async () =>
          await recordSecurityEvent(db, {
            type: 'MADE_UP',
            requestId: 'r',
            details: {},
          } as never))(),
      ).rejects.toThrow(/unknown event type/);
    });

    it('drops the event instead of throwing in production, so a request never fails over it', async () => {
      vi.stubEnv('NODE_ENV', 'production');

      const bad = await recordSecurityEvent(db, {
        ...locked,
        details: { ...locked.details, password: 'x' } as never,
      });
      const unknown = await recordSecurityEvent(db, {
        type: 'MADE_UP',
        requestId: 'r',
        details: {},
      } as never);
      const good = await recordSecurityEvent(db, locked);

      expect(bad).toBeUndefined();
      expect(unknown).toBeUndefined();
      expect((await rows()).map((r) => r.id)).toStrictEqual([good]);
    });
  });
});

describe('recordAggregated', () => {
  it('SEC-54-independent: 1000 identical CAPTCHA_FAILED events from one address in one bucket are one row with count 1000', async () => {
    const ids = new Set<string | undefined>();
    for (let i = 0; i < 1000; i++) ids.add(await recordAggregated(db, captchaFailed));

    expect(ids.size).toBe(1);
    expect(await rows()).toHaveLength(1);
    expect(JSON.parse(((await rows())[0] as { details: string }).details)).toStrictEqual({
      form: 'login',
      count: 1000,
    });
  }, 15_000);

  it('keeps one row per address', async () => {
    await recordAggregated(db, captchaFailed);
    await recordAggregated(db, { ...captchaFailed, ipKey: '203.0.113.6' });
    await recordAggregated(db, { ...captchaFailed, ipKey: null });
    await recordAggregated(db, { ...captchaFailed, ipKey: null });

    expect((await rows()).map((r) => [r.ipKey, JSON.parse(r.details).count])).toStrictEqual([
      ['203.0.113.5', 1],
      ['203.0.113.6', 1],
      [null, 2],
    ]);
  });

  it('keeps one row per type', async () => {
    await recordAggregated(db, {
      type: 'HONEYPOT_TRIGGERED',
      requestId: 'r',
      ipKey: 'a',
      details: {},
    });
    await recordAggregated(db, { ...captchaFailed, ipKey: 'a' });

    expect((await rows()).map((r) => r.type).sort()).toStrictEqual([
      'CAPTCHA_FAILED',
      'HONEYPOT_TRIGGERED',
    ]);
  });

  it('starts a new row in the next 5-minute bucket, and not a moment before', async () => {
    await recordAggregated(db, captchaFailed);
    fakeClock.set(new Date(T0.getTime() + AGGREGATION_BUCKET_MS - 1));
    await recordAggregated(db, captchaFailed);
    expect(await rows()).toHaveLength(1);

    fakeClock.set(new Date(T0.getTime() + AGGREGATION_BUCKET_MS));
    await recordAggregated(db, captchaFailed);

    expect((await rows()).map((r) => JSON.parse(r.details).count)).toStrictEqual([2, 1]);
  });

  it('buckets by the wall clock, so an event late in a bucket does not stretch it', async () => {
    fakeClock.set(new Date(T0.getTime() + AGGREGATION_BUCKET_MS - 1000));
    await recordAggregated(db, captchaFailed);
    fakeClock.set(new Date(T0.getTime() + AGGREGATION_BUCKET_MS + 1000));
    await recordAggregated(db, captchaFailed);

    expect(await rows()).toHaveLength(2);
  });

  it('keeps the details and the context of the first occurrence', async () => {
    await recordAggregated(db, { ...captchaFailed, userAgent: 'first' });
    await recordAggregated(db, { ...captchaFailed, userAgent: 'second', requestId: 'later' });

    expect(await rows()).toMatchObject([{ userAgent: 'first', requestId: 'req-3' }]);
  });

  it('refuses a type that is not aggregated', async () => {
    await expect(
      (async () => await recordAggregated(db, { ...locked } as never))(),
    ).rejects.toThrow(/not an aggregated/);
    expect(await rows()).toHaveLength(0);
  });

  it('refuses secret-looking details and drops them in production', async () => {
    const bad = { ...captchaFailed, details: { form: 'login', captchaAnswer: 'x' } } as never;
    await expect((async () => await recordAggregated(db, bad))()).rejects.toThrow(
      /looks like a secret/,
    );

    vi.stubEnv('NODE_ENV', 'production');
    expect(await recordAggregated(db, bad)).toBeUndefined();
    expect(
      await recordAggregated(db, { ...captchaFailed, type: 'ACCOUNT_LOCKED' } as never),
    ).toBeUndefined();
    expect(await rows()).toHaveLength(0);
  });
});

describe('alerts', () => {
  const dispatcher = (send: AlertDispatcher['send'], id = 'test'): AlertDispatcher => ({
    id,
    send,
  });

  it('sends a CRITICAL event to the dispatchers and records SENT with the time of the attempt', async () => {
    const received: SecurityEventRecord[] = [];
    const delivery = Promise.withResolvers<{ outcome: 'SENT' }>();
    registerAlertDispatcher(
      dispatcher((event) => {
        received.push(event);
        return delivery.promise;
      }),
    );

    const id = await recordSecurityEvent(db, { ...decoy, userAgent: 'curl/8' });
    expect((await row(id as string))?.alertStatus).toBe('PENDING');
    fakeClock.advance(1500);
    delivery.resolve({ outcome: 'SENT' });
    await flushPendingAlerts();

    expect(await row(id as string)).toMatchObject({
      alertStatus: 'SENT',
      alertAttemptedAt: new Date(T0.getTime() + 1500),
    });
    expect(received).toStrictEqual([
      {
        id,
        type: 'DECOY_RESOURCE_ACCESSED',
        severity: 'CRITICAL',
        occurredAt: T0,
        ipKey: '203.0.113.5',
        loginNormalized: null,
        userId: null,
        honeytokenId: null,
        details: { count: 1, resource: '/api/backup/config' },
        requestId: 'req-2',
      },
    ]);
  });

  it('never hands a dispatcher the user agent or anything the schema did not declare', async () => {
    let seen: SecurityEventRecord | undefined;
    registerAlertDispatcher(
      dispatcher((event) => {
        seen = event;
        return Promise.resolve({ outcome: 'SENT' });
      }),
    );

    await recordSecurityEvent(db, { ...decoy, userAgent: 'secret-looking-agent' });
    await flushPendingAlerts();

    expect(JSON.stringify(seen)).not.toContain('secret-looking-agent');
  });

  it('does not alert on an event type that does not ask for it, and records NONE', async () => {
    const send = vi.fn(() => Promise.resolve({ outcome: 'SENT' as const }));
    registerAlertDispatcher(dispatcher(send));

    const id = await recordSecurityEvent(db, locked);
    await flushPendingAlerts();

    expect(send).not.toHaveBeenCalled();
    expect((await row(id as string))?.alertStatus).toBe('NONE');
  });

  it('records NONE for an alerting event when no dispatcher is registered', async () => {
    const id = await recordSecurityEvent(db, decoy);
    await flushPendingAlerts();

    expect(await row(id as string)).toMatchObject({ alertStatus: 'NONE', alertAttemptedAt: null });
  });

  it('records SUPPRESSED when the dispatcher deduplicated the alert', async () => {
    registerAlertDispatcher(dispatcher(() => Promise.resolve({ outcome: 'SUPPRESSED' })));

    const id = await recordSecurityEvent(db, decoy);
    await flushPendingAlerts();

    expect((await row(id as string))?.alertStatus).toBe('SUPPRESSED');
  });

  it('SEC-54 keeps the event and the request successful when a dispatcher throws, and records FAILED', async () => {
    registerAlertDispatcher(
      dispatcher(() => {
        throw new Error('canarytokens is down');
      }),
    );

    const id = await recordSecurityEvent(db, decoy);
    expect(id).toBeDefined();
    await flushPendingAlerts();

    expect(await row(id as string)).toMatchObject({
      alertStatus: 'FAILED',
      type: 'DECOY_RESOURCE_ACCESSED',
    });
    expect(await rows()).toHaveLength(1);
  });

  it('SEC-54 returns at once and records FAILED when a dispatcher hangs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    registerAlertDispatcher(dispatcher(() => new Promise(() => undefined)));

    const id = await recordSecurityEvent(db, decoy);
    expect((await row(id as string))?.alertStatus).toBe('PENDING');

    await vi.advanceTimersByTimeAsync(3000);
    await flushPendingAlerts();

    expect((await row(id as string))?.alertStatus).toBe('FAILED');
  });

  it('survives the database being closed while an alert is in flight', async () => {
    let finish: (() => void) | undefined;
    registerAlertDispatcher(
      dispatcher(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ outcome: 'SENT' });
          }),
      ),
    );
    await recordSecurityEvent(db, decoy);

    await db.$client.end();
    finish?.();

    await expect(flushPendingAlerts()).resolves.toBeUndefined();
    db = await createMigratedDb(); // for afterEach
  });

  it('flushPendingAlerts resolves at once when nothing is pending', async () => {
    await expect(flushPendingAlerts()).resolves.toBeUndefined();
  });
});

describe('retention from the write path', () => {
  it('purges expired rows when an event is recorded, but at most every 5 minutes', async () => {
    const expired = new Date(T0.getTime() - 100 * 24 * 60 * 60 * 1000);
    const insertOld = async (id: string) =>
      await db.insert(securityEvents).values({
        id,
        type: 'ACCOUNT_LOCKED',
        severity: 'INFO',
        occurredAt: expired,
        details: '{}',
        requestId: 'r',
      });

    await insertOld('00000000-0000-4000-8000-000000000001');
    await recordSecurityEvent(db, locked);
    expect((await rows()).map((r) => r.id)).not.toContain('00000000-0000-4000-8000-000000000001');

    await insertOld('00000000-0000-4000-8000-000000000002');
    await recordSecurityEvent(db, locked);
    expect((await rows()).map((r) => r.id)).toContain('00000000-0000-4000-8000-000000000002');

    fakeClock.advance(5 * 60 * 1000);
    await recordSecurityEvent(db, locked);
    expect((await rows()).map((r) => r.id)).not.toContain('00000000-0000-4000-8000-000000000002');
  });

  it('uses the retention the administrator configured', async () => {
    await db.insert(securitySettings).values({ id: 1, securityEventRetentionDays: 7 });
    await db.insert(securityEvents).values({
      id: '00000000-0000-4000-8000-000000000003',
      type: 'ACCOUNT_LOCKED',
      severity: 'INFO',
      occurredAt: new Date(T0.getTime() - 8 * 24 * 60 * 60 * 1000),
      details: '{}',
      requestId: 'r',
    });

    await recordSecurityEvent(db, locked);

    expect((await rows()).map((r) => r.id)).not.toContain('00000000-0000-4000-8000-000000000003');
  });
});
