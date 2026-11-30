import { createDb } from '../../apps/backend/src/server/db/connection';
import { e2eDatabaseUrl } from './database';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { hashPassword } from '../../apps/backend/src/server/auth/password-hasher';

import { users } from '../../apps/backend/src/server/db/schema/users';
import { seedDatabase } from '../../apps/backend/src/server/db/seeds/index';
import { E2E_CREDENTIALS_PATH, type E2eCredentials } from './helpers';

const selected = {
  admin: 'ADMIN',
  manager: 'manager1',
  employee: 'employee1',
  guest: 'guest1',
} as const;

async function main(): Promise<void> {
  mkdirSync(path.dirname(E2E_CREDENTIALS_PATH), { recursive: true });
  const db = createDb(e2eDatabaseUrl('DATABASE_MIGRATOR_URL'));
  try {
    await seedDatabase(db, { demoTickets: true });

    const credentials = {} as E2eCredentials;
    for (const [name, login] of Object.entries(selected) as [keyof E2eCredentials, string][]) {
      const password = `E2E-${randomBytes(18).toString('base64url')}!9`;
      const passwordHash = await hashPassword(password);
      const now = new Date();
      await db
        .update(users)
        .set({
          passwordHash,
          mustChangePassword: false,
          temporaryPasswordExpiresAt: null,
          passwordChangedAt: now,
          updatedAt: now,
        })
        .where(eq(users.loginNormalized, login.toLowerCase()));
      credentials[name] = { login, password };
    }

    writeFileSync(E2E_CREDENTIALS_PATH, `${JSON.stringify(credentials, null, 2)}\n`, {
      mode: 0o600,
    });
  } finally {
    await db.$client.end();
  }
}

await main();
