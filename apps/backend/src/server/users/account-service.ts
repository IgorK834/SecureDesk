import { and, eq, isNull } from 'drizzle-orm';
import { systemAudit, type AuditContext } from '../audit/context';
import { rememberPasswordHash } from '../auth/password-service';
import { revokeAllForUser } from '../auth/session-service';
import { applyTemporaryCredential, issueTemporaryCredential } from '../auth/temporary-password';
import type { AppDb, AppTransaction } from '../db/connection';
import { ADMIN_LOGIN } from '../db/seeds/users';
import { users } from '../db/schema';
import { ApiError, NotFoundError, UnauthorizedError } from '../http/errors';
import { clearAccount } from '../security/attempt-tracker';
import { recordSecurityEvent } from '../security/events';
import { clock } from '../time/clock';
import { normalizeLogin } from './login';
import type { AdminUserDto } from './mappers';
import { getUser } from './user-queries';

// Taking an account out of use: blocking, unblocking and (soft) deleting. Each runs in one
// transaction, so an account is never blocked while its sessions live on, and each is idempotent:
// repeating a call ends in the same state and is not an error.

/** The account the system cannot be run without: no other administrator can recover it. */
const PROTECTED_LOGIN = normalizeLogin(ADMIN_LOGIN);

/** 409: the permanent ADMIN account may not be blocked, deleted, re-roled or given the role by API. */
export const protectedAccount = () =>
  new ApiError(
    409,
    'PROTECTED_ACCOUNT',
    'To konto jest chronione i nie można go w ten sposób zmienić',
  );

/**
 * Refuses to touch the permanent ADMIN account. This is the answer clients see; the database
 * triggers (migration 0001) refuse the same changes as a backstop, but only with a bare error.
 */
export function assertNotProtectedAccount(account: { loginNormalized: string }): void {
  if (account.loginNormalized === PROTECTED_LOGIN) throw protectedAccount();
}

/** What the lifecycle operations need to know about an account. */
const ACCOUNT = {
  id: users.id,
  loginNormalized: users.loginNormalized,
  deletedAt: users.deletedAt,
  isBlocked: users.isBlocked,
  firstName: users.firstName,
  lastName: users.lastName,
  roleId: users.roleId,
};

/** The account, deleted or not; "not found" only when there is no such row at all. */
async function findAccount(tx: AppTransaction, id: string) {
  const account = (await tx.select(ACCOUNT).from(users).where(eq(users.id, id)))[0];
  if (!account) throw new NotFoundError();
  return account;
}

/** The account, but a soft-deleted one counts as missing: it can no longer be managed. */
export async function findLiveAccount(tx: Pick<AppTransaction, 'select'>, id: string) {
  const account = (
    await tx
      .select(ACCOUNT)
      .from(users)
      .where(and(eq(users.id, id), isNull(users.deletedAt)))
  )[0];
  if (!account) throw new NotFoundError();
  return account;
}

async function withProtectedAccountAudit<T>(
  db: AppDb,
  audit: AuditContext,
  action: 'USER_BLOCKED' | 'USER_DELETED',
  mutate: () => Promise<T>,
): Promise<T> {
  try {
    return await mutate();
  } catch (error) {
    if (error instanceof ApiError && error.code === 'PROTECTED_ACCOUNT') {
      await audit.record(
        db,
        {
          action,
          outcome: 'FAILURE',
          details: { reason: 'PROTECTED_ACCOUNT' },
          subject: { subjectLogin: PROTECTED_LOGIN },
        },
        'refusal',
      );
    }
    throw error;
  }
}

/**
 * Blocks the account and ends all of its sessions at once, so it loses access on its very next
 * request rather than at the idle timeout. The protected account cannot be blocked.
 */
export async function blockUser(
  db: AppDb,
  id: string,
  audit: AuditContext = systemAudit(),
): Promise<AdminUserDto> {
  return await withProtectedAccountAudit(
    db,
    audit,
    'USER_BLOCKED',
    async () =>
      await db.transaction(async (tx) => {
        const account = await findLiveAccount(tx, id);
        assertNotProtectedAccount(account);

        await tx.update(users).set({ isBlocked: true }).where(eq(users.id, id));
        await revokeAllForUser(tx, id);
        await audit.record(tx, {
          action: 'USER_BLOCKED',
          outcome: 'SUCCESS',
          details: {},
          subject: { subjectLogin: account.loginNormalized },
        });
        return await getUser(tx, id);
      }),
  );
}

/**
 * Lets the account sign in again, and nothing more: sessions revoked by the block stay revoked,
 * and the password state (hash, forced change, expiry) is exactly as it was.
 */
export async function unblockUser(
  db: AppDb,
  id: string,
  audit: AuditContext = systemAudit(),
): Promise<AdminUserDto> {
  return await db.transaction(async (tx) => {
    const account = await findLiveAccount(tx, id);

    await tx.update(users).set({ isBlocked: false }).where(eq(users.id, id));
    await audit.record(tx, {
      action: 'USER_UNBLOCKED',
      outcome: 'SUCCESS',
      details: {},
      subject: { subjectLogin: account.loginNormalized },
    });
    return await getUser(tx, id);
  });
}

