import { eq } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../../../../../tests/helpers/fake-clock';
import { createMigratedDb, insertUser } from '../db/__fixtures__/test-db';
import type { AppDb } from '../db/connection';
import { passwordHistory, sessions, users } from '../db/schema';
import { ApiError } from '../http/errors';
import { hashPassword, verifyPassword } from './password-hasher';
import {
  PASSWORD_HISTORY_SIZE,
  assertNotReused,
  changeInitialPassword,
  changePassword,
} from './password-service';
import { createSession } from './session-service';
import { applyTemporaryCredential, issueTemporaryCredential } from './temporary-password';

// Wraps the real hashing and verification so a test can count calls, and can make something
// happen while a request is "in the middle" of hashing (the only await between its checks and
// its transaction).
vi.mock('./password-hasher', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./password-hasher')>();
  return {
    ...actual,
    hashPassword: vi.fn(actual.hashPassword),
    verifyPassword: vi.fn(actual.verifyPassword),
  };
});

const T0 = new Date('2030-01-01T00:00:00.000Z');
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

// Distinct, policy-compliant passwords: P[0] is the oldest, and index n was set before n + 1.
const P = Array.from({ length: 8 }, (_, n) => `Regular password number ${n}`);
const NEW_PASSWORD = 'A brand new passphrase 1';

let hashes: string[];
let db: AppDb;
let userId: string;
const fakeClock = new FakeClock(T0);

beforeAll(async () => {
  hashes = await Promise.all(P.map(async (password) => await hashPassword(password)));
  vi.mocked(hashPassword).mockClear();
});

beforeEach(async () => {
  fakeClock.set(T0);
  fakeClock.install();
  db = await createMigratedDb();
  userId = await insertUser(db, {
    login: 'employee1',
    firstName: 'Jan',
    lastName: 'Kowalski',
    passwordHash: hashes[7],
    passwordChangedAt: new Date(T0.getTime() - HOUR_MS),
  });
  vi.mocked(hashPassword).mockClear();
  vi.mocked(verifyPassword).mockClear();
});

afterEach(async () => {
  await db.$client.end();
  fakeClock.uninstall();
  vi.restoreAllMocks();
});

