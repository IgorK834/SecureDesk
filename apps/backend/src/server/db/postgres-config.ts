import type { Client } from 'pg';

const users = {
  DATABASE_URL: 'securedesk_app',
  DATABASE_MIGRATOR_URL: 'securedesk_migrator',
} as const;

export function postgresUrl(variable: keyof typeof users, env = process.env): string {
  const value = env[variable];
  let parsed: URL;
  try {
    parsed = new URL(value ?? '');
  } catch {
    throw new Error(`Set ${variable} to a PostgreSQL connection URL.`);
  }
  if (
    !value ||
    !['postgresql:', 'postgres:'].includes(parsed.protocol) ||
    parsed.username !== users[variable] ||
    !parsed.hostname ||
    parsed.pathname.length < 2
  ) {
    throw new Error(`Set ${variable} to a PostgreSQL URL for ${users[variable]}.`);
  }
  return value;
}

export async function assertPostgresRole(
  client: Client,
  variable: keyof typeof users,
): Promise<void> {
  const { rows } = await client.query<{ name: string; elevated: boolean; create: boolean }>(`
    SELECT current_user AS name,
      rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls AS elevated,
      has_schema_privilege(current_user, 'public', 'CREATE') AS create
    FROM pg_roles WHERE rolname = current_user
  `);
  const role = rows[0];
  if (
    !role ||
    role.name !== users[variable] ||
    role.elevated ||
    role.create !== (variable === 'DATABASE_MIGRATOR_URL')
  ) {
    throw new Error(`Unexpected PostgreSQL privileges for ${variable}.`);
  }
}
