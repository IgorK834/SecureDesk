import { eq } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ApiClient, createApiClient } from '../../../../../../../tests/helpers/api-client';
import { FakeClock } from '../../../../../../../tests/helpers/fake-clock';
import { hashPassword } from '../../../../server/auth/password-hasher';
import { seedWorld, signInAs } from '../../../../server/db/__fixtures__/seeded-world';
import { setUpSharedTestDb } from '../../../../server/db/__fixtures__/shared-test-db';
import { db } from '../../../../server/db/client';
import {
  type AuthStage,
  securityEvents,
  securitySettings,
  sessions,
  users,
} from '../../../../server/db/schema';
import { seedSecuritySettings } from '../../../../server/db/seeds/security-settings';
import * as changePasswordRoute from '../../auth/change-password/route';
import * as loginRoute from '../../auth/login/route';
import * as meRoute from '../../auth/me/route';
import { readSecuritySettings } from '../../../../server/security/settings';
import { verifyCaptchaOrThrow } from '../../../../server/security/captcha';
import * as settingsRoute from './route';

vi.mock('../../../../server/security/captcha', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../server/security/captcha')>();
  return { ...actual, verifyCaptchaOrThrow: vi.fn(() => Promise.resolve()) };
});

// The security settings API end to end: real route handlers, real sessions and cookies, a real
// (in-memory) database. Two things matter and are tested separately: who may read and change the
// settings and what is refused, and that a change is then observable in the behaviour it governs
// (password rules, session expiry, password expiry), on the very next request.

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const T0 = new Date('2030-01-01T00:00:00.000Z');

setUpSharedTestDb();
const fakeClock = new FakeClock(T0);
let ids: Record<string, string>;

beforeEach(async () => {
  fakeClock.set(T0);
  fakeClock.install();
  ids = await seedWorld(db);
  await db.transaction(async (tx) => await seedSecuritySettings(tx)); // as `npm run db:seed` leaves the database
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.mocked(verifyCaptchaOrThrow).mockResolvedValue();
});

afterEach(() => {
  fakeClock.uninstall();
  vi.restoreAllMocks();
});

const NOT_SIGNED_IN = '{"error":{"code":"AUTH_REQUIRED","message":"Wymagane zalogowanie"}}';
const FORBIDDEN = '{"error":{"code":"AUTH_FORBIDDEN","message":"Brak uprawnień"}}';
const INVALID = '{"error":{"code":"VALIDATION_ERROR","message":"Nieprawidłowe dane żądania"}}';
const PASSWORD_CHANGE = '"code":"AUTH_PASSWORD_CHANGE_REQUIRED"';

const DEFAULTS = {
  minPasswordLength: 12,
  rejectPersonalDataInPassword: false,
  passwordMaxAgeDays: null,
  sessionIdleTimeoutMinutes: 15,
  maxFailedLoginAttempts: 5,
  ipFailedAttemptLimit: 20,
  sprayingDistinctLoginThreshold: 8,
  securityEventRetentionDays: 90,
};

/** What a response carries: exactly the eight settings, nothing about who changed them. */
const SETTINGS_KEYS = [
  'ipFailedAttemptLimit',
  'maxFailedLoginAttempts',
  'minPasswordLength',
  'passwordMaxAgeDays',
  'rejectPersonalDataInPassword',
  'securityEventRetentionDays',
  'sessionIdleTimeoutMinutes',
  'sprayingDistinctLoginThreshold',
];

const asUser = async (
  login?: string,
  stage: AuthStage = 'FULLY_AUTHENTICATED',
): Promise<ApiClient> => {
  const client = createApiClient();
  if (login) client.signIn(await signInAs(db, ids[login] as string, stage));
  return client;
};

const apiGet = (c: ApiClient) => c.get(settingsRoute, '/api/admin/security-settings');
const apiPatch = (c: ApiClient, json: unknown) =>
  c.patch(settingsRoute, '/api/admin/security-settings', { json });
