import { createDb } from '../../apps/backend/src/server/db/connection';
import {
  markCredentialAttempt,
  reserveCredentialAttempt,
} from '../../apps/backend/src/server/security/attempt-tracker';

const db = createDb(process.env.DATABASE_URL!);
try {
  await db.$client.query('SELECT 1');
  const start = new Promise((resolve) => process.once('message', resolve));
  process.send!('ready');
  await start;

  const now = new Date();
  const results = await Promise.all(
    Array.from({ length: 25 }, async () => {
      const result = await reserveCredentialAttempt(db, {
        loginNormalized: 'fixture-user',
        ipKey: 'fixture-' + process.pid,
        maxAttempts: 5,
        now,
      });
      if (result.status === 'reserved') {
        await db.transaction((tx) => markCredentialAttempt(tx, result.attemptId, 'FAILED', now));
      }
      return result.status;
    }),
  );
  process.send!(results.filter((result) => result === 'reserved').length);
} finally {
  await db.$client.end();
  process.disconnect?.();
}
