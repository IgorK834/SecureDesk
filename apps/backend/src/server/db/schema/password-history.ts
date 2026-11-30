import { randomUUID } from 'node:crypto';
import { index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { clock } from '../../time/clock';
import { users } from './users';

/**
 * Previously used regular-password hashes, kept only to reject reuse. Hashes only: there is
 * no column that could hold an old password in plaintext.
 */
export const passwordHistory = pgTable(
  'password_history',
  {
    id: uuid('id')
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    passwordHash: text('password_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .$defaultFn(() => clock.now()),
  },
  (t) => [index('password_history_user_id_idx').on(t.userId)],
);
