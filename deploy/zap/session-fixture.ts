import { eq } from 'drizzle-orm';
import { sessionCookieName } from '../src/server/auth/cookie';
import { createSession } from '../src/server/auth/session-service';
import { createDb } from '../src/server/db/connection';
import { postgresUrl } from '../src/server/db/postgres-config';
import { users } from '../src/server/db/schema';

async function main(): Promise<void> {
  // Mounted only by the isolated ZAP job. These sessions use the initial password change stage.
  const url = postgresUrl('DATABASE_URL');
  if (
    process.env.SECUREDESK_ZAP_FIXTURE !== '1' ||
    new URL(url).hostname !== 'postgres' ||
    new URL(url).pathname !== '/securedesk'
  ) {
    throw new Error('A disposable Compose fixture is required.');
  }
  const db = createDb(url);
  try {
    const headers = Object.fromEntries(
      await Promise.all(
        ['guest1', 'manager1'].map(async (login) => {
          const [user] = await db
            .select({ id: users.id })
            .from(users)
            .where(eq(users.loginNormalized, login));
          if (!user) throw new Error('The seeded test account is missing.');
          const { token } = await createSession(db, user.id, 'INITIAL_PASSWORD_CHANGE');
          return [login, `${sessionCookieName()}=${token}`];
        }),
      ),
    );
    process.stdout.write(JSON.stringify(headers));
  } finally {
    await db.$client.end();
  }
}

void main().catch(() => {
  console.error('Could not create the disposable PostgreSQL sessions.');
  process.exitCode = 1;
});
