import { and, eq, gt, isNotNull, isNull } from 'drizzle-orm';
import { systemAudit } from '../audit/context';
import { subjectFor, type AuditSubject } from '../audit/subject';
import { revokeAllForUser } from '../auth/session-service';
import type { AppDb, AppTransaction } from '../db/connection';
import { type LoginAttemptKind, loginAttempts, users } from '../db/schema';
import { recordAggregated, recordSecurityEvent, recordSecurityEventOncePerBucket } from './events';

export const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
export const ACCOUNT_LOCK_WINDOW_MS = ATTEMPT_WINDOW_MS;

interface ActiveAttempt {
  id: string;
  sequence: number;
  loginNormalized: string | null;
  kind: LoginAttemptKind;
  outcome: string;
  occurredAt: Date;
  ipKey: string;
}

type AttemptReader = Pick<AppDb, 'select'> | AppTransaction;

async function selectedAttempts(db: AttemptReader, condition: ReturnType<typeof eq>, now: Date) {
  const cutoff = new Date(now.getTime() - ATTEMPT_WINDOW_MS);
  return await db
    .select({
      id: loginAttempts.id,
      sequence: loginAttempts.sequence,
      loginNormalized: loginAttempts.loginNormalized,
      kind: loginAttempts.kind,
      outcome: loginAttempts.outcome,
      occurredAt: loginAttempts.occurredAt,
      ipKey: loginAttempts.ipKey,
    })
    .from(loginAttempts)
    .where(and(condition, gt(loginAttempts.occurredAt, cutoff)))
    .orderBy(loginAttempts.sequence);
}

const rowsForLogin = async (db: AttemptReader, loginNormalized: string, now: Date) =>
  await selectedAttempts(db, eq(loginAttempts.loginNormalized, loginNormalized), now);

const rowsForIp = async (db: AttemptReader, ipKey: string, now: Date) =>
  await selectedAttempts(db, eq(loginAttempts.ipKey, ipKey), now);

function afterLastKindReset(rows: ActiveAttempt[], kind: 'CREDENTIAL' | 'PASSWORD_CHANGE') {
  let resetSequence = 0;
  for (const row of rows) {
    const successful = row.kind === kind && row.outcome === 'SUCCESS';
    const accountCleared =
      kind === 'CREDENTIAL' && row.kind === 'MARKER' && row.outcome === 'CLEARED';
    if (successful || accountCleared) resetSequence = row.sequence;
  }
  return rows.filter((row) => row.sequence > resetSequence && row.kind === kind);
}

function afterLastIpClear(rows: ActiveAttempt[]) {
  let resetSequence = 0;
  for (const row of rows) {
    if (row.kind === 'MARKER' && row.outcome === 'CLEARED' && row.loginNormalized === null) {
      resetSequence = row.sequence;
    }
  }
  return rows.filter((row) => row.sequence > resetSequence);
}

function active(rows: ActiveAttempt[]) {
  return rows.filter((row) => row.outcome === 'PENDING' || row.outcome === 'FAILED');
}

function lockedUntil(rows: ActiveAttempt[], limit: number): Date | undefined {
  const threshold = rows[limit - 1];
  return threshold ? new Date(threshold.occurredAt.getTime() + ATTEMPT_WINDOW_MS) : undefined;
}

export interface CredentialAttemptInput {
  loginNormalized: string;
  ipKey: string;
  now: Date;
  maxAttempts: number;
}

export type CredentialAttemptReservation =
  { status: 'reserved'; attemptId: string } | { status: 'locked'; lockedUntil: Date };

export interface ResolveAttemptContext {
  now: Date;
  maxAttempts: number;
  requestId: string;
  userAgent?: string | null;
  sprayingDistinctLoginThreshold?: number;
  audit?: { ip: string | null; subject: AuditSubject };
}

/** Current account lock, including pending reservations that already exhaust the budget. */
export async function accountLockedUntil(
  db: AttemptReader,
  loginNormalized: string,
  now: Date,
  maxAttempts: number,
): Promise<Date | undefined> {
  return lockedUntil(
    active(afterLastKindReset(await rowsForLogin(db, loginNormalized, now), 'CREDENTIAL')),
    maxAttempts,
  );
}