/** Clears only the failed-login lock. The account's administrative block flag is untouched. */
export async function unlockUserLogin(
  db: AppDb,
  id: string,
  actor: { adminId: string; requestId: string },
  audit: AuditContext,
): Promise<AdminUserDto> {
  const now = clock.now();
  const result = await db.transaction(async (tx) => {
    const account = await findLiveAccount(tx, id);
    await clearAccount(tx, account.loginNormalized, now);
    await audit.record(tx, {
      action: 'USER_UNLOCKED',
      outcome: 'SUCCESS',
      details: {},
      subject: { subjectLogin: account.loginNormalized },
    });
    return await getUser(tx, id);
  });
  await recordSecurityEvent(db, {
    type: 'ACCOUNT_UNLOCKED_BY_ADMIN',
    requestId: actor.requestId,
    userId: id,
    details: { adminId: actor.adminId },
  });
  return result;
}

/**
 * Soft-deletes the account and ends all of its sessions. The row stays, with its reserved login,
 * so tickets, history and sessions keep a valid owner. Deleting twice is not an error and keeps
 * the time of the first deletion. The protected account cannot be deleted.
 */
export async function softDeleteUser(
  db: AppDb,
  id: string,
  audit: AuditContext = systemAudit(),
): Promise<void> {
  await withProtectedAccountAudit(
    db,
    audit,
    'USER_DELETED',
    async () =>
      await db.transaction(async (tx) => {
        const account = await findAccount(tx, id);
        assertNotProtectedAccount(account);

        if (!account.deletedAt) {
          await tx.update(users).set({ deletedAt: clock.now() }).where(eq(users.id, id));
        }
        await revokeAllForUser(tx, id);
        await audit.record(tx, {
          action: 'USER_DELETED',
          outcome: 'SUCCESS',
          details: {},
          subject: { subjectLogin: account.loginNormalized },
        });
      }),
  );
}

/** Administrator recovery after an out-of-band identity check. Revokes every active session. */
export async function resetTotpForUser(
  db: AppDb,
  userId: string,
  audit: AuditContext = systemAudit(),
): Promise<void> {
  await db.transaction(async (tx) => {
    const account = (await tx.select(ACCOUNT).from(users).where(eq(users.id, userId)))[0];
    if (!account || account.deletedAt || account.isBlocked) throw new UnauthorizedError();

    await tx
      .update(users)
      .set({
        totpSecretEncrypted: null,
        totpEnabledAt: null,
        totpLastUsedStep: null,
        updatedAt: clock.now(),
      })
      .where(eq(users.id, userId));
    await revokeAllForUser(tx, userId);
    await audit.record(tx, {
      action: 'USER_TOTP_RESET',
      outcome: 'SUCCESS',
      details: {},
      subject: { subjectLogin: account.loginNormalized },
    });
  });
}

/** The new credential, to show to the administrator once; only its hash is stored. */
export interface PasswordReset {
  value: string;
  expiresAt: Date;
}

/**
 * Replaces the account's password with a fresh temporary one (16 characters, valid 12 hours),
 * forces a regular password at next login and ends every session of the account, all in one
 * transaction. The plaintext is returned and nowhere else: not stored, not logged.
 *
 * A regular password being replaced is filed under the account's password history first (cut back
 * to the five newest), so the user cannot choose it again afterwards; a temporary one is not, as
 * it was never chosen. `is_blocked` and `deleted_at` are not touched: resetting a blocked account
 * does not unblock it, and a soft-deleted one cannot be reset (404).
 *
 * The credential is made before the transaction opens, because hashing is asynchronous and a
 * better-sqlite3 transaction is not (the order `createUser` uses). The 12 hours therefore start
 * at the call, and a reset of a missing account costs one hash it then discards.
 */
export async function resetPassword(
  db: AppDb,
  id: string,
  audit: AuditContext = systemAudit(),
): Promise<PasswordReset> {
  const credential = await issueTemporaryCredential(clock);

  const reset = await db.transaction(async (tx) => {
    const account = (
      await tx
        .select({
          loginNormalized: users.loginNormalized,
          passwordHash: users.passwordHash,
          mustChangePassword: users.mustChangePassword,
        })
        .from(users)
        .where(and(eq(users.id, id), isNull(users.deletedAt)))
    )[0];
    if (!account) {
      await audit.record(
        tx,
        {
          action: 'PASSWORD_RESET_BY_ADMIN',
          outcome: 'FAILURE',
          details: { reason: 'ACCOUNT_NOT_FOUND' },
        },
        'refusal',
      );
      return false;
    }

    if (!account.mustChangePassword) await rememberPasswordHash(tx, id, account.passwordHash);
    await applyTemporaryCredential(tx, id, credential);
    await revokeAllForUser(tx, id);
    await audit.record(tx, {
      action: 'PASSWORD_RESET_BY_ADMIN',
      outcome: 'SUCCESS',
      details: {},
      subject: { subjectLogin: account.loginNormalized },
    });
    return true;
  });
  if (!reset) throw new NotFoundError();

  return { value: credential.plaintext, expiresAt: credential.expiresAt };
}