const apiMe = (c: ApiClient) => c.get(meRoute, '/api/auth/me');
const apiChangePassword = (c: ApiClient, newPassword: string, currentPassword = REGULAR) =>
  c.post(changePasswordRoute, '/api/auth/change-password', {
    json: { currentPassword, newPassword, confirmNewPassword: newPassword },
  });
const apiLogin = (login: string, password: string) =>
  createApiClient().post(loginRoute, '/api/auth/login', { json: { login, password } });

const body = async (response: Response) => JSON.parse(await response.text());
const storedRow = async () => (await db.select().from(securitySettings))[0];
/** Sets some settings the way the administrator would, and insists that it worked. */
async function configure(patch: Record<string, unknown>) {
  const response = await apiPatch(await asUser('ADMIN'), patch);
  expect(response.status).toBe(200);
}

// ---------------------------------------------------------------------------------------------

describe('GET /api/admin/security-settings', () => {
  it('lets the Administrator read the eight settings, uncacheable', async () => {
    const response = await apiGet(await asUser('ADMIN'));

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const settings = await body(response);
    expect(Object.keys(settings).sort()).toStrictEqual(SETTINGS_KEYS);
    expect(settings).toStrictEqual(DEFAULTS);
  });

  it('reads the defaults from a database that has no settings row at all', async () => {
    await db.delete(securitySettings);

    const response = await apiGet(await asUser('ADMIN'));

    expect(await body(response)).toStrictEqual(DEFAULTS);
  });

  it('reads what is stored, at the moment of the request', async () => {
    const admin = await asUser('ADMIN');
    expect(await body(await apiGet(admin))).toStrictEqual(DEFAULTS);

    await db
      .update(securitySettings)
      .set({ minPasswordLength: 18, passwordMaxAgeDays: 60, rejectPersonalDataInPassword: true });

    expect(await body(await apiGet(admin))).toStrictEqual({
      ...DEFAULTS,
      minPasswordLength: 18,
      rejectPersonalDataInPassword: true,
      passwordMaxAgeDays: 60,
    });
  });

  it.each(['manager1', 'manager2', 'employee1', 'employee2', 'guest1', 'guest2'])(
    '%s receives 403 and learns nothing about the settings',
    async (login) => {
      const response = await apiGet(await asUser(login));

      expect(response.status).toBe(403);
      expect(await response.text()).toBe(FORBIDDEN);
    },
  );

  it('answers an anonymous caller with 401', async () => {
    const response = await apiGet(await asUser());

    expect(response.status).toBe(401);
    expect(await response.text()).toBe(NOT_SIGNED_IN);
  });

  it('refuses an Administrator session that must still change its password', async () => {
    const response = await apiGet(await asUser('ADMIN', 'INITIAL_PASSWORD_CHANGE'));

    expect(response.status).toBe(403);
    expect(await response.text()).toContain(PASSWORD_CHANGE);
  });
});

