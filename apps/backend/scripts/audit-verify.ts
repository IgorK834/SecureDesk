import { runAuditVerification } from '../src/server/audit/scheduled-verification';
import { verifyDatabaseConnection } from '../src/server/db/client';
import { createDb } from '../src/server/db/connection';
import { postgresUrl } from '../src/server/db/postgres-config';
import { privateFilePath } from '../src/server/security/private-file';
import { flushPendingAlerts } from '../src/server/security/events';

async function main(): Promise<void> {
  const anchor = process.env.AUDIT_ANCHOR_PATH?.trim();
  const db = createDb(
    postgresUrl('DATABASE_URL'),
    undefined,
    anchor ? privateFilePath(anchor, 'AUDIT_ANCHOR_PATH') : undefined,
  );
  try {
    await verifyDatabaseConnection(db);
    const report = await runAuditVerification(db);
    await flushPendingAlerts();
    console.log(JSON.stringify(report));
    process.exitCode = report?.status === 'INTACT' ? 0 : 1;
  } finally {
    await db.$client.end();
  }
}

main().catch(() => {
  console.error('audit:verify failed to complete verification.');
  process.exitCode = 1;
});