async function refusal(action: Promise<unknown>): Promise<ApiError> {
  try {
    await action;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('expected the operation to be refused');
}

const userRow = async (id: string = userId) =>
  (await db.select().from(users).where(eq(users.id, id)))[0];
const historyOf = async (id: string = userId) =>
  await db.select().from(passwordHistory).where(eq(passwordHistory.userId, id));
const open = async (stage: Parameters<typeof createSession>[2] = 'FULLY_AUTHENTICATED') =>
  await createSession(db, userId, stage);

/** One remembered password. `at` is how many minutes before T0 it stopped being the current one. */
async function remember(passwordHash: string, minutesAgo: number, id?: string, forUser = userId) {
  await db.insert(passwordHistory).values({
    ...(id === undefined ? {} : { id }),
    userId: forUser,
    passwordHash,
    createdAt: new Date(T0.getTime() - minutesAgo * MINUTE_MS),
  });
}

async function actualHash(plain: string) {
  return await (
    await vi.importActual<typeof import('./password-hasher')>('./password-hasher')
  ).hashPassword(plain);
}

describe('assertNotReused', () => {
  it('refuses the current password', async () => {
    const error = await refusal(assertNotReused(db, userId, P[7] as string));

    expect([error.status, error.code]).toStrictEqual([400, 'PASSWORD_REUSED']);
  });

  it('refuses each of the five most recent previous passwords but accepts the sixth', async () => {
    // Stored out of chronological order, so the window must come from the dates, not insertion.
    for (const n of [3, 6, 1, 5, 2, 4]) await remember(hashes[n] as string, 10 - n);

    for (const n of [6, 5, 4, 3, 2]) {
      const error = await refusal(assertNotReused(db, userId, P[n] as string));
      expect(error.code, `password ${n}`).toBe('PASSWORD_REUSED');
    }
    await expect(assertNotReused(db, userId, P[1] as string)).resolves.toBeUndefined();
  });

  // Dates can tie (two rows in one millisecond); the id then decides, the same way every time.
  it('breaks a tie between equally dated entries by id, newest id first', async () => {
    for (let n = 1; n <= 6; n++)
      await remember(
        hashes[n] as string,
        5,
        `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
      );

    expect((await refusal(assertNotReused(db, userId, P[2] as string))).code).toBe(
      'PASSWORD_REUSED',
    );
    await expect(assertNotReused(db, userId, P[1] as string)).resolves.toBeUndefined();
  });

  it('accepts a password that was never used', async () => {
    await remember(hashes[6] as string, 1);

    await expect(assertNotReused(db, userId, NEW_PASSWORD)).resolves.toBeUndefined();
  });

  it('only looks at the history of this user', async () => {
    const other = await insertUser(db, { login: 'employee2' });
    await remember(hashes[1] as string, 1, undefined, other);

    await expect(assertNotReused(db, userId, P[1] as string)).resolves.toBeUndefined();
  });

  it('fails loudly, not silently, for a user that does not exist', async () => {
    await expect(
      assertNotReused(db, '00000000-0000-4000-8000-000000000099', NEW_PASSWORD),
    ).rejects.toThrow('user not found');
  });

  it('keeps the window at five, as the project decided', () => {
    expect(PASSWORD_HISTORY_SIZE).toBe(5);
  });
});

describe('changePassword', () => {
  const input = (overrides: Partial<Parameters<typeof changePassword>[2]> = {}) => ({
    currentPassword: P[7] as string,
    newPassword: NEW_PASSWORD,
    confirmNewPassword: NEW_PASSWORD,
    ...overrides,
  });

  it('files the old hash in the history and cuts the history back to the five newest', async () => {
    for (let n = 1; n <= 5; n++) await remember(`earlier-hash-${n}`, n); // 1 minute ago is the newest
    const { session } = await open();

    await changePassword(db, session, input());

    const kept = (await historyOf()).map((row) => row.passwordHash);
    expect(kept.sort()).toStrictEqual(
      [hashes[7], 'earlier-hash-1', 'earlier-hash-2', 'earlier-hash-3', 'earlier-hash-4'].sort(),
    );
  });

  // The delete is `WHERE user_id = ? AND id NOT IN (the user's newest five)`. Without the user
  // condition one user's password change would erase other users' history.
  it('never touches the history of another user', async () => {
    const other = await insertUser(db, { login: 'employee2' });
    for (let n = 1; n <= 6; n++) await remember(`other-hash-${n}`, n, undefined, other);
    const before = await historyOf(other);

    await changePassword(db, (await open()).session, input());

    expect(await historyOf(other)).toStrictEqual(before);
  });

  it('starts the history with the old hash for an account that has none yet', async () => {
    await changePassword(db, (await open()).session, input());

    expect((await historyOf()).map((row) => row.passwordHash)).toStrictEqual([hashes[7]]);
  });

  // A temporary password was chosen by an administrator's generator, not by the user, so it is
  // not a "previous password" the user could be tempted to reuse.
  it('does not remember a temporary password', async () => {
    await db.update(users).set({ mustChangePassword: true }).where(eq(users.id, userId));

    await changePassword(db, (await open()).session, input());

    expect(await historyOf()).toStrictEqual([]);
  });

  it('refuses a wrong current password before it checks or hashes anything else', async () => {
    const error = await refusal(
      changePassword(
        db,
        (await open()).session,
        input({
          currentPassword: 'not the password',
          newPassword: 'short',
          confirmNewPassword: 'x',
        }),
      ),
    );

    expect([error.status, error.code]).toStrictEqual([400, 'CURRENT_PASSWORD_INCORRECT']);
    expect(hashPassword).not.toHaveBeenCalled();
  });

  it('a simultaneous administrator reset and password change leave exactly the reset credential active', async () => {
    const { session } = await open();
    let reissued: string | undefined;
    let reissuedPlaintext: string | undefined;
    vi.mocked(hashPassword).mockImplementationOnce(async (plain) => {
      const credential = await issueTemporaryCredential();
      reissued = credential.hash;
      reissuedPlaintext = credential.plaintext;
      await db.transaction(async (tx) => await applyTemporaryCredential(tx, userId, credential));
      return await actualHash(plain);
    });

    const error = await refusal(changePassword(db, session, input()));

    expect([error.status, error.code]).toStrictEqual([409, 'PASSWORD_CHANGE_ALREADY_COMPLETED']);
    expect((await userRow())?.passwordHash).toBe(reissued);
    expect(await verifyPassword(reissued ?? '', reissuedPlaintext ?? '')).toBe(true);
    expect(await verifyPassword(reissued ?? '', NEW_PASSWORD)).toBe(false);
    expect(await verifyPassword(reissued ?? '', P[7] as string)).toBe(false);
    expect(await historyOf()).toStrictEqual([]);
    expect(
      (await db.select().from(sessions).where(eq(sessions.id, session.id)))[0]?.revokedAt,
    ).toBeNull();
  });

  it.each([
    ['blocked', { isBlocked: true }],
    ['soft-deleted', { deletedAt: T0 }],
  ])(
    'treats an account that became %s since the request was admitted as not signed in',
    async (_, change) => {
      const { session } = await open();
      await db.update(users).set(change).where(eq(users.id, userId));
      const before = await userRow();

      const error = await refusal(changePassword(db, session, input()));

      expect([error.status, error.code]).toStrictEqual([401, 'AUTH_REQUIRED']);
      expect(await userRow()).toStrictEqual(before);
    },
  );

  it('treats a user that no longer exists as not signed in', async () => {
    const { session } = await open();

    const error = await refusal(
      changePassword(db, { ...session, userId: '00000000-0000-4000-8000-000000000099' }, input()),
    );

    expect([error.status, error.code]).toStrictEqual([401, 'AUTH_REQUIRED']);
  });
});

describe('changeInitialPassword', () => {
  const EXPIRY = new Date(T0.getTime() + 12 * HOUR_MS);
  let temporary: Awaited<ReturnType<typeof issueTemporaryCredential>>;

  const input = (overrides: Partial<Parameters<typeof changeInitialPassword>[2]> = {}) => ({
    newPassword: NEW_PASSWORD,
    confirmNewPassword: NEW_PASSWORD,
    ...overrides,
  });

  beforeEach(async () => {
    temporary = await issueTemporaryCredential();
    await db.transaction(
      async (tx) => await applyTemporaryCredential(tx, userId, { ...temporary, expiresAt: EXPIRY }),
    );
    vi.mocked(hashPassword).mockClear();
  });

  it('refuses from the very instant the temporary password expires and ends that session only', async () => {
    const { session } = await open('INITIAL_PASSWORD_CHANGE');
    const otherDevice = await open('INITIAL_PASSWORD_CHANGE');
    fakeClock.set(EXPIRY);
    const before = await userRow();

    const error = await refusal(changeInitialPassword(db, session, input()));

    expect([error.status, error.code]).toStrictEqual([401, 'AUTH_TEMPORARY_PASSWORD_EXPIRED']);
    const rows = await db.select().from(sessions);
    expect(rows.find((row) => row.id === session.id)?.revokedAt).toStrictEqual(EXPIRY);
    expect(rows.find((row) => row.id === otherDevice.session.id)?.revokedAt).toBeNull();
    expect(await userRow()).toStrictEqual(before);
    expect(hashPassword).not.toHaveBeenCalled();
  });

  it('still accepts the change one millisecond before the deadline', async () => {
    const { session } = await open('INITIAL_PASSWORD_CHANGE');
    fakeClock.set(new Date(EXPIRY.getTime() - 1));

    const result = await changeInitialPassword(db, session, input());

    expect(result.authStage).toBe('FULLY_AUTHENTICATED');
  });

  // The seeded ADMIN's bootstrap password has no deadline (see database-schema.md).
  it('has no deadline when the expiry is NULL', async () => {
    await db.update(users).set({ temporaryPasswordExpiresAt: null }).where(eq(users.id, userId));
    const { session } = await open('INITIAL_PASSWORD_CHANGE');
    fakeClock.set(new Date(T0.getTime() + 400 * 24 * HOUR_MS));

    const result = await changeInitialPassword(db, session, input());

    expect(result.authStage).toBe('FULLY_AUTHENTICATED');
  });

  it('answers 409 when the change was already completed, and writes nothing', async () => {
    const { session } = await open('INITIAL_PASSWORD_CHANGE');
    await changeInitialPassword(db, session, input());
    const after = await userRow();

    const error = await refusal(
      changeInitialPassword(
        db,
        session,
        input({ newPassword: P[0] as string, confirmNewPassword: P[0] as string }),
      ),
    );

    expect([error.status, error.code]).toStrictEqual([409, 'PASSWORD_CHANGE_ALREADY_COMPLETED']);
    expect(await userRow()).toStrictEqual(after);
  });

  it('refuses to keep the temporary password, even though it is not in the history', async () => {
    const { session } = await open('INITIAL_PASSWORD_CHANGE');

    const error = await refusal(
      changeInitialPassword(
        db,
        session,
        input({ newPassword: temporary.plaintext, confirmNewPassword: temporary.plaintext }),
      ),
    );

    expect([error.status, error.code]).toStrictEqual([400, 'PASSWORD_REUSED']);
    expect((await userRow())?.passwordHash).toBe(temporary.hash);
  });

  it('applies the shared history check as well', async () => {
    await remember(hashes[3] as string, 1);
    const { session } = await open('INITIAL_PASSWORD_CHANGE');

    const error = await refusal(
      changeInitialPassword(
        db,
        session,
        input({ newPassword: P[3] as string, confirmNewPassword: P[3] as string }),
      ),
    );

    expect(error.code).toBe('PASSWORD_REUSED');
  });

  it('never writes the temporary hash to the history', async () => {
    await changeInitialPassword(db, (await open('INITIAL_PASSWORD_CHANGE')).session, input());

    expect(await historyOf()).toStrictEqual([]);
  });

  // The guard also holds the hash that was checked. Without that, a request that started before
  // an administrator reissued the password would overwrite the reissued one with the user's choice.
  it('does not overwrite a temporary password an administrator reissued while it was hashing', async () => {
    const { session } = await open('INITIAL_PASSWORD_CHANGE');
    let reissued: string | undefined;
    vi.mocked(hashPassword).mockImplementationOnce(async (plain) => {
      const credential = await issueTemporaryCredential();
      reissued = credential.hash;
      await db.transaction(async (tx) => await applyTemporaryCredential(tx, userId, credential));
      return await actualHash(plain);
    });

    const error = await refusal(changeInitialPassword(db, session, input()));

    expect([error.status, error.code]).toStrictEqual([409, 'PASSWORD_CHANGE_ALREADY_COMPLETED']);
    expect(await userRow()).toMatchObject({ passwordHash: reissued, mustChangePassword: true });
  });

  it('writes nothing when the account stopped owing a change while the request was hashing', async () => {
    const { session } = await open('INITIAL_PASSWORD_CHANGE');
    vi.mocked(hashPassword).mockImplementationOnce(async (plain) => {
      await db.update(users).set({ mustChangePassword: false }).where(eq(users.id, userId));
      return await actualHash(plain);
    });

    const error = await refusal(changeInitialPassword(db, session, input()));

    expect([error.status, error.code]).toStrictEqual([409, 'PASSWORD_CHANGE_ALREADY_COMPLETED']);
    expect(await userRow()).toMatchObject({
      passwordHash: temporary.hash,
      mustChangePassword: false,
    });
  });

  it.each([
    ['blocked', { isBlocked: true }],
    ['soft-deleted', { deletedAt: T0 }],
  ])(
    'treats an account that became %s since the request was admitted as not signed in',
    async (_, change) => {
      const { session } = await open('INITIAL_PASSWORD_CHANGE');
      await db.update(users).set(change).where(eq(users.id, userId));

      const error = await refusal(changeInitialPassword(db, session, input()));

      expect([error.status, error.code]).toStrictEqual([401, 'AUTH_REQUIRED']);
      expect((await userRow())?.passwordHash).toBe(temporary.hash);
    },
  );
});
