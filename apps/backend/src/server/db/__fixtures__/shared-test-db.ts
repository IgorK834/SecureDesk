import { afterEach, beforeEach, vi } from 'vitest';
import { createTestDb } from '../../../../../../tests/helpers/postgres';
import type { AppDb } from '../connection';

const globalForDb = globalThis as typeof globalThis & { __securedeskDb?: AppDb };

export function setUpSharedTestDb(): void {
  beforeEach(async () => {
    globalForDb.__securedeskDb = await createTestDb();
  });

  afterEach(() => {
    delete globalForDb.__securedeskDb;
    vi.unstubAllEnvs();
  });
}
