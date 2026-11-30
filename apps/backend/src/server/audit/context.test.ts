import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { createMigratedDb, insertUser } from '../db/__fixtures__/test-db';
import { auditLog, users } from '../db/schema';
import { requestAudit } from './context';

it('SEC-72 rolls back the state change and its audit entry together', async () => {
  const db = await createMigratedDb();
  try {
    const id = await insertUser(db, { login: 'employee1', firstName: 'Before' });
    const audit = requestAudit('request-72', '2001:db8::1', { id, login: 'employee1' });
    const abort = new Error('synthetic failure after recording');

    await expect(
      (async () =>
        await db.transaction(async (tx) => {
          await tx.update(users).set({ firstName: 'After' }).where(eq(users.id, id));
          await audit.record(tx, {
            action: 'USER_UPDATED',
            outcome: 'SUCCESS',
            details: { changedFields: ['firstName'] },
            subject: { subjectLogin: 'employee1' },
          });
          expect(await tx.select().from(auditLog)).toMatchObject([
            { action: 'USER_UPDATED', requestId: 'request-72' },
          ]);
          throw abort;
        }))(),
    ).rejects.toThrow(abort);

    expect((await db.select().from(users).where(eq(users.id, id)))[0]?.firstName).toBe('Before');
    expect(await db.select().from(auditLog)).toEqual([]);
  } finally {
    await db.$client.end();
  }
});