/** Atomically reserves one login credential verification. */
export async function reserveCredentialAttempt(
  db: AppDb,
  input: CredentialAttemptInput,
): Promise<CredentialAttemptReservation> {
  return await db.transaction(async (tx) => {
    const until = await accountLockedUntil(tx, input.loginNormalized, input.now, input.maxAttempts);
    if (until) return { status: 'locked' as const, lockedUntil: until };

    const [attempt] = await tx
      .insert(loginAttempts)
      .values({
        loginNormalized: input.loginNormalized,
        ipKey: input.ipKey,
        kind: 'CREDENTIAL',
        outcome: 'PENDING',
        occurredAt: input.now,
      })
      .returning({ id: loginAttempts.id });
    if (!attempt) throw new Error('credential-attempt reservation was not inserted');
    return { status: 'reserved' as const, attemptId: attempt.id };
  });
}

/** Resolves a reservation inside the caller's write transaction. */
export async function markCredentialAttempt(
  tx: AppTransaction,
  attemptId: string,
  outcome: 'FAILED' | 'SUCCESS',
  now: Date,
): Promise<void> {
  const { rowCount: changes } = await tx
    .update(loginAttempts)
    .set({ outcome, resolvedAt: now })
    .where(
      and(
        eq(loginAttempts.id, attemptId),
        eq(loginAttempts.kind, 'CREDENTIAL'),
        eq(loginAttempts.outcome, 'PENDING'),
        isNotNull(loginAttempts.loginNormalized),
      ),
    );
  if (changes !== 1)
    throw new Error('credential-attempt reservation is missing or already resolved');
}

/** Resolves one login reservation and emits account-lock and spraying transitions. */
export async function resolveAttempt(
  db: AppDb,
  attemptId: string,
  outcome: 'FAILED' | 'SUCCESS',
  ctx: ResolveAttemptContext,
): Promise<{ lockedUntil?: Date }> {
  const result = await db.transaction<{
    lockedUntil?: Date;
    accountTransitioned?: boolean;
    distinctLogins?: number;
    loginNormalized?: string;
    ipKey?: string;
  }>(async (tx) => {
    const attempt = (
      await tx.select().from(loginAttempts).where(eq(loginAttempts.id, attemptId))
    )[0];
    if (
      !attempt ||
      attempt.loginNormalized === null ||
      attempt.kind !== 'CREDENTIAL' ||
      attempt.outcome !== 'PENDING'
    ) {
      throw new Error('credential-attempt reservation is missing or already resolved');
    }

    await markCredentialAttempt(tx, attemptId, outcome, ctx.now);
    if (outcome === 'SUCCESS') return {};

    const failures = afterLastKindReset(
      await rowsForLogin(tx, attempt.loginNormalized, ctx.now),
      'CREDENTIAL',
    ).filter((row) => row.outcome === 'FAILED');
    const until = lockedUntil(failures, ctx.maxAttempts);
    const accountTransitioned = failures.length === ctx.maxAttempts;
    if (until && accountTransitioned) {
      const login = attempt.loginNormalized;
      const subject =
        ctx.audit?.subject ??
        subjectFor(
          login,
          Boolean(
            (
              await tx
                .select({ id: users.id })
                .from(users)
                .where(and(eq(users.loginNormalized, login), isNull(users.deletedAt)))
            )[0],
          ),
        );
      await systemAudit(ctx.requestId, ctx.audit?.ip).record(
        tx,
        {
          action: 'AUTH_ACCOUNT_LOCKED',
          outcome: 'SUCCESS',
          subject,
          details: { attempts: ctx.maxAttempts, lockedUntil: until.toISOString() },
        },
        'refusal',
      );
    }

    const ipFailures = afterLastIpClear(await rowsForIp(tx, attempt.ipKey, ctx.now)).filter(
      (row) => row.kind === 'CREDENTIAL' && row.outcome === 'FAILED',
    );
    const distinctLogins = new Set(
      ipFailures.flatMap((row) => (row.loginNormalized === null ? [] : [row.loginNormalized])),
    ).size;

    return {
      ...(until && { lockedUntil: until }),
      accountTransitioned,
      distinctLogins,
      loginNormalized: attempt.loginNormalized,
      ipKey: attempt.ipKey,
    };
  });

  if (result.lockedUntil && result.accountTransitioned) {
    await recordSecurityEvent(db, {
      type: 'ACCOUNT_LOCKED',
      requestId: ctx.requestId,
      ipKey: result.ipKey,
      userAgent: ctx.userAgent,
      loginNormalized: result.loginNormalized,
      details: { attempts: ctx.maxAttempts, lockedUntil: result.lockedUntil.toISOString() },
    });
  }

  const sprayingThreshold = ctx.sprayingDistinctLoginThreshold;
  if (sprayingThreshold !== undefined && (result.distinctLogins ?? 0) >= sprayingThreshold) {
    await recordSecurityEventOncePerBucket(db, {
      type: 'PASSWORD_SPRAYING_SUSPECTED',
      requestId: ctx.requestId,
      ipKey: result.ipKey,
      userAgent: ctx.userAgent,
      loginNormalized: result.loginNormalized,
      details: { distinctLogins: result.distinctLogins as number, threshold: sprayingThreshold },
    });
  }
  return result.lockedUntil ? { lockedUntil: result.lockedUntil } : {};
}

