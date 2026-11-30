import { pgTable, text } from 'drizzle-orm/pg-core';

/** Fine-grained permissions. `code` is the machine-readable value from PERMISSIONS. */
export const permissions = pgTable('permissions', {
  id: text('id').primaryKey(),
  code: text('code').notNull().unique(),
  description: text('description').notNull(),
});
