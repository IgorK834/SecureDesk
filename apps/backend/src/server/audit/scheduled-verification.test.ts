import { createTestDb as createDb } from '../../../../../tests/helpers/postgres';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../../../../../tests/helpers/fake-clock';
import { assertAlertFileConfig } from '../alerts/file-alert-dispatcher';
import { db as applicationDb } from '../db/client';
import { type AppDb } from '../db/connection';
import { auditLog, securityEvents } from '../db/schema';
import { stageDetectionAlert } from '../detection/engine';
import { clearAlertDispatchers } from '../security/alerts';
import { flushPendingAlerts } from '../security/events';
import { appendAuditEntry } from './append';
import { auditAnchorPath } from './anchor';
import { systemAudit } from './context';
import { auditVerifyIntervalMs, verifyIfDue } from './scheduled-verification';
import { verifyAuditChain } from './verify';

const time = new FakeClock('2026-11-26T10:00:00.000Z');
const HOUR = 60 * 60_000;
const input = {
  actorType: 'SYSTEM',
  action: 'AUTH_LOGIN_FAILURE',
  outcome: 'FAILURE',
  details: { reason: 'BAD_CREDENTIALS' },
  requestId: 'schedule-fixture',
} as const;
const globalForDb = globalThis as typeof globalThis & { __securedeskDb?: AppDb };

