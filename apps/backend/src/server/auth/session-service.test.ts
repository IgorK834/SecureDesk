import { createTestDb as createDb } from '../../../../../tests/helpers/postgres';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../../../../../tests/helpers/fake-clock';
import { type AppDb } from '../db/connection';
import { createMigratedDb, ensureRole, insertUser } from '../db/__fixtures__/test-db';
import { securitySettings, sessions, users } from '../db/schema';
import { seedRbac } from '../db/seeds/rbac';
import { ROLES } from '../permissions/codes';
import { ROLE_PERMISSIONS } from '../permissions/matrix';
import {
  SESSION_ABSOLUTE_LIFETIME_MS,
  createSession,
  hashSessionToken,
  resolveSession,
  revokeAllForUser,
  revokeSession,
  revokeSessionByToken,
  rotateSession,
  touchSession,
} from './session-service';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const T0 = new Date('2030-01-01T00:00:00.000Z');

const fakeClock = new FakeClock(T0);
let db: AppDb;
let userId: string;

beforeEach(async () => {
  fakeClock.set(T0);
  fakeClock.install();
  db = await createMigratedDb();
  userId = await insertUser(db);
});

afterEach(async () => {
  await db.$client.end();
  fakeClock.uninstall();
  vi.restoreAllMocks();
});

const rowFor = async (token: string) =>
  (await db.select().from(sessions)).find((row) => row.tokenHash === hashSessionToken(token));

const open = async (stage: Parameters<typeof createSession>[2] = 'FULLY_AUTHENTICATED') =>
  await createSession(db, userId, stage);

const setIdleTimeoutMinutes = async (minutes: number) => {
  await db
    .insert(securitySettings)
    .values({ id: 1, sessionIdleTimeoutMinutes: minutes })
    .onConflictDoUpdate({
      target: securitySettings.id,
      set: { sessionIdleTimeoutMinutes: minutes },
    });
};

