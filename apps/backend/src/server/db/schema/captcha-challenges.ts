import { randomUUID } from 'node:crypto';
import { index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { clock } from '../../time/clock';

/**
 * Challenges of the internal CAPTCHA provider. Only a keyed digest of the expected answer is
 * stored (`answer_mac`, HMAC-SHA256 bound to the challenge id), never the answer itself, so a
 * copy of the database does not solve any challenge. A challenge is single-use (`consumed_at`)
 * and expires (`expires_at`). Timestamps are timezone-aware.
 */
export const captchaChallenges = pgTable(
  'captcha_challenges',
  {
    id: uuid('id')
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    purpose: text('purpose').notNull(),
    answerMac: text('answer_mac').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .$defaultFn(() => clock.now()),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
    ipKey: text('ip_key').notNull(),
  },
  (t) => [index('captcha_challenges_expires_at_idx').on(t.expiresAt)],
);

export type CaptchaChallengeRow = typeof captchaChallenges.$inferSelect;
