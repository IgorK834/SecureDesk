import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { clock } from '../../time/clock';

export const HONEYTOKEN_KINDS = ['ACCOUNT_TRAP', 'AWS_KEYS'] as const;

export type HoneytokenKind = (typeof HONEYTOKEN_KINDS)[number];

/**
 * Registry of planted traps. Any use of one is an incident, because no legitimate flow touches
 * it. `login_normalized` is set for an account trap only (a login that has no user row) and is
 * unique, so one login cannot be two traps. `alert_url_env` holds the NAME of the environment
 * variable with the Canarytokens URL: the URL itself is a secret and never enters the database.
 * Timestamps are timezone-aware.
 */
export const honeytokens = pgTable(
  'honeytokens',
  {
    id: text('id').primaryKey(),
    kind: text('kind', { enum: HONEYTOKEN_KINDS }).notNull(),
    label: text('label').notNull(),
    loginNormalized: text('login_normalized'),
    alertUrlEnv: text('alert_url_env'),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .$defaultFn(() => clock.now()),
    lastTriggeredAt: timestamp('last_triggered_at', { withTimezone: true, mode: 'date' }),
    triggerCount: integer('trigger_count').notNull().default(0),
  },
  (t) => [
    uniqueIndex('honeytokens_login_normalized_unique').on(t.loginNormalized),
    check('honeytokens_kind_check', sql`${t.kind} IN ('ACCOUNT_TRAP', 'AWS_KEYS')`),
  ],
);

export type HoneytokenRow = typeof honeytokens.$inferSelect;
