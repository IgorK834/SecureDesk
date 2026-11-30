import { pgTable, text } from 'drizzle-orm/pg-core';

/** The four variant-2 roles. `id` is a stable key (see ROLES), identical in every database. */
export const roles = pgTable('roles', {
  id: text('id').primaryKey(),
  name: text('name').notNull().unique(),
  description: text('description').notNull(),
});
