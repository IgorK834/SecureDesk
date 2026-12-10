import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ROLES } from '../../permissions/codes';
import {
  captureError,
  createMigratedDb,
  ensureRole,
  insertUser,
  postgresCode,
} from '../__fixtures__/test-db';
import type { AppDb } from '../connection';
import { users } from '.';

let db: AppDb;
let adminId: string;
let otherId: string;

beforeEach(async () => {
  db = await createMigratedDb();
  adminId = await insertUser(db, { login: 'ADMIN', roleId: ROLES.ADMINISTRATOR });
  otherId = await insertUser(db, { login: 'employee1' });
  await ensureRole(db, ROLES.MANAGER);
});

afterEach(async () => await db.$client.end());

const updateAdmin = async (set: Partial<typeof users.$inferInsert>) =>
  await db
    .update(users)
    .set(set)
    .where(sql`${users.id} = ${adminId}`);

async function expectTriggerRejection(action: () => Promise<unknown>) {
  const error = await captureError(action);
  expect(postgresCode(error)).toBe('23514');
  expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).toMatch(/ADMIN account cannot/);
}

describe('the database protects the ADMIN account (defense in depth behind the service layer)', () => {
  it('SEC-99 rejects deleting ADMIN', async () => {
    await expectTriggerRejection(
      async () => await db.delete(users).where(sql`${users.id} = ${adminId}`),
    );
    expect((await db.select().from(users)).map((row) => row.id)).toContain(adminId);
  });

  it('SEC-99 rejects blocking ADMIN', async () => {
    await expectTriggerRejection(async () => await updateAdmin({ isBlocked: true }));
  });

  it('rejects soft-deleting ADMIN', async () => {
    await expectTriggerRejection(async () => await updateAdmin({ deletedAt: new Date() }));
  });

  it('SEC-99 rejects changing the role of ADMIN', async () => {
    await expectTriggerRejection(async () => await updateAdmin({ roleId: ROLES.MANAGER }));
  });

  it.each([
    ['its display login', { login: 'Admin' }],
    [
      'its normalized login (renaming then deleting would otherwise bypass the delete rule)',
      { loginNormalized: 'renamed' },
    ],
  ])('rejects renaming ADMIN: %s', async (_label, change) => {
    await expectTriggerRejection(async () => await updateAdmin(change));
  });

  it('leaves ADMIN unchanged after every rejected attempt', async () => {
    for (const change of [
      { isBlocked: true },
      { deletedAt: new Date() },
      { roleId: ROLES.MANAGER },
    ]) {
      await captureError(async () => await updateAdmin(change));
    }

    expect(
      (
        await db
          .select()
          .from(users)
          .where(sql`${users.id} = ${adminId}`)
      )[0],
    ).toMatchObject({
      login: 'ADMIN',
      roleId: ROLES.ADMINISTRATOR,
      isBlocked: false,
      deletedAt: null,
    });
  });

  it('still lets ADMIN change its own credentials and names (the forced first-login change)', async () => {
    await updateAdmin({
      passwordHash: 'new-hash',
      mustChangePassword: false,
      temporaryPasswordExpiresAt: null,
      passwordChangedAt: new Date(),
      firstName: 'Changed',
    });

    expect(
      (
        await db
          .select()
          .from(users)
          .where(sql`${users.id} = ${adminId}`)
      )[0],
    ).toMatchObject({
      passwordHash: 'new-hash',
      mustChangePassword: false,
      firstName: 'Changed',
    });
  });

  it('does not restrict any other account', async () => {
    await db
      .update(users)
      .set({
        isBlocked: true,
        roleId: ROLES.MANAGER,
        deletedAt: new Date(),
        login: 'renamed',
        loginNormalized: 'renamed',
      })
      .where(sql`${users.id} = ${otherId}`);
    await db.delete(users).where(sql`${users.id} = ${otherId}`);

    expect(await db.select().from(users)).toHaveLength(1);
  });
});
