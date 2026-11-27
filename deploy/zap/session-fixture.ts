import { eq } from 'drizzle-orm';
import { sessionCookieName } from '../src/server/auth/cookie';
import { createSession } from '../src/server/auth/session-service';
import { createDb } from '../src/server/db/connection';
import { users } from '../src/server/db/schema';

// Mounted only by the isolated ZAP job. These sessions use the initial password change stage.
if (
  process.env.SECUREDESK_ZAP_FIXTURE !== '1' ||
  process.env.DATABASE_PATH !== '/data/securedesk.sqlite'
) {
  throw new Error('A disposable Compose fixture is required.');
}
const db = createDb(process.env.DATABASE_PATH);
try {
  const headers = Object.fromEntries(
    ['guest1', 'manager1'].map((login) => {
      const user = db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.loginNormalized, login))
        .get();
      if (!user) throw new Error('The seeded test account is missing.');
      const { token } = createSession(db, user.id, 'INITIAL_PASSWORD_CHANGE');
      return [login, `${sessionCookieName()}=${token}`];
    }),
  );
  process.stdout.write(JSON.stringify(headers));
} finally {
  db.$client.close();
}
