import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PERMISSIONS, ROLES } from '../../permissions/codes';
import { ROLE_PERMISSIONS } from '../../permissions/matrix';
import { createMigratedDb } from '../__fixtures__/test-db';
import type { AppDb } from '../connection';
import { permissions, rolePermissions, roles } from '../schema';
import { seedRbac } from './rbac';

let db: AppDb;

beforeEach(async () => {
  db = await createMigratedDb();
});

afterEach(async () => await db.$client.end());

const seed = async () => await db.transaction(async (tx) => await seedRbac(tx));

// The role -> permission codes that the database really grants, read through the joins the
// application itself relies on (not from the raw link table), grouped per role id.
async function grantedByRole(): Promise<Record<string, string[]>> {
  const rows = await db
    .select({ role: roles.id, code: permissions.code })
    .from(rolePermissions)
    .innerJoin(roles, eq(roles.id, rolePermissions.roleId))
    .innerJoin(permissions, eq(permissions.id, rolePermissions.permissionId));
  const grouped: Record<string, string[]> = {};
  for (const { role, code } of rows) (grouped[role] ??= []).push(code);
  for (const codes of Object.values(grouped)) codes.sort();
  return grouped;
}

const expectedByRole = () =>
  Object.fromEntries(
    Object.entries(ROLE_PERMISSIONS).map(([role, codes]) => [role, [...codes].sort()]),
  );

const snapshot = async () => ({
  roles: await db.select().from(roles).orderBy(roles.id),
  permissions: await db.select().from(permissions).orderBy(permissions.id),
  links: await db
    .select()
    .from(rolePermissions)
    .orderBy(rolePermissions.roleId, rolePermissions.permissionId),
});

describe('seedRbac', () => {
  it('makes the role_permissions join in the database equal ROLE_PERMISSIONS exactly', async () => {
    await seed();

    expect(await grantedByRole()).toEqual(expectedByRole());
  });

  it('creates the four roles and the 15 permissions', async () => {
    await seed();

    expect((await db.select({ id: roles.id }).from(roles)).map((r) => r.id).sort()).toEqual(
      Object.values(ROLES).sort(),
    );
    expect(await db.select().from(permissions)).toHaveLength(Object.values(PERMISSIONS).length);
  });

  it('changes nothing at all when it runs a second time', async () => {
    await seed();
    const first = await snapshot();

    await seed();

    expect(await snapshot()).toEqual(first);
  });

  describe('synchronizing links with the matrix', () => {
    it('removes a link the matrix does not grant (a permission that was taken away)', async () => {
      await seed();
      await db
        .insert(rolePermissions)
        .values({ roleId: ROLES.GUEST, permissionId: PERMISSIONS.USERS_READ });
      expect((await grantedByRole()).guest).toContain('users:read');

      await seed();

      expect(await grantedByRole()).toEqual(expectedByRole());
    });

    it('restores a link the matrix grants but the database lost', async () => {
      await seed();
      await db
        .delete(rolePermissions)
        .where(
          and(
            eq(rolePermissions.roleId, ROLES.MANAGER),
            eq(rolePermissions.permissionId, PERMISSIONS.TICKETS_ASSIGN),
          ),
        );
      expect((await grantedByRole()).manager).not.toContain('tickets:assign');

      await seed();

      expect(await grantedByRole()).toEqual(expectedByRole());
    });

    it('removes a link of a permission that is no longer defined, without touching the others', async () => {
      await seed();
      await db
        .insert(permissions)
        .values({ id: 'legacy:thing', code: 'legacy:thing', description: 'removed from the code' });
      await db
        .insert(rolePermissions)
        .values({ roleId: ROLES.EMPLOYEE, permissionId: 'legacy:thing' });

      await seed();

      expect(await grantedByRole()).toEqual(expectedByRole());
    });

    it('does not rewrite what a role or permission already says (ON CONFLICT DO NOTHING)', async () => {
      await seed();
      await db
        .update(roles)
        .set({ description: 'edited by hand' })
        .where(eq(roles.id, ROLES.GUEST));

      await seed();

      expect((await db.select().from(roles).where(eq(roles.id, ROLES.GUEST)))[0]?.description).toBe(
        'edited by hand',
      );
    });
  });
});
