import { randomUUID } from 'node:crypto';
import { desc } from 'drizzle-orm';
import {
  markAuditAppended,
  transactionAnchorFile,
  type AppDb,
  type AppTransaction,
} from '../db/connection';
import { auditLog, type AuditLogRow } from '../db/schema';
import { clock, type Clock } from '../time/clock';
import { readAnchor } from './anchor';
import { canonicalDetails, canonicalize, computeEntryHash, GENESIS_HASH } from './chain';
import { validateAuditEvent } from './events';
import { sanitizeForLog } from './sanitize';

export interface AuditEntryInput {
  action: string;
  outcome: AuditLogRow['outcome'];
  details: unknown;
  actorType: AuditLogRow['actorType'];
  actorUserId?: string | null;
  actorLogin?: string | null;
  subjectLogin?: string | null;
  subjectRef?: string | null;
  ip?: string | null;
  requestId: string;
}

function safeText(value: string | null | undefined, limit: number): string | null {
  return value == null ? null : sanitizeForLog(value, limit);
}

export async function appendAuditEntry(
  db: AppDb | AppTransaction,
  input: AuditEntryInput,
  time: Clock = clock,
): Promise<AuditLogRow> {
  const { description, details } = validateAuditEvent(input.action, input.outcome, input.details);

  // The outer transaction holds the application write lock until commit. A
  // nested transaction uses a savepoint so an audit error can roll back independently.
  return await db.transaction(async (tx) => {
    const head = (
      await tx
        .select({ seq: auditLog.seq, entryHash: auditLog.entryHash })
        .from(auditLog)
        .orderBy(desc(auditLog.seq))
        .limit(1)
    )[0];
    // Keep the sequence of a missing anchored row reserved so future writes preserve the gap.
    const anchor = readAnchor(transactionAnchorFile(tx));
    const anchoredSeq = anchor.status === 'PRESENT' ? anchor.anchor.seq : 0;
    const seq = Math.max(head?.seq ?? 0, anchoredSeq) + 1;
    const content = {
      seq,
      id: randomUUID(),
      occurredAt: time.now().toISOString(),
      actorType: input.actorType,
      actorUserId: input.actorUserId ?? null,
      actorLogin: safeText(input.actorLogin, 384),
      subjectLogin: safeText(input.subjectLogin, 384),
      subjectRef: safeText(input.subjectRef, 20),
      ip: safeText(input.ip, 64),
      action: input.action,
      description,
      outcome: input.outcome,
      details: canonicalDetails(details),
      requestId: sanitizeForLog(input.requestId, 128),
    };
    const prevHash = head?.entryHash ?? GENESIS_HASH;
    const row = {
      ...content,
      prevHash,
      entryHash: computeEntryHash(prevHash, canonicalize(content)),
    };
    await tx.insert(auditLog).overridingSystemValue().values(row);
    markAuditAppended(tx, row);
    return row;
  });
}
