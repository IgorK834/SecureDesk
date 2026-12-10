import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';

const [command, ...args] = process.argv.slice(2);
if (!command) throw new Error('Supply the test command.');

const bootstrapPassword = randomBytes(24).toString('hex');
const appPassword = randomBytes(24).toString('hex');
const migratorPassword = randomBytes(24).toString('hex');
const database = 'securedesk_template';
const scratch = mkdtempSync(path.join(tmpdir(), 'securedesk-test-'));
let container;

class LoopbackPostgresContainer extends PostgreSqlContainer {
  constructor() {
    super('postgres:17-alpine');
    // Bind the published test port to loopback as well as choosing an ephemeral port.
    this.hostConfig.PortBindings['5432/tcp'][0].HostIp = '127.0.0.1';
  }
}

function run(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code) => resolve(code ?? 1));
  });
}

try {
  container = await new LoopbackPostgresContainer()
    .withDatabase('postgres')
    .withUsername('postgres')
    .withPassword(bootstrapPassword)
    .withTmpFs({ '/var/lib/postgresql/data': 'rw,size=512m' })
    .withCommand(['-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off'])
    .start();
  const address = `127.0.0.1:${container.getPort()}`;
  const adminUrl = `postgresql://postgres:${bootstrapPassword}@${address}/postgres`;
  const connected = new Client({ connectionString: adminUrl, connectionTimeoutMillis: 5_000 });
  try {
    await connected.connect();
    await connected.query(
      `CREATE ROLE securedesk_app LOGIN PASSWORD '${appPassword}'; CREATE ROLE securedesk_migrator LOGIN PASSWORD '${migratorPassword}';`,
    );
    await connected.query('CREATE DATABASE securedesk_template');
  } finally {
    await connected.end();
  }
  const templateAdmin = new Client({ connectionString: new URL('/' + database, adminUrl).href });
  const migratorUrl = `postgresql://securedesk_migrator:${migratorPassword}@${address}/${database}`;
  const appUrl = `postgresql://securedesk_app:${appPassword}@${address}/${database}`;
  try {
    await templateAdmin.connect();
    await templateAdmin.query(`
      REVOKE ALL ON SCHEMA public FROM PUBLIC;
      ALTER SCHEMA public OWNER TO securedesk_migrator;
      GRANT USAGE ON SCHEMA public TO securedesk_app;
    `);
  } finally {
    await templateAdmin.end();
  }
  const env = {
    ...process.env,
    DATABASE_TEST_ADMIN_URL: adminUrl,
    DATABASE_TEST_TEMPLATE: database,
    DATABASE_TEST_ANCHOR_PATH: path.join(scratch, 'audit', 'head.json'),
    DATABASE_MIGRATOR_URL: migratorUrl,
    DATABASE_URL: appUrl,
  };
  if (
    await run(
      process.execPath,
      ['--import', 'tsx', 'apps/backend/scripts/migrate-postgres.ts'],
      env,
    )
  )
    throw new Error('Test template migration failed.');
  const admin = new Client({ connectionString: adminUrl });
  try {
    await admin.connect();
    await admin.query('CREATE DATABASE securedesk_test_default TEMPLATE securedesk_template');
  } finally {
    await admin.end();
  }
  env.DATABASE_URL = new URL('/securedesk_test_default', appUrl).href;
  env.DATABASE_MIGRATOR_URL = new URL('/securedesk_test_default', migratorUrl).href;
  process.exitCode = await run(command, args, env);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'PostgreSQL tests could not start.');
  process.exitCode = 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
  await container?.stop();
}
