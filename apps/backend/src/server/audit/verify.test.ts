import { createTestDb as createDb } from '../../../../../tests/helpers/postgres';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMigratedDb } from '../db/__fixtures__/test-db';
import { type AppDb } from '../db/connection';
import { auditLog } from '../db/schema';
import { assertAuditAnchorConfig, auditAnchorPath, readAuditAnchor } from './anchor';
import { appendAuditEntry } from './append';
import { canonicalize, computeEntryHash, GENESIS_HASH } from './chain';
import { verifyAuditChain } from './verify';

const entry = {
  actorType: 'SYSTEM',
  action: 'AUTH_LOGIN_FAILURE',
  outcome: 'FAILURE',
  details: { reason: 'BAD_CREDENTIALS' },
  requestId: 'verification-fixture',
} as const;
const time = { now: () => new Date('2026-11-26T09:15:00.123Z') };

describe('audit verification with a disposable database and anchor', () => {
  let folder: string;
  let db: AppDb;
  let anchor: string;

  async function append() {
    return await appendAuditEntry(db, entry, time);
  }

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'securedesk-audit-verify-'));
    anchor = join(folder, 'evidence', 'head-anchor.json');
    vi.stubEnv('AUDIT_ANCHOR_PATH', anchor);
    db = await createDb(join(folder, 'audit.sqlite'));
  });

  afterEach(async () => {
    await db.$client.end();
    rmSync(folder, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('SEC-82 reports the correct counts and head for empty and intact logs', async () => {
    await expect(verifyAuditChain(db)).resolves.toMatchObject({
      status: 'INTACT',
      checkedEntries: 0,
      headSeq: null,
      headHash: null,
      warnings: [],
    });
    await append();
    const head = await append();
    await expect(verifyAuditChain(db, { batchSize: 1 })).resolves.toMatchObject({
      status: 'INTACT',
      checkedEntries: 2,
      headSeq: head.seq,
      headHash: head.entryHash,
      durationMs: expect.any(Number),
      warnings: [],
    });
  });

  it('SEC-83 locates a changed field', async () => {
    const row = await append();
    await append();
    await db.$client.query('ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_update_or_delete');
    await db.$client.query('UPDATE audit_log SET description = $1 WHERE seq = $2', [
      'Changed',
      row.seq,
    ]);
    await expect(verifyAuditChain(db)).resolves.toMatchObject({
      status: 'TAMPERED',
      checkedEntries: 2,
      firstProblem: { seq: row.seq, id: row.id, kind: 'HASH_MISMATCH' },
    });
  });

  it('SEC-84 identifies the first entry after a missing middle row', async () => {
    await append();
    const middle = await append();
    const last = await append();
    await db.$client.query('ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_update_or_delete');
    await db.$client.query('DELETE FROM audit_log WHERE seq = $1', [middle.seq]);
    await expect(verifyAuditChain(db)).resolves.toMatchObject({
      status: 'TAMPERED',
      checkedEntries: 2,
      firstProblem: { seq: last.seq, id: last.id, kind: 'SEQUENCE_GAP' },
    });
  });

  it('detects malformed hashes, a wrong genesis and a broken predecessor in order', async () => {
    for (let n = 0; n < 3; n++) await append();
    await db.$client.query('ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_update_or_delete');
    const changePrevious = (hash: string, seq: number) =>
      db.$client.query('UPDATE audit_log SET prev_hash = $1 WHERE seq = $2', [hash, seq]);
    await changePrevious('1'.repeat(64), 1);
    await changePrevious('2'.repeat(64), 2);
    await changePrevious('z'.repeat(64), 3);
    const result = await verifyAuditChain(db);
    expect(result).toMatchObject({
      status: 'TAMPERED',
      problems: [
        { seq: 1, kind: 'GENESIS_MISMATCH' },
        { seq: 2, kind: 'CHAIN_BROKEN' },
        { seq: 3, kind: 'MALFORMED_ROW' },
      ],
    });
  });

  it('bounds the problems list and retains the first problem and a head mismatch', async () => {
    for (let n = 0; n < 23; n++) await append();
    await db.$client.query('ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_update_or_delete');
    await db.$client.query('UPDATE audit_log SET description = $1', ['Changed']);
    writeFileSync(anchor, 'invalid anchor');
    const result = await verifyAuditChain(db, { batchSize: 3 });
    expect(result).toMatchObject({
      status: 'TAMPERED',
      checkedEntries: 23,
      firstProblem: { seq: 1, kind: 'HASH_MISMATCH' },
    });
    if (result.status !== 'TAMPERED') throw new Error('Expected tampering');
    expect(result.problems).toHaveLength(20);
    expect(result.problems.at(-1)).toMatchObject({ kind: 'HEAD_MISMATCH' });
  });

  it('refuses concurrent work and verifies the head selected at the start', async () => {
    const otherConnection = await createDb(join(folder, 'audit.sqlite'));
    try {
      await append();
      const head = await append();
      const running = verifyAuditChain(db, { batchSize: 1 });
      await expect(verifyAuditChain(otherConnection)).rejects.toMatchObject({
        status: 409,
        code: 'VERIFICATION_IN_PROGRESS',
      });
      await append();
      await expect(running).resolves.toMatchObject({
        status: 'INTACT',
        headSeq: head.seq,
        checkedEntries: 2,
        warnings: [],
      });
      await expect(verifyAuditChain(db)).resolves.toMatchObject({ checkedEntries: 3 });
      await expect(verifyAuditChain(db, { batchSize: 0 })).rejects.toThrow(RangeError);
    } finally {
      await otherConnection.$client.end();
    }
  });

  it('SEC-85 detects tail truncation and preserves the anchor after another append', async () => {
    await append();
    await append();
    const last = await append();
    const before = readFileSync(anchor, 'utf8');
    await db.$client.query('ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_update_or_delete');
    await db.$client.query('DELETE FROM audit_log WHERE seq >= $1', [2]);
    await expect(verifyAuditChain(db)).resolves.toMatchObject({
      status: 'TAMPERED',
      headSeq: 1,
      checkedEntries: 1,
      firstProblem: { seq: last.seq, id: null, kind: 'HEAD_MISMATCH' },
    });
    const warning = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    await append();
    expect(readFileSync(anchor, 'utf8')).toBe(before);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('audit.anchor.write_failed'));
  });

  it('SEC-86 detects a modified synthetic chain even when its row hashes agree', async () => {
    await append();
    const last = await append();
    const rows = await db.select().from(auditLog).orderBy(auditLog.seq);
    await db.$client.query('ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_update_or_delete');
    let previous = GENESIS_HASH;
    for (const row of rows) {
      row.description = row.seq === 1 ? 'Changed fixture' : row.description;
      const hash = computeEntryHash(previous, canonicalize(row));
      await db.$client.query(
        'UPDATE audit_log SET description = $1, prev_hash = $2, entry_hash = $3 WHERE seq = $4',
        [row.description, previous, hash, row.seq],
      );
      previous = hash;
    }
    await expect(verifyAuditChain(db)).resolves.toMatchObject({
      status: 'TAMPERED',
      headHash: previous,
      firstProblem: { seq: last.seq, id: last.id, kind: 'HEAD_MISMATCH' },
      problems: [{ seq: last.seq, id: last.id, kind: 'HEAD_MISMATCH' }],
    });
  });

  it('accepts an older matching anchor and reports a missing anchor as a warning', async () => {
    await append();
    const older = readFileSync(anchor);
    await append();
    writeFileSync(anchor, older);
    await expect(verifyAuditChain(db)).resolves.toMatchObject({
      status: 'INTACT',
      checkedEntries: 2,
      warnings: [],
    });
    rmSync(anchor);
    await expect(verifyAuditChain(db)).resolves.toMatchObject({
      status: 'INTACT',
      checkedEntries: 2,
      warnings: ['ANCHOR_MISSING'],
    });
  });

  it('writes private head metadata only, and only after the outer transaction commits', async () => {
    await expect(
      (async () =>
        await db.transaction(async (tx) => {
          await appendAuditEntry(tx, entry, time);
          expect(readAuditAnchor(join(folder, 'audit.sqlite'))).toEqual({ status: 'MISSING' });
          throw new Error('outer rollback');
        }))(),
    ).rejects.toThrow('outer rollback');
    expect(readAuditAnchor(join(folder, 'audit.sqlite'))).toEqual({ status: 'MISSING' });
    const row = await db.transaction(
      async (tx) =>
        await tx.transaction(async (nested) => {
          const saved = await appendAuditEntry(nested, entry, time);
          expect(readAuditAnchor(join(folder, 'audit.sqlite'))).toEqual({ status: 'MISSING' });
          return saved;
        }),
    );
    expect(JSON.parse(readFileSync(anchor, 'utf8'))).toEqual({
      seq: row.seq,
      hash: row.entryHash,
      writtenAt: expect.stringMatching(/\.\d{3}Z$/),
    });
    expect(statSync(anchor).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(anchor)).mode & 0o777).toBe(0o700);
    await db.transaction(async (tx) => {
      await expect(
        (async () =>
          await tx.transaction(async (nested) => {
            await appendAuditEntry(nested, entry, time);
            throw new Error('savepoint rollback');
          }))(),
      ).rejects.toThrow('savepoint rollback');
    });
    expect(readAuditAnchor(join(folder, 'audit.sqlite'))).toMatchObject({
      status: 'PRESENT',
      anchor: { seq: row.seq, hash: row.entryHash },
    });
    expect(await db.select().from(auditLog)).toHaveLength(1);
  });

  it('refuses served paths, symlinks, the database itself and an insecure directory', async () => {
    for (const directory of ['public', 'frontend']) {
      vi.stubEnv('AUDIT_ANCHOR_PATH', join(folder, directory, 'head-anchor.json'));
      expect(assertAuditAnchorConfig).toThrow(/outside public and frontend/);
    }
    vi.stubEnv('AUDIT_ANCHOR_PATH', join(folder, 'audit.sqlite'));
    expect(() => auditAnchorPath(join(folder, 'audit.sqlite'))).toThrow(
      /separate from the database/,
    );
    expect(readAuditAnchor(join(folder, 'audit.sqlite'))).toEqual({ status: 'INVALID' });
    vi.stubEnv('AUDIT_ANCHOR_PATH', anchor);
    await append();
    const alias = join(folder, 'link.json');
    symlinkSync(anchor, alias);
    vi.stubEnv('AUDIT_ANCHOR_PATH', alias);
    expect(assertAuditAnchorConfig).toThrow(/regular file/);
    chmodSync(dirname(anchor), 0o755);
    const warning = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.stubEnv('AUDIT_ANCHOR_PATH', anchor);
    await append();
    expect(readAuditAnchor(join(folder, 'audit.sqlite'))).toMatchObject({
      status: 'PRESENT',
      anchor: { seq: 1 },
    });
    expect(warning).toHaveBeenCalled();
  });
});

