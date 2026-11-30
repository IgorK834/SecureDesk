import { eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeClock } from '../../../../../tests/helpers/fake-clock';
import { ensureRole, insertUser } from '../db/__fixtures__/test-db';
import { setUpSharedTestDb } from '../db/__fixtures__/shared-test-db';
import { db } from '../db/client';
import { AUTH_STAGES, type AuthStage, sessions, users } from '../db/schema';
import { seedRbac } from '../db/seeds/rbac';
import { ApiError } from '../http/errors';
import { PERMISSIONS } from '../permissions/codes';
import { sessionCookieName } from './cookie';
import { type GuardOptions, requireStage } from './guards';
import { createSession, revokeSession } from './session-service';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const T0 = new Date('2030-01-01T00:00:00.000Z');

setUpSharedTestDb();
const fakeClock = new FakeClock(T0);
let userId: string;

beforeEach(async () => {
  fakeClock.set(T0);
  fakeClock.install();
  await db.transaction(async (tx) => await seedRbac(tx));
  userId = await insertUser(db);
});

afterEach(() => fakeClock.uninstall());

const open = async (stage: AuthStage = 'FULLY_AUTHENTICATED', forUser: string = userId) =>
  await createSession(db, forUser, stage);

// The two ways routes use the guard: any signed-in stage (me, logout) or a fully authenticated one.
const requireSession = async (request: NextRequest, options?: GuardOptions) =>
  await requireStage(request, AUTH_STAGES, options);
const requireFullSession = async (request: NextRequest, options?: GuardOptions) =>
  await requireStage(request, ['FULLY_AUTHENTICATED'], options);

const requestWith = (token?: string) =>
  new NextRequest('http://localhost:3000/api/anything', {
    headers: token === undefined ? {} : { cookie: `${sessionCookieName()}=${token}` },
  });