describe('PATCH /api/admin/security-settings: what it changes', () => {
  it.each([
    ['minPasswordLength', 16],
    ['rejectPersonalDataInPassword', true],
    ['passwordMaxAgeDays', 90],
    ['sessionIdleTimeoutMinutes', 30],
    ['maxFailedLoginAttempts', 3],
    ['ipFailedAttemptLimit', 100],
    ['sprayingDistinctLoginThreshold', 25],
    ['securityEventRetentionDays', 30],
  ])('changes %s, answers with all eight and leaves the others alone', async (key, value) => {
    const response = await apiPatch(await asUser('ADMIN'), { [key]: value });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const settings = await body(response);
    expect(Object.keys(settings).sort()).toStrictEqual(SETTINGS_KEYS);
    expect(settings).toStrictEqual({ ...DEFAULTS, [key]: value });
  });

  it('returns the persisted values on the next GET', async () => {
    const admin = await asUser('ADMIN');
    const patch = {
      minPasswordLength: 20,
      rejectPersonalDataInPassword: true,
      passwordMaxAgeDays: 45,
      sessionIdleTimeoutMinutes: 5,
      maxFailedLoginAttempts: 8,
      ipFailedAttemptLimit: 60,
      sprayingDistinctLoginThreshold: 12,
      securityEventRetentionDays: 180,
    };

    await apiPatch(admin, patch);

    expect(await body(await apiGet(await asUser('ADMIN')))).toStrictEqual(patch);
    expect(await storedRow()).toMatchObject(patch);
  });

  it('keeps what an earlier change set when a later one names other settings', async () => {
    const admin = await asUser('ADMIN');
    await apiPatch(admin, { minPasswordLength: 20, sessionIdleTimeoutMinutes: 5 });

    await apiPatch(admin, { rejectPersonalDataInPassword: true });

    expect(await body(await apiGet(admin))).toStrictEqual({
      ...DEFAULTS,
      minPasswordLength: 20,
      sessionIdleTimeoutMinutes: 5,
      rejectPersonalDataInPassword: true,
    });
  });

  it('turns password expiry off again with null', async () => {
    const admin = await asUser('ADMIN');
    await apiPatch(admin, { passwordMaxAgeDays: 90 });

    const response = await apiPatch(admin, { passwordMaxAgeDays: null });

    expect((await body(response)).passwordMaxAgeDays).toBeNull();
    expect((await storedRow())?.passwordMaxAgeDays).toBeNull();
  });

  it('accepts the limits themselves', async () => {
    const admin = await asUser('ADMIN');

    for (const patch of [
      { minPasswordLength: 12, passwordMaxAgeDays: 1, sessionIdleTimeoutMinutes: 1 },
      { minPasswordLength: 128, passwordMaxAgeDays: 3650, sessionIdleTimeoutMinutes: 1440 },
      {
        maxFailedLoginAttempts: 3,
        ipFailedAttemptLimit: 5,
        sprayingDistinctLoginThreshold: 3,
        securityEventRetentionDays: 7,
      },
      {
        maxFailedLoginAttempts: 20,
        ipFailedAttemptLimit: 500,
        sprayingDistinctLoginThreshold: 50,
        securityEventRetentionDays: 365,
      },
    ]) {
      expect((await apiPatch(admin, patch)).status).toBe(200);
    }
  });

  it('is repeatable: sending the same values again succeeds and changes nothing', async () => {
    const admin = await asUser('ADMIN');
    await apiPatch(admin, { minPasswordLength: 16 });

    const again = await apiPatch(admin, { minPasswordLength: 16 });

    expect(again.status).toBe(200);
    expect((await body(again)).minPasswordLength).toBe(16);
  });

  it('records which administrator changed the settings, and when', async () => {
    fakeClock.set(new Date('2030-03-04T05:06:07.000Z'));

    await apiPatch(await asUser('ADMIN'), { minPasswordLength: 16 });

    expect(await storedRow()).toMatchObject({
      updatedBy: ids.ADMIN,
      updatedAt: new Date('2030-03-04T05:06:07.000Z'),
    });
  });

  it('works on a database that has no settings row yet, creating it', async () => {
    await db.delete(securitySettings);

    const response = await apiPatch(await asUser('ADMIN'), { sessionIdleTimeoutMinutes: 5 });

    expect(await body(response)).toStrictEqual({ ...DEFAULTS, sessionIdleTimeoutMinutes: 5 });
    expect(await db.select().from(securitySettings)).toHaveLength(1);
  });
});