it('verifies 100,000 entries within 10 seconds and yields within 50 ms', async () => {
  const db = await createMigratedDb();
  try {
    const { details, entryHash, ...sample } = await appendAuditEntry(db, entry, time);
    let hash = entryHash;
    let batch: { seq: number; id: string; prev_hash: string; entry_hash: string }[] = [];
    for (let seq = 2; seq <= 100_000; seq++) {
      const row = {
        ...sample,
        seq,
        id: '00000000-0000-4000-8000-' + seq.toString(16).padStart(12, '0'),
        details,
      };
      const next = computeEntryHash(hash, canonicalize(row));
      batch.push({ seq, id: row.id, prev_hash: hash, entry_hash: next });
      hash = next;
      if (batch.length === 5000 || seq === 100_000) {
        await db.$client.query(
          `INSERT INTO audit_log
            (seq, id, occurred_at, actor_type, actor_user_id, actor_login, subject_login,
             subject_ref, ip, action, description, outcome, details, request_id, prev_hash, entry_hash)
           OVERRIDING SYSTEM VALUE
           SELECT batch.seq, batch.id, first.occurred_at, first.actor_type, first.actor_user_id,
             first.actor_login, first.subject_login, first.subject_ref, first.ip, first.action,
             first.description, first.outcome, first.details, first.request_id,
             batch.prev_hash, batch.entry_hash
           FROM jsonb_to_recordset($1::jsonb) AS batch(seq bigint, id uuid, prev_hash text, entry_hash text)
           CROSS JOIN audit_log AS first
           WHERE first.seq = 1`,
          [JSON.stringify(batch)],
        );
        batch = [];
      }
    }

    let lastYield = performance.now();
    let cpuAtYield = process.threadCpuUsage();
    let longestInterval = 0;
    let longestCpuSlice = 0;
    let done = false;
    const verification = verifyAuditChain(db).finally(() => {
      done = true;
    });
    while (!done) {
      await setTimeout(1);
      const now = performance.now();
      const cpu = process.threadCpuUsage(cpuAtYield);
      longestCpuSlice = Math.max(longestCpuSlice, (cpu.user + cpu.system) / 1000);
      longestInterval = Math.max(longestInterval, now - lastYield);
      lastYield = now;
      cpuAtYield = process.threadCpuUsage();
    }
    const result = await verification;
    expect(result).toMatchObject({ status: 'INTACT', checkedEntries: 100_000, headHash: hash });
    console.info(
      `Audit verification: ${result.durationMs} ms, longest interval ${longestInterval.toFixed(1)} ms wall and ${longestCpuSlice.toFixed(1)} ms CPU`,
    );
    expect(result.durationMs).toBeLessThan(10_000);
    // Parallel test workers can deschedule this thread between two callbacks.
    expect(longestCpuSlice).toBeLessThanOrEqual(50);
  } finally {
    await db.$client.end();
  }
}, 45_000);
