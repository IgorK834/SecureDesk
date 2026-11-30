import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import {
  canonicalDetails,
  canonicalize,
  computeEntryHash,
  GENESIS_HASH,
} from '../../src/server/audit/chain';
import { inspectAuditRow } from '../../src/server/audit/verify';
import { resolveDbPath } from '../../src/server/db/config';
import type { AuditLogRow } from '../../src/server/db/schema';

function demoSource(env: NodeJS.ProcessEnv): string {
  if (env.NODE_ENV === 'production')
    throw new Error('The audit demo is unavailable in production.');
  const filename = resolveDbPath(env, 'E2E_DATABASE_PATH');
  const source = statSync(filename, { throwIfNoEntry: false });
  if (!source?.isFile()) throw new Error('E2E_DATABASE_PATH must name an existing SQLite file.');
  for (const variable of ['DATABASE_PATH', 'TEST_DATABASE_PATH'] as const) {
    const configured = env[variable]?.trim();
    if (!configured) continue;
    const other = statSync(path.resolve(configured), { throwIfNoEntry: false });
    if (other?.dev === source.dev && other.ino === source.ino) {
      throw new Error('E2E_DATABASE_PATH must not alias ' + variable + '.');
    }
  }
  return filename;
}

type Output = (line: string) => void;
const appendOnly = 'audit_log is append-only';

function makeSample(seq: number, prevHash: string, alternate = false): AuditLogRow {
  const content = {
    seq,
    id: randomUUID(),
    occurredAt: new Date().toISOString(),
    actorType: 'SYSTEM' as const,
    actorUserId: null,
    actorLogin: null,
    subjectLogin: null,
    subjectRef: null,
    ip: null,
    action: 'AUTH_LOGIN_FAILURE',
    outcome: 'FAILURE' as const,
    description: 'Sign-in refused.',
    details: canonicalDetails({ reason: alternate ? 'ACCOUNT_LOCKED' : 'BAD_CREDENTIALS' }),
    requestId: 'audit-demo-' + seq,
  };
  return { ...content, prevHash, entryHash: computeEntryHash(prevHash, canonicalize(content)) };
}

function demonstrateTriggers(db: Database.Database, print: Output): void {
  const { seq: head, entry_hash: hash } = db
    .prepare<[], { seq: number; entry_hash: string }>(
      'SELECT seq, entry_hash FROM audit_log ORDER BY seq DESC LIMIT 1',
    )
    .get() ?? { seq: 0, entry_hash: GENESIS_HASH };
  const row = makeSample(head + 1, hash);
  db.prepare(
    `INSERT INTO audit_log
    (seq,id,occurred_at,actor_type,action,description,outcome,details,request_id,prev_hash,entry_hash)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    row.seq,
    row.id,
    row.occurredAt,
    row.actorType,
    row.action,
    row.description,
    row.outcome,
    row.details,
    row.requestId,
    row.prevHash,
    row.entryHash,
  );
  for (const [name, statement] of [
    ['UPDATE', 'UPDATE audit_log SET description = description WHERE seq = ?'],
    ['DELETE', 'DELETE FROM audit_log WHERE seq = ?'],
  ] as const) {
    try {
      db.prepare(statement).run(row.seq);
    } catch (error) {
      if (error instanceof Error && error.message === appendOnly) {
        print(name + ' blocked: ' + appendOnly);
        continue;
      }
      throw error;
    }
    throw new Error(
      name + ' succeeded on the E2E backup. Check that its audit triggers are installed.',
    );
  }
}

function samples(alternate = false): AuditLogRow[] {
  const rows: AuditLogRow[] = [];
  for (let seq = 1; seq <= 3; seq++) {
    rows.push(makeSample(seq, rows.at(-1)?.entryHash ?? GENESIS_HASH, alternate && seq === 1));
  }
  return rows;
}

function printVerification(
  print: Output,
  label: string,
  rows: AuditLogRow[],
  anchor?: AuditLogRow,
) {
  let seq = 0;
  let hash = GENESIS_HASH;
  let anchored = !anchor;
  for (const row of rows) {
    const problem = inspectAuditRow(row, seq, hash);
    if (problem) {
      print(label + ': TAMPERED seq=' + row.seq + ' ' + problem);
      return;
    }
    seq = row.seq;
    hash = row.entryHash;
    if (anchor?.seq === seq) anchored = anchor.entryHash === hash;
  }
  if (!anchored) print(label + ': TAMPERED seq=' + anchor?.seq + ' HEAD_MISMATCH');
  else print(label + ': INTACT checked=' + rows.length + (anchor ? '' : ' HEAD_ANCHOR_MISSING'));
}

export async function runAuditTamperDemo(env: NodeJS.ProcessEnv, print: Output): Promise<void> {
  const source = demoSource(env);
  const scratch = mkdtempSync(path.join(tmpdir(), 'securedesk-audit-demo-'));
  try {
    const copy = path.join(scratch, 'e2e-backup.sqlite');
    const reader = new Database(source, { readonly: true, fileMustExist: true });
    try {
      await reader.backup(copy);
      chmodSync(copy, 0o600);
    } finally {
      reader.close();
    }
    const db = new Database(copy);
    try {
      demonstrateTriggers(db, print);
    } finally {
      db.close();
    }

    const rows = samples();
    const anchor = rows.at(-1)!;
    const changed = rows.map((row) =>
      row.seq === 2 ? { ...row, description: 'Synthetic edit' } : row,
    );
    printVerification(print, '1 Changed field before', rows, anchor);
    printVerification(print, '1 Changed field after', changed, anchor);
    printVerification(print, '2 Middle entry before', rows, anchor);
    printVerification(
      print,
      '2 Middle entry after',
      rows.filter((row) => row.seq !== 2),
      anchor,
    );
    printVerification(print, '3 Tail before', rows, anchor);
    printVerification(print, '3 Tail after, chain only', rows.slice(0, -1));
    printVerification(print, '3 Tail after, original anchor', rows.slice(0, -1), anchor);
    const alternate = samples(true);
    printVerification(print, '4 Alternate synthetic history before', rows, anchor);
    printVerification(print, '4 Alternate history after, chain only', alternate);
    printVerification(print, '4 Alternate history after, original anchor', alternate, anchor);
    printVerification(
      print,
      '4 Alternate history after, paired local anchor',
      alternate,
      alternate.at(-1),
    );
    print(
      'An off-host copy of the original anchor can distinguish the two internally valid histories.',
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