async function refusal(action: () => Promise<unknown>): Promise<ApiError> {
  try {
    await action();
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('expected the guard to refuse the request');
}

const lastActivity = async (sessionId: string) =>
  (await db.select().from(sessions).where(eq(sessions.id, sessionId)))[0]?.lastActivityAt;

describe('401 AUTH_REQUIRED: not signed in', () => {
  const expectNotSignedIn = async (action: () => Promise<unknown>) => {
    const error = await refusal(action);
    expect([error.status, error.code, error.message]).toStrictEqual([
      401,
      'AUTH_REQUIRED',
      'Wymagane zalogowanie',
    ]);
  };

  it.each([
    ['has no cookie', () => requestWith()],
    ['carries a malformed token', () => requestWith('not-a-token')],
    ['carries a token that was never issued', () => requestWith('A'.repeat(43))],
    [
      'carries a revoked token',
      async () => {
        const { token, session } = await open();
        await revokeSession(db, session.id);
        return requestWith(token);
      },
    ],
    [
      'carries the token of a session idle for 15 minutes',
      async () => {
        const { token } = await open();
        fakeClock.advance(15 * MINUTE_MS);
        return requestWith(token);
      },
    ],
    [
      'carries the token of a session older than 12 hours',
      async () => {
        const { token, session } = await open();
        fakeClock.advance(11 * HOUR_MS);
        await db
          .update(sessions)
          .set({ lastActivityAt: fakeClock.now() })
          .where(eq(sessions.id, session.id));
        fakeClock.advance(HOUR_MS);
        return requestWith(token);
      },
    ],
    [
      'carries the token of a blocked user',
      async () => {
        const { token } = await open();
        await db.update(users).set({ isBlocked: true }).where(eq(users.id, userId));
        return requestWith(token);
      },
    ],
  ])('every guard answers the same when the request %s', async (_, makeRequest) => {
    const request = await makeRequest();

    await expectNotSignedIn(async () => await requireSession(request));
    await expectNotSignedIn(async () => await requireFullSession(request));
    await expectNotSignedIn(async () => await requireStage(request, ['PASSWORD_EXPIRED']));
  });
});

describe('a valid session', () => {
  it('is admitted by every guard that allows its stage, with the user and permissions', async () => {
    const { token, session } = await open();

    for (const guard of [requireSession, requireFullSession]) {
      const resolved = await guard(requestWith(token));
      expect(resolved.session.id).toBe(session.id);
      expect(resolved.user.id).toBe(userId);
      expect(resolved.permissions).toContain(PERMISSIONS.TICKETS_CREATE);
    }
    expect((await requireStage(requestWith(token), ['FULLY_AUTHENTICATED'])).user.id).toBe(userId);
  });

  // Recording activity is the route wrapper's job (it runs after the checks that follow this
  // one, such as CSRF), so a guard that touched the session itself would count requests the
  // wrapper later refuses. The wrapper's own tests cover the touch.
  it('does not record activity itself: the idle clock is left alone', async () => {
    const { token, session } = await open();
    fakeClock.advance(10 * MINUTE_MS);

    await requireFullSession(requestWith(token));

    expect(await lastActivity(session.id)).toStrictEqual(T0);
  });
});

describe('403 AUTH_PASSWORD_CHANGE_REQUIRED: a password change is still owed', () => {
  it.each<AuthStage>(['INITIAL_PASSWORD_CHANGE', 'PASSWORD_EXPIRED'])(
    'keeps a %s session out of endpoints that need a fully authenticated one',
    async (stage) => {
      const { token } = await open(stage);

      const error = await refusal(async () => await requireFullSession(requestWith(token)));

      expect([error.status, error.code, error.message]).toStrictEqual([
        403,
        'AUTH_PASSWORD_CHANGE_REQUIRED',
        'Wymagana zmiana hasła',
      ]);
    },
  );

  it.each<AuthStage>(['INITIAL_PASSWORD_CHANGE', 'PASSWORD_EXPIRED'])(
    'still lets a %s session through the endpoints open to every stage (me, logout)',
    async (stage) => {
      const { token } = await open(stage);

      expect((await requireSession(requestWith(token))).session.authStage).toBe(stage);
    },
  );

  it('lets each restricted stage use only the endpoint made for it', async () => {
    const initial = await open('INITIAL_PASSWORD_CHANGE');
    const expired = await open('PASSWORD_EXPIRED');

    await expect(
      (async () => await requireStage(requestWith(initial.token), ['INITIAL_PASSWORD_CHANGE']))(),
    ).resolves.toBeDefined();
    expect(
      (await refusal(() => requireStage(requestWith(expired.token), ['INITIAL_PASSWORD_CHANGE'])))
        .code,
    ).toBe('AUTH_PASSWORD_CHANGE_REQUIRED');
    await expect(
      (async () => await requireStage(requestWith(expired.token), ['PASSWORD_EXPIRED']))(),
    ).resolves.toBeDefined();
  });

  it('answers AUTH_FORBIDDEN, not "change your password", when a fully authenticated session calls a restricted-stage endpoint', async () => {
    const { token } = await open('FULLY_AUTHENTICATED');

    const error = await refusal(
      async () => await requireStage(requestWith(token), ['INITIAL_PASSWORD_CHANGE']),
    );

    expect([error.status, error.code, error.message]).toStrictEqual([
      403,
      'AUTH_FORBIDDEN',
      'Brak uprawnień',
    ]);
  });
});

describe('403 AUTH_FORBIDDEN: the role does not grant the permission', () => {
  it('admits a role that has the permission', async () => {
    const { token } = await open();

    await expect(
      (async () =>
        await requireFullSession(requestWith(token), { permission: PERMISSIONS.TICKETS_CREATE }))(),
    ).resolves.toBeDefined();
  });

  it('refuses a role that lacks it', async () => {
    const { token } = await open();

    const error = await refusal(
      async () =>
        await requireFullSession(requestWith(token), { permission: PERMISSIONS.USERS_CREATE }),
    );

    expect([error.status, error.code]).toStrictEqual([403, 'AUTH_FORBIDDEN']);
  });

  it('admits a role that has at least one permission of a list, and refuses one that has none', async () => {
    const { token } = await open();

    await expect(
      (async () =>
        await requireFullSession(requestWith(token), {
          permission: [PERMISSIONS.USERS_CREATE, PERMISSIONS.TICKETS_CREATE],
        }))(),
    ).resolves.toBeDefined();
    const error = await refusal(
      async () =>
        await requireFullSession(requestWith(token), {
          permission: [PERMISSIONS.USERS_CREATE, PERMISSIONS.USERS_READ],
        }),
    );
    expect(error.code).toBe('AUTH_FORBIDDEN');
  });

  it('refuses everyone when the list of permissions is empty (deny by default)', async () => {
    const { token } = await open();

    expect(
      (await refusal(async () => await requireFullSession(requestWith(token), { permission: [] })))
        .code,
    ).toBe('AUTH_FORBIDDEN');
  });

  it('refuses a role that has no permissions at all', async () => {
    const memberId = await insertUser(db, {
      login: 'member1',
      roleId: await ensureRole(db, 'no-permissions'),
    });
    const { token } = await open('FULLY_AUTHENTICATED', memberId);

    const error = await refusal(
      async () =>
        await requireFullSession(requestWith(token), { permission: PERMISSIONS.TICKETS_CREATE }),
    );

    expect(error.code).toBe('AUTH_FORBIDDEN');
  });

  it('reports a pending password change before a missing permission', async () => {
    const { token } = await open('INITIAL_PASSWORD_CHANGE');

    const error = await refusal(
      async () =>
        await requireFullSession(requestWith(token), { permission: PERMISSIONS.USERS_CREATE }),
    );

    expect(error.code).toBe('AUTH_PASSWORD_CHANGE_REQUIRED');
  });
});

describe('a refused request never extends a session', () => {
  // If refusals counted as activity, anyone holding an old cookie could keep a session alive
  // forever by hammering an endpoint they are not allowed to use.
  it.each([
    [
      'wrong stage',
      async (token: string) => await requireFullSession(requestWith(token)),
      'INITIAL_PASSWORD_CHANGE' as const,
    ],
    [
      'missing permission',
      async (token: string) =>
        await requireFullSession(requestWith(token), { permission: PERMISSIONS.USERS_CREATE }),
      'FULLY_AUTHENTICATED' as const,
    ],
  ])(
    '(%s): last activity stays put and the idle timeout still fires',
    async (_, attempt, stage) => {
      const { token, session } = await open(stage);
      fakeClock.advance(10 * MINUTE_MS);

      await expect((async () => await attempt(token))()).rejects.toThrow(ApiError);
      expect(await lastActivity(session.id)).toStrictEqual(T0);

      // 16 minutes after the last real activity, only 6 after the refused request.
      fakeClock.advance(6 * MINUTE_MS);
      expect((await refusal(async () => await requireSession(requestWith(token)))).code).toBe(
        'AUTH_REQUIRED',
      );
    },
  );

  it('does not touch the stored session when the token is unknown', async () => {
    const { session } = await open();

    await expect((async () => await requireSession(requestWith('A'.repeat(43))))()).rejects.toThrow(
      ApiError,
    );

    expect(await lastActivity(session.id)).toStrictEqual(T0);
  });
});
