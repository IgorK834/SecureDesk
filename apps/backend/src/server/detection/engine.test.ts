import { createTestDb as createDb } from '../../../../../tests/helpers/postgres';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../../../../../tests/helpers/fake-clock';
import { assertAlertFileConfig } from '../alerts/file-alert-dispatcher';
import { appendAuditEntry } from '../audit/append';
import type { AuditSubject } from '../audit/subject';
import { type AppDb } from '../db/connection';
import { auditLog, securityEvents } from '../db/schema';
import { clearAlertDispatchers } from '../security/alerts';
import { flushPendingAlerts } from '../security/events';
import {
  detectAfterAuditCommit,
  DETECTION_RULES,
  listDetectionRules,
  runDetection,
} from './engine';

const clock = new FakeClock();
const minute = 60_000;
let folder: string;
let db: AppDb;
let alertPath: string;
const account: AuditSubject = { subjectLogin: 'fixture1' };

const pendingDetection: Promise<void>[] = [];

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), 'securedesk-detection-'));
  alertPath = join(folder, 'alerts', 'security-alerts.jsonl');
  vi.stubEnv('ALERT_FILE_PATH', alertPath);
  vi.stubEnv('ALERT_WEBHOOK_URL', '');
  clock.set('2030-01-01T00:00:00.000Z');
  clock.install();
  db = await createDb(join(folder, 'detection.sqlite'), (db, entries) => {
    pendingDetection.push(detectAfterAuditCommit(db, entries));
  });
});
afterEach(async () => {
  await delivered();
  await db.$client.end();
  clock.uninstall();
  clearAlertDispatchers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(folder, { recursive: true, force: true });
});

async function failure(subject: AuditSubject | null = account, reason = 'BAD_CREDENTIALS') {
  return await appendAuditEntry(db, {
    actorType: 'ANONYMOUS',
    action: 'AUTH_LOGIN_FAILURE',
    outcome: 'FAILURE',
    ...subject,
    details: { reason },
    requestId: 'detection-fixture',
  });
}

async function login(subject: AuditSubject | null = account) {
  return await appendAuditEntry(db, {
    actorType: 'SYSTEM',
    action: 'AUTH_LOGIN_SUCCESS',
    outcome: 'SUCCESS',
    ...subject,
    details: {},
    requestId: 'detection-fixture',
  });
}

async function delivered() {
  await setImmediate();
  await Promise.all(pendingDetection.splice(0));
  await flushPendingAlerts();
}

const alerts = async () =>
  await db.select().from(securityEvents).where(eq(securityEvents.type, 'DETECTION_ALERT'));
const auditAlerts = async () =>
  await db.select().from(auditLog).where(eq(auditLog.action, 'ALERT_RAISED')).orderBy(auditLog.seq);

