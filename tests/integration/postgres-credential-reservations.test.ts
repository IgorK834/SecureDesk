import { fork } from 'node:child_process';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { loginAttempts } from '../../apps/backend/src/server/db/schema';
import { createTestDb, databaseUrl } from '../helpers/postgres';

it(
  'SEC-101 shares five credential verification slots across 50 reservations from two app processes',
  { timeout: 15_000 },
  async () => {
    const db = await createTestDb();
    const name = new URL(db.$client.options.connectionString!).pathname.slice(1);
    const workers = Array.from({ length: 2 }, () =>
      fork(new URL('../helpers/credential-reservations-worker.ts', import.meta.url), {
        execArgv: ['--import', 'tsx'],
        env: { ...process.env, DATABASE_URL: databaseUrl('DATABASE_URL', name) },
      }),
    );
    const exits = workers.map((worker) => once(worker, 'exit'));
    const allExited = Promise.all(exits);
    try {
      expect(
        await Promise.race([
          Promise.all(workers.map((worker) => once(worker, 'message'))),
          Promise.race(exits).then(([code]) => {
            throw new Error('Credential worker exited before start: ' + code);
          }),
        ]),
      ).toEqual([
        ['ready', undefined],
        ['ready', undefined],
      ]);

      const results = workers.map((worker, index) =>
        Promise.race([
          once(worker, 'message'),
          exits[index]!.then(([code]) => {
            throw new Error('Credential worker exited before reporting: ' + code);
          }),
        ]),
      );
      for (const worker of workers) worker.send('start');
      const [[first], [second]] = await Promise.all(results);
      expect(Number(first) + Number(second)).toBe(5);
      expect(await allExited).toEqual([
        [0, null],
        [0, null],
      ]);
      const attempts = await db.select({ outcome: loginAttempts.outcome }).from(loginAttempts);
      expect(attempts).toEqual(Array.from({ length: 5 }, () => ({ outcome: 'FAILED' })));
    } finally {
      for (const worker of workers) if (worker.exitCode === null) worker.kill();
      await Promise.allSettled(exits);
    }
  },
);