describe('PATCH /api/admin/security-settings: what it refuses', () => {
  // The refusal is the same whatever was wrong, and the settings are exactly as they were.
  const refused = async (response: Response, status = 400) => {
    expect(response.status).toBe(status);
    expect(await response.text()).toBe(
      status === 415
        ? '{"error":{"code":"UNSUPPORTED_MEDIA_TYPE","message":"Wymagany Content-Type application/json"}}'
        : INVALID,
    );
  };

  it.each([
    ['a minimum length of 11 (the floor is 12)', { minPasswordLength: 11 }],
    ['a minimum length of 0', { minPasswordLength: 0 }],
    ['a negative minimum length', { minPasswordLength: -1 }],
    ['a minimum length of 129', { minPasswordLength: 129 }],
    ['a fractional minimum length', { minPasswordLength: 12.5 }],
    ['a minimum length written as text', { minPasswordLength: '12' }],
    ['a null minimum length', { minPasswordLength: null }],
    ['an idle timeout of 0', { sessionIdleTimeoutMinutes: 0 }],
    ['a negative idle timeout', { sessionIdleTimeoutMinutes: -1 }],
    ['an idle timeout of 1441', { sessionIdleTimeoutMinutes: 1441 }],
    ['a fractional idle timeout', { sessionIdleTimeoutMinutes: 0.5 }],
    ['SEC-37 a failed-attempt limit of 2', { maxFailedLoginAttempts: 2 }],
    ['SEC-37 a failed-attempt limit of 21', { maxFailedLoginAttempts: 21 }],
    ['a failed-attempt limit written as text', { maxFailedLoginAttempts: '5' }],
    ['an IP limit of 4', { ipFailedAttemptLimit: 4 }],
    ['an IP limit of 501', { ipFailedAttemptLimit: 501 }],
    ['a spraying threshold of 2', { sprayingDistinctLoginThreshold: 2 }],
    ['a spraying threshold of 51', { sprayingDistinctLoginThreshold: 51 }],
    ['an event retention of 6 days', { securityEventRetentionDays: 6 }],
    ['an event retention of 366 days', { securityEventRetentionDays: 366 }],
    ['a maximum password age of 0', { passwordMaxAgeDays: 0 }],
    ['a maximum password age of 3651', { passwordMaxAgeDays: 3651 }],
    ['a personal-data flag written as text', { rejectPersonalDataInPassword: 'yes' }],
    ['an unknown key', { minPasswordLength: 12, somethingElse: true }],
    ['only an unknown key', { passwordPolicy: 'strict' }],
    ['an attempt to set who changed the settings', { updatedBy: 'someone-else' }],
    ['an attempt to set when they changed', { updatedAt: '2000-01-01T00:00:00.000Z' }],
    ['an attempt to name the row', { id: 2, minPasswordLength: 12 }],
    ['an empty object', {}],
    ['an array', [{ minPasswordLength: 12 }]],
    ['null', null],
    [
      'a valid setting next to an invalid one',
      { sessionIdleTimeoutMinutes: 5, minPasswordLength: 11 },
    ],
  ])('refuses %s and changes nothing', async (_why, patch) => {
    const before = await storedRow();

    await refused(await apiPatch(await asUser('ADMIN'), patch));

    expect(await storedRow()).toStrictEqual(before);
  });

  it('refuses a body that is not JSON, and one that does not say it is', async () => {
    const admin = await asUser('ADMIN');
    const before = await storedRow();

    await refused(
      await admin.patch(settingsRoute, '/api/admin/security-settings', {
        body: '{"minPasswordLength": ',
        headers: { 'content-type': 'application/json' },
      }),
    );
    await refused(
      await admin.patch(settingsRoute, '/api/admin/security-settings', {
        body: 'minPasswordLength=16',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      }),
      415,
    );
    await refused(
      await admin.patch(settingsRoute, '/api/admin/security-settings', {
        body: '{"minPasswordLength":16}',
        headers: { 'content-type': 'text/plain' },
      }),
      415,
    );
    await refused(await admin.patch(settingsRoute, '/api/admin/security-settings'), 415);

    expect(await storedRow()).toStrictEqual(before);
  });

  it.each(['manager1', 'employee1', 'guest1'])(
    '%s receives 403 and the settings do not change',
    async (login) => {
      const before = await storedRow();

      const response = await apiPatch(await asUser(login), { minPasswordLength: 20 });

      expect(response.status).toBe(403);
      expect(await response.text()).toBe(FORBIDDEN);
      expect(await storedRow()).toStrictEqual(before);
    },
  );

  it('answers an anonymous caller with 401 and changes nothing', async () => {
    const before = await storedRow();

    const response = await apiPatch(await asUser(), { minPasswordLength: 20 });

    expect(response.status).toBe(401);
    expect(await response.text()).toBe(NOT_SIGNED_IN);
    expect(await storedRow()).toStrictEqual(before);
  });

  it('refuses an Administrator session that must still change its password', async () => {
    const before = await storedRow();

    const response = await apiPatch(await asUser('ADMIN', 'INITIAL_PASSWORD_CHANGE'), {
      minPasswordLength: 20,
    });

    expect(response.status).toBe(403);
    expect(await response.text()).toContain(PASSWORD_CHANGE);
    expect(await storedRow()).toStrictEqual(before);
  });
});