describe('login audit detection', () => {
  it('SEC-88 SEC-91 alerts on the fifth failure and links the audit, security event and private JSON line', async () => {
    const first = await failure();
    for (let i = 0; i < 3; i++) await failure();
    await delivered();
    expect(await alerts()).toHaveLength(0);
    const last = await failure();
    await delivered();
    const [event] = await alerts();
    const [alert] = await auditAlerts();
    expect(await alerts()).toHaveLength(1);
    expect(event).toMatchObject({ severity: 'WARNING', alertStatus: 'SENT' });
    expect(alert).toMatchObject({ actorType: 'SYSTEM', subjectLogin: 'fixture1' });
    expect(JSON.parse(alert!.details)).toMatchObject({
      alertId: event!.id,
      ruleId: 'FAILED_LOGIN_BURST',
      firstSeq: first.seq,
      lastSeq: last.seq,
      count: 5,
    });
    expect(JSON.parse(event!.details)).toEqual(JSON.parse(alert!.details));
    expect(
      readFileSync(alertPath, 'utf8')
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line)),
    ).toEqual([
      {
        alertId: event!.id,
        ruleId: 'FAILED_LOGIN_BURST',
        severity: 'WARNING',
        time: clock.now().toISOString(),
        subject: 'fixture1',
        count: 5,
        windowMinutes: 5,
        auditSeq: last.seq,
      },
    ]);
    expect(statSync(alertPath).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(alertPath)).mode & 0o777).toBe(0o700);
  });

  it('SEC-88 excludes the lower time boundary, other reasons and other subjects', async () => {
    await failure();
    clock.advance(5 * minute + 1000);
    for (let i = 0; i < 4; i++) await failure();
    await failure(account, 'CAPTCHA_FAILED');
    await failure({ subjectLogin: 'other-fixture' });
    await failure({ subjectRef: 'ref:1234567890123456' });
    await failure(null);
    await delivered();
    expect(await alerts()).toHaveLength(0);
  });

  it('SEC-93 applies the five-minute cooldown per rule and subject across reopening', async () => {
    const unknown = { subjectRef: 'ref:1234567890123456' };
    for (let i = 0; i < 5; i++) await failure(unknown);
    await delivered();
    await db.$client.end();
    db = await createDb(join(folder, 'detection.sqlite'), (db, entries) => {
      pendingDetection.push(detectAfterAuditCommit(db, entries));
    });
    clock.advance(4 * minute);
    for (let i = 0; i < 5; i++) await failure(unknown);
    for (let i = 0; i < 5; i++) await failure();
    await delivered();
    expect(await alerts()).toHaveLength(2);

    clock.advance(minute);
    await failure(unknown);
    await delivered();
    expect(await alerts()).toHaveLength(3);
    expect((await auditAlerts()).at(-1)).toMatchObject({
      subjectLogin: null,
      subjectRef: unknown.subjectRef,
    });
  });

  it('SEC-88 does not count a CAPTCHA refusal between four credential failures', async () => {
    for (let i = 0; i < 3; i++) await failure();
    await failure(account, 'CAPTCHA_FAILED');
    await failure();
    await delivered();
    expect(await alerts()).toHaveLength(0);
  });

  it('SEC-90 ignores intervening CAPTCHA failures and resets on the next successful login', async () => {
    const first = await failure();
    clock.advance(1000);
    await failure(account, 'CAPTCHA_FAILED');
    await failure();
    await failure();
    clock.advance(2000);
    const success = await login();
    await login();
    await delivered();
    expect(await alerts()).toHaveLength(1);
    expect((await alerts())[0]).toMatchObject({ severity: 'CRITICAL', alertStatus: 'SENT' });
    expect(JSON.parse((await alerts())[0]!.details)).toMatchObject({
      count: 3,
      elapsedMs: 3000,
      firstSeq: first.seq,
      lastSeq: success.seq,
    });
    expect(await listDetectionRules(db)).toMatchObject([
      { threshold: 5, windowMinutes: 5, lastAlertAt: null },
      { threshold: 3, windowMinutes: 10, lastAlertAt: clock.now().toISOString() },
    ]);
  });

  it('SEC-90 skips two failures, failures outside ten minutes, and lock refusals for rule two', async () => {
    await failure();
    await failure();
    await login();
    await failure();
    clock.advance(10 * minute + 1);
    await failure();
    await failure();
    await failure(account, 'ACCOUNT_LOCKED');
    await login();
    await login(null);
    await delivered();
    expect(await alerts()).toHaveLength(0);
  });

  it('SEC-66 stores one escaped JSON line for a subject with control characters', async () => {
    const subject = { subjectLogin: 'fixture\nforged\u202e' };
    for (let i = 0; i < 5; i++) await failure(subject);
    await delivered();
    const raw = readFileSync(alertPath, 'utf8');
    expect(raw.split('\n')).toHaveLength(2);
    expect(JSON.parse(raw).subject).toBe('fixture\\u000aforged\\u202e');
  });

  it('SEC-92 retains database evidence if the alert directory is unwritable and rejects served paths', async () => {
    mkdirSync(dirname(alertPath), { mode: 0o700 });
    chmodSync(dirname(alertPath), 0o500);
    try {
      for (let i = 0; i < 3; i++) await failure();
      expect(await login()).toMatchObject({ action: 'AUTH_LOGIN_SUCCESS' });
      await delivered();
      expect((await alerts())[0]).toMatchObject({ severity: 'CRITICAL', alertStatus: 'FAILED' });
      expect(await auditAlerts()).toHaveLength(1);
    } finally {
      chmodSync(dirname(alertPath), 0o700);
    }
    for (const served of ['public', 'frontend']) {
      vi.stubEnv('ALERT_FILE_PATH', join(folder, served, 'alerts.jsonl'));
      expect(assertAlertFileConfig).toThrow(/outside public and frontend/);
    }
  });

  it('defers rule failures, discards a rolled-back append and ignores internal audit actions', async () => {
    const broken = vi.spyOn(DETECTION_RULES[0]!, 'evaluate').mockImplementation(() => {
      throw new Error('synthetic rule failure');
    });
    const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const row = await failure();
    await expect(
      (async () =>
        await db.transaction(async (tx) => {
          await appendAuditEntry(tx, {
            action: 'AUTH_LOGIN_FAILURE',
            actorType: 'ANONYMOUS',
            outcome: 'FAILURE',
            ...account,
            requestId: row.requestId,
            details: { reason: 'BAD_CREDENTIALS' },
          });
          tx.rollback();
        }))(),
    ).rejects.toThrow();
    expect(broken).not.toHaveBeenCalled();
    await delivered();
    expect(broken).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('detection.rule_failed'));
    expect(await alerts()).toHaveLength(0);

    const probe = vi.fn(async () => null);
    const rules = [
      {
        ...DETECTION_RULES[0]!,
        appliesTo: ['ALERT_RAISED', 'AUDIT_TAMPER_DETECTED', 'AUDIT_LOG_VERIFIED'] as const,
        evaluate: probe,
      },
    ];
    for (const action of rules[0]!.appliesTo) await runDetection(db, { ...row, action }, rules);
    expect(probe).not.toHaveBeenCalled();
  });
});