export interface IpBlockCheckInput {
  ipKey: string;
  now: Date;
  limit: number;
  requestId: string;
  userAgent?: string | null;
}

export interface IpBlock {
  ipKey: string;
  failedAttempts: number;
  lockedUntil: Date;
}

function ipBlockFromRows(ipKey: string, rows: ActiveAttempt[], limit: number): IpBlock | undefined {
  const failures = active(afterLastIpClear(rows));
  const until = lockedUntil(failures, limit);
  return until ? { ipKey, failedAttempts: failures.length, lockedUntil: until } : undefined;
}

/** Refuses an address after `limit` prior failed or pending attempts of any kind. */
export async function checkIpBlock(
  db: AppDb,
  input: IpBlockCheckInput,
): Promise<IpBlock | undefined> {
  const blocked = ipBlockFromRows(
    input.ipKey,
    await rowsForIp(db, input.ipKey, input.now),
    input.limit,
  );
  if (blocked) {
    await recordAggregated(db, {
      type: 'LOGIN_IP_BLOCKED',
      requestId: input.requestId,
      ipKey: input.ipKey,
      userAgent: input.userAgent,
      details: { limit: input.limit },
    });
  }
  return blocked;
}

/** Lists every address whose current persistent window has exhausted the configured limit. */
export async function listIpBlocks(
  db: AttemptReader,
  now: Date,
  limit: number,
): Promise<IpBlock[]> {
  const cutoff = new Date(now.getTime() - ATTEMPT_WINDOW_MS);
  const rows = await db
    .select({ ipKey: loginAttempts.ipKey })
    .from(loginAttempts)
    .where(gt(loginAttempts.occurredAt, cutoff));
  const keys = [...new Set(rows.map((row) => row.ipKey))];
  return (
    await Promise.all(
      keys.map(async (ipKey) => {
        const blocked = ipBlockFromRows(ipKey, await rowsForIp(db, ipKey, now), limit);
        return blocked ? [blocked] : [];
      }),
    )
  )
    .flat()
    .sort((a, b) => a.ipKey.localeCompare(b.ipKey));
}

/** Shared insertion point for future CAPTCHA and honeypot stages. */
export async function recordIpFailure(
  db: AppDb,
  input: { ipKey: string; kind: 'CAPTCHA' | 'HONEYPOT'; now: Date },
): Promise<void> {
  await db.insert(loginAttempts).values({
    loginNormalized: null,
    ipKey: input.ipKey,
    kind: input.kind,
    outcome: 'FAILED',
    occurredAt: input.now,
    resolvedAt: input.now,
  });
}