// ---------------------------------------------------------------------------------------------
// A change must be observable in the behaviour it governs, on the next request (SEC-23). Each
// test changes a setting through the API and then exercises the real flow it controls.
// ---------------------------------------------------------------------------------------------

const REGULAR = 'Correct horse battery staple 7!';
let regularHash: string;
beforeAll(async () => {
  regularHash = await hashPassword(REGULAR);
});

/** Gives employee1 (Katarzyna Wiśniewska) a password it can really use, last changed `ageMs` ago. */
const givePassword = async (ageMs = DAY_MS) =>
  await db
    .update(users)
    .set({
      passwordHash: regularHash,
      passwordChangedAt: new Date(T0.getTime() - ageMs),
      mustChangePassword: false,
    })
    .where(eq(users.id, ids.employee1 as string));

describe('the personal-data rule (rejectPersonalDataInPassword)', () => {
  // Contains the first name, in other letter case, inside an otherwise acceptable passphrase.
  const WITH_FIRST_NAME = 'My katarzyna passphrase 2030';
  const WITH_LAST_NAME = 'Quiet WIŚNIEWSKA river 2030';
  beforeEach(async () => await givePassword());

  it('is off by default: a password containing the first name is accepted', async () => {
    const response = await apiChangePassword(await asUser('employee1'), WITH_FIRST_NAME);

    expect(response.status).toBe(200);
  });

  it('turning it on makes a password containing the first name fail validation', async () => {
    await configure({ rejectPersonalDataInPassword: true });

    const response = await apiChangePassword(await asUser('employee1'), WITH_FIRST_NAME);

    expect(response.status).toBe(400);
    const error = (await body(response)).error;
    expect(error.code).toBe('PASSWORD_POLICY_VIOLATION');
    expect(error.details.violations).toStrictEqual(['CONTAINS_FIRST_NAME']);
  });

  it('turning it on also covers the last name', async () => {
    await configure({ rejectPersonalDataInPassword: true });

    const response = await apiChangePassword(await asUser('employee1'), WITH_LAST_NAME);

    expect((await body(response)).error.details.violations).toStrictEqual(['CONTAINS_LAST_NAME']);
  });

  it('turning it off again makes the same password pass the personal-data rule', async () => {
    await configure({ rejectPersonalDataInPassword: true });
    const employee = await asUser('employee1');
    expect((await apiChangePassword(employee, WITH_FIRST_NAME)).status).toBe(400);

    await configure({ rejectPersonalDataInPassword: false });
    const response = await apiChangePassword(employee, WITH_FIRST_NAME);

    expect(response.status).toBe(200);
  });

  it('does not reject a password that contains no personal data, whatever the setting', async () => {
    await configure({ rejectPersonalDataInPassword: true });

    const response = await apiChangePassword(await asUser('employee1'), 'A brand new passphrase 1');

    expect(response.status).toBe(200);
  });
});

