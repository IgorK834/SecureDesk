import { DrizzleQueryError } from 'drizzle-orm';
import { closeDatabase, db } from '../src/server/db/client';
import { purgeExpired } from '../src/server/maintenance/purge';

async function purgeMain(): Promise<void> {
  try {
    const removed = await purgeExpired(db);
    console.log(
      `maintenance:purge OK - removed ${removed.loginAttempts} login attempts, ` +
        `${removed.captchaChallenges} CAPTCHA challenges, ${removed.securityEvents} security events`,
    );
  } catch (error) {
    const message =
      error instanceof DrizzleQueryError
        ? 'PostgreSQL rejected the purge operation.'
        : error instanceof Error
          ? error.message
          : 'Unknown purge error.';
    console.error(`maintenance:purge failed: ${message}`);
    process.exitCode = 1;
  } finally {
    await closeDatabase();
  }
}

void purgeMain();
