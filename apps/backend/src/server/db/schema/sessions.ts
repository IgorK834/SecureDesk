import { randomUUID } from 'node:crypto';
import { check, index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { clock } from '../../time/clock';
import { users } from './users';

export const AUTH_STAGES = [
  'INITIAL_PASSWORD_CHANGE',
  'PASSWORD_EXPIRED',
  'TOTP_CHALLENGE',
  'FULLY_AUTHENTICATED',
] as const;

export type AuthStage = (typeof AUTH_STAGES)[number];

/**
 * Server-side sessions. The browser holds the random token; the database holds only its
 * digest (`token_hash`), so a copy of the database cannot be replayed as a cookie. A session
 * is revoked by setting `revoked_at`, and `auth_stage` is what restricts a session that still
 * owes a password change (the CHECK keeps the stage set closed at the database level).
 */
export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id')
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    tokenHash: text('token_hash').notNull().unique(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .$defaultFn(() => clock.now()),
    lastActivityAt: timestamp('last_activity_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .$defaultFn(() => clock.now()),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    authStage: text('auth_stage', { enum: AUTH_STAGES }).notNull(),
  },
  (t) => [
    index('sessions_user_id_idx').on(t.userId),
    index('sessions_last_activity_at_idx').on(t.lastActivityAt),
    check(
      'sessions_auth_stage_check',
      sql`${t.authStage} IN ('INITIAL_PASSWORD_CHANGE', 'PASSWORD_EXPIRED', 'TOTP_CHALLENGE', 'FULLY_AUTHENTICATED')`,
    ),
  ],
);
