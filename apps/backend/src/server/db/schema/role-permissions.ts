import { pgTable, primaryKey, text } from 'drizzle-orm/pg-core';
import { permissions } from './permissions';
import { roles } from './roles';

/** Which permissions a role grants. The composite key makes a duplicate link impossible. */
export const rolePermissions = pgTable(
  'role_permissions',
  {
    roleId: text('role_id')
      .notNull()
      .references(() => roles.id),
    permissionId: text('permission_id')
      .notNull()
      .references(() => permissions.id),
  },
  (t) => [primaryKey({ columns: [t.roleId, t.permissionId] })],
);
