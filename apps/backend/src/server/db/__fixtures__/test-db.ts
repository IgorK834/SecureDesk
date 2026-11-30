import { createTestDb as createDb } from '../../../../../../tests/helpers/postgres';
// Helpers for tests that exercise the real schema. Excluded from coverage (see __fixtures__).
import { normalizeLogin } from '../../users/login';
import { ROLES } from '../../permissions/codes';
import { type AppDb } from '../connection';
import { roles, users } from '../schema';

/** A fresh PostgreSQL database with the real migrations applied and foreign keys enforced. */
export async function createMigratedDb(): Promise<AppDb> {
  return createDb();
}

export async function rejectAuditInserts(db: AppDb): Promise<void> {
  await db.$client.query(`
    CREATE FUNCTION test_reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'synthetic audit write failure';
    END;
    $$;
    CREATE TRIGGER test_audit_write_failure BEFORE INSERT ON audit_log
    FOR EACH ROW EXECUTE FUNCTION test_reject_audit();
  `);
}

/** Inserts a role if it is not there yet and returns its id. */
export async function ensureRole(db: AppDb, id: string = ROLES.EMPLOYEE): Promise<string> {
  await db
    .insert(roles)
    .values({ id, name: id, description: `${id} role` })
    .onConflictDoNothing();
  return id;
}

/** A complete, valid users row. `loginNormalized` follows `login` unless overridden. */
export function newUserValues(
  overrides: Partial<typeof users.$inferInsert> = {},
): typeof users.$inferInsert {
  const login = overrides.login ?? 'employee1';
  return {
    login,
    loginNormalized: normalizeLogin(login),
    firstName: 'Test',
    lastName: 'User',
    roleId: ROLES.EMPLOYEE,
    passwordHash: 'test-only-hash',
    mustChangePassword: false,
    ...overrides,
  };
}

/** Inserts a user (creating its role if needed) and returns the stored id. */
export async function insertUser(
  db: AppDb,
  overrides: Partial<typeof users.$inferInsert> = {},
): Promise<string> {
  const values = newUserValues(overrides);
  await ensureRole(db, values.roleId);
  const [row] = await db.insert(users).values(values).returning({ id: users.id });
  if (!row) throw new Error('insert returned no row');
  return row.id;
}

/** Runs `action`, which must throw, and returns what it threw. */
export async function captureError(action: () => unknown): Promise<unknown> {
  try {
    await action();
  } catch (error) {
    return error;
  }
  throw new Error('expected the statement to fail');
}

/** The PostgreSQL error code of a Drizzle error (Drizzle may keep it on `cause`). */
export function postgresCode(error: unknown): string | undefined {
  const { code, cause } = error as { code?: string; cause?: { code?: string } };
  return code ?? cause?.code;
}
