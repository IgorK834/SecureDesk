import { sql } from 'drizzle-orm';
import { bigint, check, index, integer, pgTable, text } from 'drizzle-orm/pg-core';

/** Local replay metadata. The provider envelope never leaves the request. */
export const canaryWebhookReceipts = pgTable(
  'canary_webhook_receipts',
  {
    digest: text('digest').primaryKey(),
    receivedAt: bigint('received_at', { mode: 'number' }).notNull(),
  },
  (t) => [index('canary_webhook_receipts_received_at_idx').on(t.receivedAt)],
);

/** Acknowledged prefix and cross-process lease for the configured Loki destination. */
export const lokiShipCursor = pgTable(
  'loki_ship_cursor',
  {
    id: integer('id').primaryKey(),
    destination: text('destination').notNull(),
    lastSeq: bigint('last_seq', { mode: 'number' }).notNull(),
    lastHash: text('last_hash').notNull(),
    leaseOwner: text('lease_owner'),
    leaseUntil: bigint('lease_until', { mode: 'number' }).notNull().default(0),
  },
  (t) => [check('loki_ship_cursor_singleton_check', sql`${t.id} = 1`)],
);
