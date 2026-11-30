import { lokiPushEndpoint, shipAuditToLoki } from '../src/server/audit/ship-loki';
import { db, verifyDatabaseConnection, closeDatabase } from '../src/server/db/client';

async function main(): Promise<void> {
  if (!lokiPushEndpoint()) {
    console.log('Loki shipping is disabled.');
    return;
  }
  try {
    await verifyDatabaseConnection();
    const result = await shipAuditToLoki(db);
    console.log(JSON.stringify(result));
    process.exitCode = result.status === 'complete' ? 0 : 1;
  } finally {
    await closeDatabase();
  }
}

main().catch(() => {
  console.error('audit:ship failed to complete delivery.');
  process.exitCode = 1;
});