describe('the minimum password length (minPasswordLength)', () => {
  const SIXTEEN = 'Quiet river blue'; // 16 characters, acceptable at the default of 12
  const TWENTY = 'Quiet river blue sky'; // 20 characters
  beforeEach(async () => await givePassword());

  it('accepts the 16-character password at the default minimum', async () => {
    expect(SIXTEEN).toHaveLength(16);

    const response = await apiChangePassword(await asUser('employee1'), SIXTEEN);

    expect(response.status).toBe(200);
  });

  it('raising it makes the next password change enforce the new length', async () => {
    await configure({ minPasswordLength: 20 });

    const response = await apiChangePassword(await asUser('employee1'), SIXTEEN);

    expect(response.status).toBe(400);
    expect((await body(response)).error.details.violations).toStrictEqual(['TOO_SHORT']);
  });

  it('accepts a password of exactly the new minimum', async () => {
    expect(TWENTY).toHaveLength(20);
    await configure({ minPasswordLength: 20 });

    const response = await apiChangePassword(await asUser('employee1'), TWENTY);

    expect(response.status).toBe(200);
  });

  it('lowering it back to 12 accepts the shorter password again', async () => {
    await configure({ minPasswordLength: 20 });
    const employee = await asUser('employee1');
    expect((await apiChangePassword(employee, SIXTEEN)).status).toBe(400);

    await configure({ minPasswordLength: 12 });

    expect((await apiChangePassword(employee, SIXTEEN)).status).toBe(200);
  });

  it('cannot be lowered below 12, so no password shorter than 12 is ever accepted', async () => {
    const weaken = await apiPatch(await asUser('ADMIN'), { minPasswordLength: 11 });

    expect(weaken.status).toBe(400);
    const response = await apiChangePassword(await asUser('employee1'), 'Eleven char');
    expect((await body(response)).error.details.violations).toContain('TOO_SHORT');
  });
});

describe('the idle timeout (sessionIdleTimeoutMinutes, SEC-23)', () => {
  it('lowering it expires a session that is already open, on its next request', async () => {
    const employee = await asUser('employee1'); // opened at T0, idle limit 15 minutes
    fakeClock.advance(10 * MINUTE_MS);
    expect((await apiMe(employee)).status).toBe(200); // control: alive after 10 idle minutes
    fakeClock.advance(10 * MINUTE_MS); // 10 minutes idle again

    await configure({ sessionIdleTimeoutMinutes: 5 });
    const response = await apiMe(employee);

    expect(response.status).toBe(401);
    expect(await response.text()).toBe(NOT_SIGNED_IN);
  });

  it('is enforced to the millisecond: alive just under the new limit, dead at it', async () => {
    const justUnder = await asUser('employee1');
    const atLimit = await asUser('guest1');
    await configure({ sessionIdleTimeoutMinutes: 5 });

    fakeClock.advance(5 * MINUTE_MS - 1);
    expect((await apiMe(justUnder)).status).toBe(200);
    fakeClock.advance(1);
    expect((await apiMe(atLimit)).status).toBe(401);
  });

  it('leaves a session that was active within the new limit alone', async () => {
    const employee = await asUser('employee1');
    fakeClock.advance(10 * MINUTE_MS);
    await apiMe(employee); // activity at +10 minutes
    fakeClock.advance(2 * MINUTE_MS);

    await configure({ sessionIdleTimeoutMinutes: 5 });

    expect((await apiMe(employee)).status).toBe(200);
  });

  it('raising it keeps a session alive that the old limit would have ended', async () => {
    const employee = await asUser('employee1');
    fakeClock.advance(14 * MINUTE_MS);
    await configure({ sessionIdleTimeoutMinutes: 60 }); // the administrator is active at +14

    fakeClock.advance(6 * MINUTE_MS); // employee idle for 20 minutes: dead under the old 15

    expect((await apiMe(employee)).status).toBe(200);
  });

  it('without the change that same session is dead, which is what makes the test above prove something', async () => {
    const employee = await asUser('employee1');
    fakeClock.advance(20 * MINUTE_MS);

    expect((await apiMe(employee)).status).toBe(401);
  });

  it('raising it does not bring back a session that was already found expired', async () => {
    const employee = await asUser('employee1');
    fakeClock.advance(10 * MINUTE_MS);
    await configure({ sessionIdleTimeoutMinutes: 5 });
    expect((await apiMe(employee)).status).toBe(401); // found expired, and ended for good

    await configure({ sessionIdleTimeoutMinutes: 60 });

    expect((await apiMe(employee)).status).toBe(401);
    const rows = await db
      .select()
      .from(sessions)
      .where(eq(sessions.userId, ids.employee1 as string));
    expect(rows.every((s) => s.revokedAt !== null)).toBe(true);
  });

  it('applies to the administrator too: a very short limit ends their own session', async () => {
    const admin = await asUser('ADMIN');
    await apiPatch(admin, { sessionIdleTimeoutMinutes: 1 });

    fakeClock.advance(MINUTE_MS);

    expect((await apiGet(admin)).status).toBe(401);
  });
});

