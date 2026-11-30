import { randomUUID } from 'node:crypto';
import { boolean, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { clock } from '../../time/clock';
import { roles } from './roles';

/**
 * Accounts. A user has exactly one role (`role_id` is NOT NULL with an enforced foreign key)
 * and credential material is stored only as a password hash or an encrypted TOTP secret.
 * Accounts are soft-deleted (`deleted_at`), never removed, so sessions, history
 * and tickets keep a valid owner.
 *
 * Uniqueness of the login is enforced on `login_normalized`, which callers fill with
 * normalizeLogin(login); `login` keeps the spelling the user was created with.
 *
 * Timestamps are timezone-aware.
 */
export const users = pgTable(
  'users',
  {
    id: uuid('id')
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    login: text('login').notNull(),
    loginNormalized: text('login_normalized').notNull(),
    firstName: text('first_name').notNull(),
    lastName: text('last_name').notNull(),
    roleId: text('role_id')
      .notNull()
      .references(() => roles.id),
    passwordHash: text('password_hash').notNull(),
    mustChangePassword: boolean('must_change_password').notNull(),
    temporaryPasswordExpiresAt: timestamp('temporary_password_expires_at', {
      withTimezone: true,
      mode: 'date',
    }),
    passwordChangedAt: timestamp('password_changed_at', { withTimezone: true, mode: 'date' }),
    totpSecretEncrypted: text('totp_secret_encrypted'),
    totpEnabledAt: timestamp('totp_enabled_at', { withTimezone: true, mode: 'date' }),
    totpLastUsedStep: integer('totp_last_used_step'),
    isBlocked: boolean('is_blocked').notNull().default(false),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .$defaultFn(() => clock.now()),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .$defaultFn(() => clock.now())
      .$onUpdateFn(() => clock.now()),
  },
  (t) => [uniqueIndex('users_login_normalized_unique').on(t.loginNormalized)],
);

export type UserRow = typeof users.$inferSelect;
