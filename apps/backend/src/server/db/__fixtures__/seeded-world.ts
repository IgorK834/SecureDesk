// Test fixture: the RBAC matrix plus the seed accounts, without the cost of hashing seven
// passwords. Excluded from coverage (see __fixtures__).
import { createSession } from '../../auth/session-service';
import { csrfTokenForSession } from '../../security/csrf';
import type { AuthStage } from '../schema';
import type { AppDb } from '../connection';
import { seedRbac } from '../seeds/rbac';
import { SEED_USERS } from '../seeds/users';
import { insertUser } from './test-db';

/**
 * Seeds the four roles with their permissions and inserts every account of the seed
 * (ADMIN, manager1-2, employee1-2, guest1-2) with a placeholder hash. Returns the user ids by
 * login. These accounts cannot log in; tests open sessions for them with `signInAs`.
 */
export async function seedWorld(db: AppDb): Promise<Record<string, string>> {
  await db.transaction(async (tx) => await seedRbac(tx));
  return Object.fromEntries(
    await Promise.all(
      SEED_USERS.map(
        async ({ login, firstName, lastName, roleId }) =>
          [login, await insertUser(db, { login, firstName, lastName, roleId })] as const,
      ),
    ),
  );
}

/** Opens a session and returns the two browser values needed by the API test client. */
export async function signInAs(
  db: AppDb,
  userId: string,
  stage: AuthStage = 'FULLY_AUTHENTICATED',
) {
  const created = await createSession(db, userId, stage);
  return {
    token: created.token,
    csrfToken: csrfTokenForSession(created.session.id),
  };
}