describe('the maximum password age (passwordMaxAgeDays)', () => {
  const loginStage = async () => (await body(await apiLogin('employee1', REGULAR))).authStage;

  it('is off by default: a login with a very old password is fully authenticated', async () => {
    await givePassword(1000 * DAY_MS);

    expect(await loginStage()).toBe('FULLY_AUTHENTICATED');
  });

  it('setting it makes a login with an older password a PASSWORD_EXPIRED session', async () => {
    await givePassword(100 * DAY_MS);
    await configure({ passwordMaxAgeDays: 90 });

    const response = await apiLogin('employee1', REGULAR);

    expect(response.status).toBe(200);
    expect((await body(response)).authStage).toBe('PASSWORD_EXPIRED');
  });

  it('that session really is limited to what an expired password may do', async () => {
    await givePassword(100 * DAY_MS);
    await configure({ passwordMaxAgeDays: 90 });
    const employee = createApiClient();
    await employee.post(loginRoute, '/api/auth/login', {
      json: { login: 'employee1', password: REGULAR },
    });

    expect((await body(await apiMe(employee))).authStage).toBe('PASSWORD_EXPIRED');
    expect((await apiGet(employee)).status).toBe(403);
  });

  it('a login with a password newer than the limit is fully authenticated', async () => {
    await givePassword(10 * DAY_MS);
    await configure({ passwordMaxAgeDays: 90 });

    expect(await loginStage()).toBe('FULLY_AUTHENTICATED');
  });

  it('counts strictly more than the limit as expired: exactly 90 days old is still fine', async () => {
    await givePassword(90 * DAY_MS);
    await configure({ passwordMaxAgeDays: 90 });
    expect(await loginStage()).toBe('FULLY_AUTHENTICATED');

    await givePassword(90 * DAY_MS + 1);
    expect(await loginStage()).toBe('PASSWORD_EXPIRED');
  });

  it('null disables it again', async () => {
    await givePassword(100 * DAY_MS);
    await configure({ passwordMaxAgeDays: 90 });
    expect(await loginStage()).toBe('PASSWORD_EXPIRED');

    await configure({ passwordMaxAgeDays: null });

    expect(await loginStage()).toBe('FULLY_AUTHENTICATED');
  });

  it('raising it lets the same old password in again', async () => {
    await givePassword(100 * DAY_MS);
    await configure({ passwordMaxAgeDays: 90 });
    expect(await loginStage()).toBe('PASSWORD_EXPIRED');

    await configure({ passwordMaxAgeDays: 120 });

    expect(await loginStage()).toBe('FULLY_AUTHENTICATED');
  });

  it('applies at the next login: a session that is already open keeps its stage', async () => {
    await givePassword(100 * DAY_MS);
    const employee = createApiClient();
    await employee.post(loginRoute, '/api/auth/login', {
      json: { login: 'employee1', password: REGULAR },
    });

    await configure({ passwordMaxAgeDays: 1 });

    expect((await body(await apiMe(employee))).authStage).toBe('FULLY_AUTHENTICATED');
  });
});