describe('hashSessionToken', () => {
  it('is the lowercase hex SHA-256 of the token', () => {
    // The standard SHA-256 test vector for "abc".
    expect(hashSessionToken('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});

describe('createSession', () => {
  it('issues a 256-bit URL-safe token that differs every time', async () => {
    const tokens = await Promise.all(Array.from({ length: 200 }, async () => (await open()).token));

    expect(tokens.every((token) => /^[A-Za-z0-9_-]{43}$/.test(token))).toBe(true);
    expect(new Set(tokens).size).toBe(tokens.length);
  });

  it('stores only the SHA-256 digest of the token, never the token', async () => {
    const { token, session } = await open();

    const stored = await db.select().from(sessions);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.tokenHash).toBe(hashSessionToken(token));
    expect(stored[0]?.id).toBe(session.id);
    expect(JSON.stringify(stored)).not.toContain(token);
  });

  it('starts the idle clock and the 12-hour absolute lifetime now, in the requested stage', async () => {
    const { session } = await open('INITIAL_PASSWORD_CHANGE');

    expect(session).toStrictEqual({
      id: expect.any(String),
      userId,
      authStage: 'INITIAL_PASSWORD_CHANGE',
      createdAt: T0,
      lastActivityAt: T0,
      expiresAt: new Date(T0.getTime() + 12 * HOUR_MS),
    });
    expect(SESSION_ABSOLUTE_LIFETIME_MS).toBe(12 * HOUR_MS);
  });

  it('never hands out the stored digest or a revocation marker', async () => {
    expect(Object.keys((await open()).session).sort()).toStrictEqual([
      'authStage',
      'createdAt',
      'expiresAt',
      'id',
      'lastActivityAt',
      'userId',
    ]);
  });
});

describe('resolveSession: who the token belongs to', () => {
  it('returns the session, the user without any secret, and the permissions of the role', async () => {
    await db.transaction(async (tx) => await seedRbac(tx));
    const { token, session } = await open();

    const resolved = await resolveSession(db, token);

    expect(resolved?.session).toStrictEqual(session);
    expect(resolved?.user).toMatchObject({
      id: userId,
      login: 'employee1',
      roleId: ROLES.EMPLOYEE,
    });
    expect(Object.keys(resolved?.user ?? {}).sort()).toStrictEqual([
      'createdAt',
      'firstName',
      'id',
      'isBlocked',
      'lastName',
      'login',
      'mustChangePassword',
      'roleId',
      'totpEnabled',
      'updatedAt',
    ]);
    expect([...(resolved?.permissions ?? [])].sort()).toStrictEqual(
      [...ROLE_PERMISSIONS[ROLES.EMPLOYEE]].sort(),
    );
  });

  // No seeded role is empty, but the permission lookup is a LEFT JOIN so that a role someone
  // creates without permissions yields an empty list instead of making the session vanish.
  it('gives a role without any permission an empty list, not a missing session', async () => {
    await db.transaction(async (tx) => await seedRbac(tx));
    const roleId = await ensureRole(db, 'no-permissions');
    const memberId = await insertUser(db, { login: 'member1', roleId });
    const { token } = await createSession(db, memberId, 'FULLY_AUTHENTICATED');

    const resolved = await resolveSession(db, token);

    expect(resolved?.user.id).toBe(memberId);
    expect(resolved?.permissions).toStrictEqual([]);
  });

  it('does not count as activity: only touchSession moves the idle clock', async () => {
    const { token } = await open();
    fakeClock.advance(5 * MINUTE_MS);

    await resolveSession(db, token);

    expect((await rowFor(token))?.lastActivityAt).toStrictEqual(T0);
  });
});

describe('resolveSession: tokens that were never issued', () => {
  it('treats a missing token, an unknown token and a revoked token the same: not signed in', async () => {
    const { token, session } = await open();
    await revokeSession(db, session.id);

    expect(await resolveSession(db, undefined)).toBeNull();
    expect(await resolveSession(db, 'A'.repeat(43))).toBeNull();
    expect(await resolveSession(db, token)).toBeNull();
  });

  it.each([
    ['empty', ''],
    ['one character short', 'A'.repeat(42)],
    ['one character long', 'A'.repeat(44)],
    ['padded like standard base64', `${'A'.repeat(42)}=`],
    ['standard base64 alphabet', `${'A'.repeat(41)}+/`],
    ['containing a space', `${'A'.repeat(42)} `],
    ['ending in a newline', `${'A'.repeat(43)}\n`],
    ['an injection attempt', "' OR '1'='1"],
  ])('rejects a malformed token (%s) without touching the database', async (_, token) => {
    const select = vi.spyOn(db, 'select');

    expect(await resolveSession(db, token)).toBeNull();
    expect(select).not.toHaveBeenCalled();
  });
});

describe('resolveSession: revocation', () => {
  it('stops accepting a session the moment it is revoked', async () => {
    const { token, session } = await open();
    expect(await resolveSession(db, token)).not.toBeNull();

    await revokeSession(db, session.id);

    expect(await resolveSession(db, token)).toBeNull();
  });

  it('keeps the first revocation time when a session is revoked again', async () => {
    const { token, session } = await open();
    await revokeSession(db, session.id);
    fakeClock.advance(HOUR_MS);

    await revokeSession(db, session.id);

    expect((await rowFor(token))?.revokedAt).toStrictEqual(T0);
  });
});

describe('resolveSession: inactivity timeout (SEC-22)', () => {
  it('accepts a request 1 ms before the timeout and rejects one exactly at it', async () => {
    const { token } = await open();

    fakeClock.set(new Date(T0.getTime() + 15 * MINUTE_MS - 1));
    expect(await resolveSession(db, token)).not.toBeNull();

    fakeClock.set(new Date(T0.getTime() + 15 * MINUTE_MS));
    expect(await resolveSession(db, token)).toBeNull();
  });

  it('revokes an idle session on the spot, so raising the timeout later cannot revive it', async () => {
    const { token } = await open();
    fakeClock.advance(15 * MINUTE_MS);

    expect(await resolveSession(db, token)).toBeNull();
    expect((await rowFor(token))?.revokedAt).toStrictEqual(new Date(T0.getTime() + 15 * MINUTE_MS));

    await setIdleTimeoutMinutes(120);
    expect(await resolveSession(db, token)).toBeNull();
  });

  it('measures inactivity from the last recorded activity, not from login', async () => {
    const { token, session } = await open();
    fakeClock.advance(10 * MINUTE_MS);
    await touchSession(db, session.id);

    fakeClock.advance(14 * MINUTE_MS + 59_999); // 24 min 59.999 s after login, 1 ms short of idle
    expect(await resolveSession(db, token)).not.toBeNull();

    fakeClock.advance(1);
    expect(await resolveSession(db, token)).toBeNull();
  });

  it('applies a changed idle timeout to sessions that are already open, at once', async () => {
    const { token } = await open();
    fakeClock.advance(10 * MINUTE_MS);
    expect(await resolveSession(db, token)).not.toBeNull();

    await setIdleTimeoutMinutes(5);

    expect(await resolveSession(db, token)).toBeNull();
  });

  it('allows a longer idle time when an administrator raises the timeout', async () => {
    const { token } = await open();
    await setIdleTimeoutMinutes(60);
    fakeClock.advance(59 * MINUTE_MS);

    expect(await resolveSession(db, token)).not.toBeNull();
  });

  it('falls back to the 15-minute default when the settings row is missing', async () => {
    const { token } = await open();
    expect(await db.select().from(securitySettings)).toHaveLength(0);

    fakeClock.advance(15 * MINUTE_MS - 1);
    expect(await resolveSession(db, token)).not.toBeNull();
    fakeClock.advance(1);
    expect(await resolveSession(db, token)).toBeNull();
  });
});

describe('resolveSession: absolute lifetime (SEC-21)', () => {
  it('ends a session 12 hours after login however active it is', async () => {
    const { token, session } = await open();

    // Activity every 10 minutes keeps the idle clock fresh the whole time.
    for (let elapsed = 10; elapsed < 12 * 60; elapsed += 10) {
      fakeClock.set(new Date(T0.getTime() + elapsed * MINUTE_MS));
      expect(await resolveSession(db, token), `at +${elapsed} min`).not.toBeNull();
      await touchSession(db, session.id);
    }

    fakeClock.set(new Date(T0.getTime() + 12 * HOUR_MS - 1));
    expect(await resolveSession(db, token)).not.toBeNull();

    fakeClock.set(new Date(T0.getTime() + 12 * HOUR_MS));
    expect(await resolveSession(db, token)).toBeNull();
    expect((await rowFor(token))?.revokedAt).toStrictEqual(new Date(T0.getTime() + 12 * HOUR_MS));
  });
});

describe('resolveSession: the user behind the session', () => {
  it('rejects the session of a blocked user and revokes it, so unblocking does not revive it', async () => {
    const { token } = await open();
    await db.update(users).set({ isBlocked: true });

    expect(await resolveSession(db, token)).toBeNull();
    expect((await rowFor(token))?.revokedAt).toStrictEqual(T0);

    await db.update(users).set({ isBlocked: false });
    expect(await resolveSession(db, token)).toBeNull();
  });

  it('rejects the session of a soft-deleted user and revokes it', async () => {
    const { token } = await open();
    await db.update(users).set({ deletedAt: T0 });

    expect(await resolveSession(db, token)).toBeNull();
    expect((await rowFor(token))?.revokedAt).toStrictEqual(T0);
  });
});

describe('touchSession', () => {
  it('moves the idle clock to now', async () => {
    const { token, session } = await open();
    fakeClock.advance(7 * MINUTE_MS);

    await touchSession(db, session.id);

    expect((await rowFor(token))?.lastActivityAt).toStrictEqual(
      new Date(T0.getTime() + 7 * MINUTE_MS),
    );
  });

  it('leaves a revoked session alone', async () => {
    const { token, session } = await open();
    await revokeSession(db, session.id);
    fakeClock.advance(7 * MINUTE_MS);

    await touchSession(db, session.id);

    expect((await rowFor(token))?.lastActivityAt).toStrictEqual(T0);
  });
});

describe('revokeSessionByToken', () => {
  it('revokes the session the token belongs to', async () => {
    const { token } = await open();

    await revokeSessionByToken(db, token);

    expect(await resolveSession(db, token)).toBeNull();
    expect((await rowFor(token))?.revokedAt).toStrictEqual(T0);
  });

  it('ignores unknown and malformed tokens', async () => {
    const { token } = await open();

    await revokeSessionByToken(db, 'B'.repeat(43));
    await revokeSessionByToken(db, 'not-a-token');

    expect(await resolveSession(db, token)).not.toBeNull();
  });
});

describe('revokeAllForUser', () => {
  it('ends every live session of the user and reports how many', async () => {
    const first = await open();
    const second = await open();
    const alreadyRevoked = await open();
    await revokeSession(db, alreadyRevoked.session.id);

    expect(await revokeAllForUser(db, userId)).toBe(2);

    expect(await resolveSession(db, first.token)).toBeNull();
    expect(await resolveSession(db, second.token)).toBeNull();
  });

  it('can spare one session, for the device where the user just changed the password', async () => {
    const current = await open();
    const other = await open();

    expect(await revokeAllForUser(db, userId, { exceptSessionId: current.session.id })).toBe(1);

    expect(await resolveSession(db, current.token)).not.toBeNull();
    expect(await resolveSession(db, other.token)).toBeNull();
  });

  it('never touches another user’s sessions', async () => {
    const otherUserId = await insertUser(db, { login: 'employee2' });
    const mine = await open();
    const theirs = await createSession(db, otherUserId, 'FULLY_AUTHENTICATED');

    await revokeAllForUser(db, userId);

    expect(await resolveSession(db, mine.token)).toBeNull();
    expect(await resolveSession(db, theirs.token)).not.toBeNull();
  });
});

describe('rotateSession', () => {
  it('replaces the token and stage: the old token dies, the new one works', async () => {
    const old = await open('INITIAL_PASSWORD_CHANGE');

    const fresh = await rotateSession(db, old.session, 'FULLY_AUTHENTICATED');

    expect(fresh.token).not.toBe(old.token);
    expect(await resolveSession(db, old.token)).toBeNull();
    expect((await resolveSession(db, fresh.token))?.session).toMatchObject({
      userId,
      authStage: 'FULLY_AUTHENTICATED',
    });
  });

  it('is all or nothing: if the new session cannot be created, the old one stays valid', async () => {
    const old = await open('INITIAL_PASSWORD_CHANGE');
    // The old session is real but names a user that does not exist, so the insert fails the
    // foreign key after the revoke has already run inside the same transaction.
    const broken = { ...old.session, userId: 'no-such-user' };

    await expect(
      (async () => await rotateSession(db, broken, 'FULLY_AUTHENTICATED'))(),
    ).rejects.toThrow();

    expect(await resolveSession(db, old.token)).not.toBeNull();
  });
});

describe('sessions survive a restart without ever storing the token (SEC-30)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'securedesk-sessions-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('still honours a session after the database is closed and reopened, and stores only its digest', async () => {
    const file = path.join(dir, 'app.db');
    const first = await createDb(file);
    const ownerId = await insertUser(first);
    const { token } = await createSession(first, ownerId, 'FULLY_AUTHENTICATED');
    const persisted = (await first.$client.query('SELECT row_to_json(s) AS row FROM sessions s'))
      .rows;
    await first.$client.end();

    const reopened = await createDb(file);
    const resolved = await resolveSession(reopened, token);
    await reopened.$client.end();

    expect(resolved?.user.id).toBe(ownerId);
    expect(JSON.stringify(persisted)).toContain(hashSessionToken(token));
    expect(JSON.stringify(persisted)).not.toContain(token);
  });
});