describe('scheduled verification with disposable database and alert file', () => {
  let tmp: string;
  let filename: string;
  let alertFile: string;
  let db: AppDb;
  const scheduled: ReturnType<typeof verifyIfDue>[] = [];
  const settle = async () => {
    await Promise.all(scheduled.splice(0));
    await flushPendingAlerts();
  };

  const actions = async () => await db.select().from(auditLog).orderBy(auditLog.seq);
  const detections = async () =>
    (await actions()).filter(({ action }) => action === 'AUDIT_TAMPER_DETECTED');
  const events = async () =>
    await db.select().from(securityEvents).where(eq(securityEvents.type, 'DETECTION_ALERT'));
  const lines = () =>
    readFileSync(alertFile, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'securedesk-audit-schedule-'));
    filename = join(tmp, 'audit.sqlite');
    alertFile = join(tmp, 'alerts', 'security-alerts.jsonl');
    vi.stubEnv('ALERT_FILE_PATH', alertFile);
    vi.stubEnv('ALERT_WEBHOOK_URL', '');
    vi.stubEnv('TEST_DATABASE_PATH', filename);
    time.set('2026-11-26T10:00:00.000Z');
    time.install();
    db = await createDb(filename);
    globalForDb.__securedeskDb = await createDb(filename, (database) => {
      scheduled.push(verifyIfDue(database));
    });
  });

  afterEach(async () => {
    await flushPendingAlerts();
    await globalForDb.__securedeskDb?.$client.end();
    delete globalForDb.__securedeskDb;
    await db.$client.end();
    clearAlertDispatchers();
    time.uninstall();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('runs once per hour, remembers the latest check after reopening, and records only a verification', async () => {
    await appendAuditEntry(db, input);
    const [first, duplicate] = await Promise.all([verifyIfDue(db), verifyIfDue(db)]);
    expect(first).toMatchObject({ status: 'INTACT', checkedEntries: 1 });
    expect(duplicate).toBeUndefined();
    expect((await actions()).map(({ action }) => action)).toEqual([
      'AUTH_LOGIN_FAILURE',
      'AUDIT_LOG_VERIFIED',
    ]);
    expect((await actions())[1]).toMatchObject({ actorType: 'SYSTEM', outcome: 'SUCCESS' });
    expect(await events()).toEqual([]);

    time.advance(HOUR - 1);
    const restarted = await createDb(filename);
    try {
      expect(await verifyIfDue(restarted)).toBeUndefined();
      time.advance(1);
      expect(await verifyIfDue(restarted)).toMatchObject({ status: 'INTACT', checkedEntries: 2 });
      expect(await verifyIfDue(db)).toBeUndefined();
    } finally {
      await restarted.$client.end();
    }
    expect((await actions()).filter(({ action }) => action === 'AUDIT_LOG_VERIFIED')).toHaveLength(
      2,
    );
  });

  it('schedules on the application write path after a commit and ignores a rollback', async () => {
    vi.stubEnv('AUDIT_VERIFY_INTERVAL_MINUTES', '2');
    await expect(
      (async () =>
        await applicationDb.transaction(async (tx) => {
          await appendAuditEntry(tx, input);
          throw new Error('roll back');
        }))(),
    ).rejects.toThrow('roll back');
    await settle();
    expect(await actions()).toEqual([]);

    await appendAuditEntry(applicationDb, input);
    expect(await actions()).toHaveLength(1);
    await settle();
    expect((await actions()).map(({ action }) => action)).toEqual([
      'AUTH_LOGIN_FAILURE',
      'AUDIT_LOG_VERIFIED',
    ]);
    time.advance(120_000 - 1);
    await appendAuditEntry(applicationDb, input);
    await settle();
    expect(await actions()).toHaveLength(3);
    time.advance(1);
    await appendAuditEntry(applicationDb, input);
    await settle();
    expect(await actions()).toHaveLength(5);
  });

  it('SEC-87 records each finding, sends one private CRITICAL alert per signature and admits a distinct finding', async () => {
    const first = await appendAuditEntry(db, input);
    const second = await appendAuditEntry(db, input);
    await verifyIfDue(db);
    await db.$client.query('ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_update_or_delete');
    await db.$client.query('UPDATE audit_log SET description = $1 WHERE seq = $2', [
      'Modified fixture',
      second.seq,
    ]);

    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    vi.stubEnv('ALERT_WEBHOOK_URL', 'https://alerts.example.invalid/fixture');
    vi.stubEnv('AUDIT_VERIFY_INTERVAL_MINUTES', '1');
    time.advance(HOUR);
    await appendAuditEntry(applicationDb, input);
    await settle();
    await flushPendingAlerts();

    const [detection] = await detections();
    expect(
      (await actions()).filter(({ action }) => action === 'AUDIT_LOG_VERIFIED').at(-1),
    ).toMatchObject({
      actorType: 'SYSTEM',
      outcome: 'FAILURE',
    });
    expect(detection).toMatchObject({ outcome: 'FAILURE', actorType: 'SYSTEM' });
    expect(JSON.parse(detection!.details)).toEqual({
      firstProblem: { seq: second.seq, id: second.id, kind: 'HASH_MISMATCH' },
    });
    const [line] = lines();
    const [event] = await events();
    const alert = (await actions()).find(({ action }) => action === 'ALERT_RAISED');
    expect(line).toEqual({
      alertId: event!.id,
      ruleId: 'AUDIT_TAMPER',
      severity: 'CRITICAL',
      subject: null,
      count: 1,
      windowMinutes: 0,
      time: time.now().toISOString(),
      auditSeq: detection!.seq,
    });
    expect(event).toMatchObject({ severity: 'CRITICAL', alertStatus: 'SENT' });
    expect(JSON.parse(alert!.details)).toMatchObject({ alertId: event!.id });
    expect(statSync(alertFile).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(alertFile)).mode & 0o777).toBe(0o700);
    expect(fetch).toHaveBeenCalledTimes(1);

    time.advance(60_000);
    const reopened = await createDb(filename);
    try {
      expect(await verifyIfDue(reopened)).toMatchObject({ status: 'TAMPERED' });
    } finally {
      await reopened.$client.end();
    }
    expect(await detections()).toHaveLength(2);
    expect(lines()).toHaveLength(1);
    expect(await events()).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(1);

    await db.$client.query('UPDATE audit_log SET description = $1 WHERE seq = $2', [
      'Modified an earlier fixture',
      first.seq,
    ]);
    time.advance(60_000);
    expect(await verifyIfDue(db)).toMatchObject({
      status: 'TAMPERED',
      firstProblem: { seq: first.seq, kind: 'HASH_MISMATCH' },
    });
    await flushPendingAlerts();
    expect(await detections()).toHaveLength(3);
    expect(lines()).toHaveLength(2);
    expect(await events()).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('retains the finding when delivery fails and leaves a conflicting file untouched', async () => {
    const row = await appendAuditEntry(db, input);
    await db.$client.query('ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_update_or_delete');
    await db.$client.query('UPDATE audit_log SET description = $1 WHERE seq = $2', [
      'Modified',
      row.seq,
    ]);
    mkdirSync(dirname(alertFile), { mode: 0o700 });
    const original = 'existing file';
    writeFileSync(alertFile, original, { mode: 0o644 });
    expect(await verifyIfDue(db)).toMatchObject({ status: 'TAMPERED' });
    await flushPendingAlerts();
    expect(await detections()).toHaveLength(1);
    expect((await events())[0]).toMatchObject({ severity: 'CRITICAL', alertStatus: 'FAILED' });
    expect(readFileSync(alertFile, 'utf8')).toBe(original);
    expect(
      (await db.$client.query('SELECT count(*)::int AS count FROM audit_log')).rows[0]?.count,
    ).toBeGreaterThan(0);
  });

  it('delivers an alert even when the anchor itself is invalid', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    await appendAuditEntry(db, input);
    const anchor = auditAnchorPath(filename)!;
    rmSync(anchor);
    symlinkSync(join(tmp, 'missing'), anchor);
    expect(await verifyIfDue(db)).toMatchObject({
      status: 'TAMPERED',
      firstProblem: { kind: 'HEAD_MISMATCH' },
    });
    await flushPendingAlerts();
    expect(lines()).toHaveLength(1);
    expect((await events())[0]?.alertStatus).toBe('SENT');
  });

  it('keeps a shared alert id and escapes control characters in dispatch details', async () => {
    const row = await appendAuditEntry(db, input);
    const alert = await db.transaction(
      async (tx) =>
        await stageDetectionAlert(db, tx, systemAudit(), {
          ruleId: 'FIXTURE',
          severity: 'WARNING',
          subject: 'Subject\nline',
          count: 1,
          windowMinutes: 5,
          auditSeq: row.seq,
        }),
    );
    await alert.afterCommit(db);
    await flushPendingAlerts();
    expect(lines()).toMatchObject([
      { alertId: alert.id, severity: 'WARNING', subject: 'Subject\\u000aline' },
    ]);
    expect(await events()).toMatchObject([
      { id: alert.id, severity: 'WARNING', alertStatus: 'SENT' },
    ]);
  });

  it('preserves a tail-truncation signature after the verifier appends its own rows', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    await appendAuditEntry(db, input);
    await verifyIfDue(db);
    await db.$client.query('ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_update_or_delete');
    await db.$client.query('DELETE FROM audit_log WHERE seq = $1', [2]);
    time.advance(HOUR);
    const finding = { seq: 2, id: null, kind: 'HEAD_MISMATCH' };
    expect(await verifyIfDue(db)).toMatchObject({ status: 'TAMPERED', firstProblem: finding });
    await flushPendingAlerts();
    time.advance(HOUR);
    expect(await verifyIfDue(db)).toMatchObject({ status: 'TAMPERED', firstProblem: finding });
    expect(lines()).toHaveLength(1);
    expect(await events()).toHaveLength(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('audit.anchor.write_failed'));
  });

  it('rolls back the verification and all alert rows if the security event insert fails', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    await appendAuditEntry(db, input);
    await db.$client.query('ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_update_or_delete');
    await db.$client.query('UPDATE audit_log SET description = $1', ['Modified fixture']);
    await db.$client
      .query(`CREATE FUNCTION fixture_reject_detection() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture'; END; $$;
      CREATE TRIGGER fixture_reject_detection BEFORE INSERT ON security_events
      FOR EACH ROW WHEN (NEW.type = 'DETECTION_ALERT') EXECUTE FUNCTION fixture_reject_detection()`);
    expect(await verifyIfDue(db)).toBeUndefined();
    expect(await actions()).toHaveLength(1);
    expect(await events()).toHaveLength(0);
    expect(() => statSync(alertFile)).toThrow(/ENOENT/);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('audit.verification.schedule_failed'));
  });

  it('logs a background recording failure without changing the triggering write', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    await appendAuditEntry(db, input);
    await db.$client
      .query(`CREATE FUNCTION fixture_reject_verification() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture'; END; $$;
      CREATE TRIGGER fixture_reject_verification BEFORE INSERT ON audit_log
      FOR EACH ROW WHEN (NEW.action = 'AUDIT_LOG_VERIFIED') EXECUTE FUNCTION fixture_reject_verification()`);
    expect(await verifyIfDue(db)).toBeUndefined();
    expect(await actions()).toHaveLength(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('audit.verification.schedule_failed'));
  });

  it('can retry on the next write when a manual verification is already running', async () => {
    for (let i = 0; i < 4; i++) await appendAuditEntry(db, input);
    const scheduledConnection = await createDb(filename);
    // Keep the manual verifier waiting for its own pool while the scheduler reads
    // through a separate pool connected to the same database.
    const blockers = await Promise.all(
      Array.from({ length: db.$client.options.max }, () => db.$client.connect()),
    );
    const manual = verifyAuditChain(db, { batchSize: 1 });
    try {
      expect(await verifyIfDue(scheduledConnection)).toBeUndefined();
    } finally {
      blockers.forEach((client) => client.release());
      await manual;
      await scheduledConnection.$client.end();
    }
    expect(await verifyIfDue(db)).toMatchObject({ status: 'INTACT', checkedEntries: 4 });
  });

  it('refuses an invalid interval or a served alert path', async () => {
    vi.stubEnv('AUDIT_VERIFY_INTERVAL_MINUTES', '0');
    expect(() => auditVerifyIntervalMs()).toThrow(/positive integer/);
    const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    expect(await verifyIfDue(db)).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    vi.stubEnv('ALERT_FILE_PATH', join(tmp, 'public', 'alert.jsonl'));
    expect(() => assertAlertFileConfig()).toThrow(/outside public and frontend/);
    vi.stubEnv('ALERT_FILE_PATH', alertFile);
    mkdirSync(dirname(alertFile), { mode: 0o700 });
    chmodSync(dirname(alertFile), 0o755);
    expect(() => assertAlertFileConfig()).not.toThrow();
  });
});