describe('the login-protection settings (Module 2, SEC-37)', () => {
  const events = async () => await db.select().from(securityEvents);

  it('saves all eight settings in one request and reads them back', async () => {
    const all = {
      minPasswordLength: 14,
      rejectPersonalDataInPassword: true,
      passwordMaxAgeDays: 120,
      sessionIdleTimeoutMinutes: 20,
      maxFailedLoginAttempts: 10,
      ipFailedAttemptLimit: 250,
      sprayingDistinctLoginThreshold: 30,
      securityEventRetentionDays: 200,
    };

    const patched = await apiPatch(await asUser('ADMIN'), all);

    expect(await body(patched)).toStrictEqual(all);
    expect(await body(await apiGet(await asUser('ADMIN')))).toStrictEqual(all);
  });

  it('applies a new failed-attempt limit to the very next read, with no cache in between', async () => {
    expect((await readSecuritySettings(db)).maxFailedLoginAttempts).toBe(5);

    await configure({ maxFailedLoginAttempts: 12 });

    expect((await readSecuritySettings(db)).maxFailedLoginAttempts).toBe(12);
    await configure({ maxFailedLoginAttempts: 3 });
    expect((await readSecuritySettings(db)).maxFailedLoginAttempts).toBe(3);
  });

  it('refuses every limit outside its range, and the database would too', async () => {
    const outOfRange = [
      { maxFailedLoginAttempts: 2 },
      { maxFailedLoginAttempts: 21 },
      { ipFailedAttemptLimit: 4 },
      { ipFailedAttemptLimit: 501 },
      { sprayingDistinctLoginThreshold: 2 },
      { sprayingDistinctLoginThreshold: 51 },
      { securityEventRetentionDays: 6 },
      { securityEventRetentionDays: 366 },
    ];

    for (const patch of outOfRange) {
      expect((await apiPatch(await asUser('ADMIN'), patch)).status, JSON.stringify(patch)).toBe(
        400,
      );
      await expect(
        (async () => await db.update(securitySettings).set(patch))(),
        JSON.stringify(patch),
      ).rejects.toThrow();
    }
    expect(await storedRow()).toMatchObject(DEFAULTS);
  });

  it.each(['manager1', 'employee1', 'guest1'])(
    '%s may neither read nor change them (403)',
    async (login) => {
      expect((await apiGet(await asUser(login))).status).toBe(403);
      expect((await apiPatch(await asUser(login), { maxFailedLoginAttempts: 10 })).status).toBe(
        403,
      );
      expect(await storedRow()).toMatchObject(DEFAULTS);
      expect(await events()).toHaveLength(0);
    },
  );

  it('records one SECURITY_SETTINGS_CHANGED event naming the keys and the administrator, not the values', async () => {
    const response = await (
      await asUser('ADMIN')
    ).patch(settingsRoute, '/api/admin/security-settings', {
      json: { maxFailedLoginAttempts: 7, securityEventRetentionDays: 31 },
      headers: { 'user-agent': 'Vitest/1' },
    });

    expect(response.status).toBe(200);
    expect(await events()).toMatchObject([
      {
        type: 'SECURITY_SETTINGS_CHANGED',
        severity: 'INFO',
        userId: ids.ADMIN,
        userAgent: 'Vitest/1',
        alertStatus: 'NONE',
      },
    ]);
    expect(JSON.parse(((await events())[0] as { details: string }).details)).toStrictEqual({
      adminId: ids.ADMIN,
      changedKeys: ['maxFailedLoginAttempts', 'securityEventRetentionDays'],
    });
  });

  it('records no event for a refused change', async () => {
    await apiPatch(await asUser('ADMIN'), { maxFailedLoginAttempts: 2 });
    await apiPatch(await asUser('ADMIN'), {});

    expect(await events()).toHaveLength(0);
  });
});
