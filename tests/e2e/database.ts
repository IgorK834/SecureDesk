import { Client } from 'pg';

export function e2eDatabaseUrl(variable: 'DATABASE_URL' | 'DATABASE_MIGRATOR_URL'): string {
  const configured = process.env[variable];
  if (!configured || process.env.DATABASE_TEST_TEMPLATE !== 'securedesk_template') {
    throw new Error('A disposable PostgreSQL browser fixture is required.');
  }
  const url = new URL(configured);
  if (url.hostname !== '127.0.0.1' || url.pathname !== '/securedesk_test_default') {
    throw new Error('A disposable PostgreSQL browser fixture is required.');
  }
  return url.href;
}

export async function withE2eDatabase<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: e2eDatabaseUrl('DATABASE_MIGRATOR_URL') });
  try {
    await client.connect();
    return await run(client);
  } finally {
    await client.end();
  }
}
