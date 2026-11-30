import Database from 'better-sqlite3';
import { Client } from 'pg';

export interface ScenarioStore {
  reset(): void | Promise<void>;
  eventTypes(): string[] | Promise<string[]>;
  close(): void | Promise<void>;
}

export async function openPostgresFixture(): Promise<ScenarioStore> {
  const address = new URL(process.env.DATABASE_MIGRATOR_URL ?? '');
  if (
    process.env.DATABASE_TEST_TEMPLATE !== 'securedesk_template' ||
    address.protocol !== 'postgresql:' ||
    address.hostname !== '127.0.0.1' ||
    address.username !== 'securedesk_migrator' ||
    address.pathname !== '/securedesk_test_default'
  ) {
    throw new Error('A disposable PostgreSQL browser fixture is required.');
  }
  const client = new Client({ connectionString: address.href });
  await client.connect();
  return {
    async reset() {
      await client.query(`
        DELETE FROM captcha_challenges;
        DELETE FROM login_attempts;
        DELETE FROM security_events;
        UPDATE honeytokens SET last_triggered_at = NULL, trigger_count = 0;
      `);
    },
    async eventTypes() {
      const { rows } = await client.query<{ type: string }>(
        'SELECT type FROM security_events ORDER BY occurred_at, id',
      );
      return rows.map(({ type }) => type);
    },
    async close() {
      await client.end();
    },
  };
}

export class SqliteScenarioStore implements ScenarioStore {
  private readonly database: Database.Database;

  constructor(databasePath: string) {
    this.database = new Database(databasePath);
    this.database.pragma('busy_timeout = 5000');
  }

  reset(): void {
    this.database.transaction(() => {
      this.database.prepare('DELETE FROM captcha_challenges').run();
      this.database.prepare('DELETE FROM login_attempts').run();
      this.database.prepare('DELETE FROM security_events').run();
      this.database
        .prepare('UPDATE honeytokens SET last_triggered_at = NULL, trigger_count = 0')
        .run();
    })();
  }

  eventTypes(): string[] {
    return (
      this.database
        .prepare('SELECT type FROM security_events ORDER BY occurred_at, rowid')
        .all() as { type: string }[]
    ).map(({ type }) => type);
  }

  close(): void {
    this.database.close();
  }
}