/** Appends an administrator account reset marker without deleting the audit history. */
export async function clearAccount(
  db: Pick<AppDb, 'insert'>,
  loginNormalized: string,
  now: Date,
): Promise<void> {
  await db.insert(loginAttempts).values({
    loginNormalized,
    ipKey: 'local-admin',
    kind: 'MARKER',
    outcome: 'CLEARED',
    occurredAt: now,
    resolvedAt: now,
  });
}

/** Appends an IP-level reset marker. Repeating the operation is intentionally harmless. */
export async function clearIpBlock(
  db: Pick<AppDb, 'insert'>,
  ipKey: string,
  now: Date,
): Promise<void> {
  await db.insert(loginAttempts).values({
    loginNormalized: null,
    ipKey,
    kind: 'MARKER',
    outcome: 'CLEARED',
    occurredAt: now,
    resolvedAt: now,
  });
}

export interface PasswordChangeAttemptInput {
  loginNormalized: string;
  ipKey: string;
  now: Date;
  maxAttempts: number;
}

export async function reservePasswordChangeAttempt(
  db: AppDb,
  input: PasswordChangeAttemptInput,
): Promise<CredentialAttemptReservation> {
  return await db.transaction(async (tx) => {
    const attempts = active(
      afterLastKindReset(
        await rowsForLogin(tx, input.loginNormalized, input.now),
        'PASSWORD_CHANGE',
      ),
    );
    const until = lockedUntil(attempts, input.maxAttempts);
    if (until) return { status: 'locked' as const, lockedUntil: until };

    const [attempt] = await tx
      .insert(loginAttempts)
      .values({
        loginNormalized: input.loginNormalized,
        ipKey: input.ipKey,
        kind: 'PASSWORD_CHANGE',
        outcome: 'PENDING',
        occurredAt: input.now,
      })
      .returning({ id: loginAttempts.id });
    if (!attempt) throw new Error('password-change reservation was not inserted');
    return { status: 'reserved' as const, attemptId: attempt.id };
  });
}

export interface ResolvePasswordChangeContext {
  now: Date;
  maxAttempts: number;
  requestId: string;
  userId: string;
  userAgent?: string | null;
}

export async function resolvePasswordChangeAttempt(
  db: AppDb,
  attemptId: string,
  outcome: 'FAILED' | 'SUCCESS',
  ctx: ResolvePasswordChangeContext,
): Promise<{ lockedUntil?: Date }> {
  const result = await db.transaction<{
    lockedUntil?: Date;
    transitioned?: boolean;
    loginNormalized?: string;
    ipKey?: string;
  }>(async (tx) => {
    const attempt = (
      await tx.select().from(loginAttempts).where(eq(loginAttempts.id, attemptId))
    )[0];
    if (
      !attempt ||
      attempt.loginNormalized === null ||
      attempt.kind !== 'PASSWORD_CHANGE' ||
      attempt.outcome !== 'PENDING'
    ) {
      throw new Error('password-change reservation is missing or already resolved');
    }

    await tx
      .update(loginAttempts)
      .set({ outcome, resolvedAt: ctx.now })
      .where(eq(loginAttempts.id, attemptId));
    if (outcome === 'SUCCESS') return {};

    const failures = afterLastKindReset(
      await rowsForLogin(tx, attempt.loginNormalized, ctx.now),
      'PASSWORD_CHANGE',
    ).filter((row) => row.outcome === 'FAILED');
    const until = lockedUntil(failures, ctx.maxAttempts);
    const transitioned = failures.length === ctx.maxAttempts;
    if (transitioned) await revokeAllForUser(tx, ctx.userId);
    return {
      ...(until && { lockedUntil: until }),
      transitioned,
      loginNormalized: attempt.loginNormalized,
      ipKey: attempt.ipKey,
    };
  });

  if (result.lockedUntil && result.transitioned) {
    await recordSecurityEvent(db, {
      type: 'CHANGE_PASSWORD_BRUTE_FORCE',
      requestId: ctx.requestId,
      ipKey: result.ipKey,
      userAgent: ctx.userAgent,
      loginNormalized: result.loginNormalized,
      userId: ctx.userId,
      details: { failures: ctx.maxAttempts },
    });
  }
  return result.lockedUntil ? { lockedUntil: result.lockedUntil } : {};
}
