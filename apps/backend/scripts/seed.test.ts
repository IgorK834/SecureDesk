import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestDb } from '../../../tests/helpers/postgres';
import type { AppDb } from '../src/server/db/connection';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });

// Runs the real CLI in a child process: what reaches stdout, the exit code and the file mode are
// behaviour of the process. The working directory is a temp dir, so the credentials file lands
// in <tmp>/.local and never in the developer's real apps/backend/.local.
const backendDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(backendDir, '../..');
const tsx = path.resolve(repoRoot, 'node_modules/.bin/tsx');

function run(script: 'migrate' | 'seed', env: Record<string, string>) {
  const result = spawnSync(tsx, [path.join(backendDir, 'scripts', `${script}.ts`)], {
    cwd: tmp,
    // Deliberately not inheriting process.env, so the developer's own .env cannot leak in.
    env: { PATH: process.env.PATH ?? '', NODE_ENV: 'development', ...env },
    encoding: 'utf8',
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

let tmp: string;
let db: AppDb;
let url: string;
let credentialsFile: string;

beforeEach(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'securedesk-seed-'));
  db = await createTestDb();
  url = db.$client.options.connectionString!;
  credentialsFile = path.join(tmp, '.local', 'initial-credentials.txt');
});

afterEach(() => rmSync(tmp, { recursive: true, force: true }));

async function query(sql: string) {
  return (await db.$client.query(sql)).rows;
}

const credentialLines = () =>
  readFileSync(credentialsFile, 'utf8')
    .split('\n')
    .filter((line) => /^[A-Za-z0-9]+: \S+$/.test(line))
    .map((line) => line.split(': ') as [string, string]);

describe('db:seed', () => {
  it('seeds a migrated database and leaves the passwords only in an owner-only file', async () => {
    expect(run('migrate', { DATABASE_MIGRATOR_URL: url }).status).toBe(0);

    const { status, out } = run('seed', { DATABASE_MIGRATOR_URL: url });

    expect(status).toBe(0);
    expect(out).toMatch(/created 7 account\(s\)/);
    expect(out).toContain(`.local${path.sep}initial-credentials.txt`);
    expect(await query('SELECT 1 FROM users')).toHaveLength(7);

    expect(statSync(credentialsFile).mode & 0o777).toBe(0o600);
    const credentials = credentialLines();
    expect(credentials.map(([login]) => login).sort()).toEqual(
      ['ADMIN', 'employee1', 'employee2', 'guest1', 'guest2', 'manager1', 'manager2'].sort(),
    );
    for (const [, password] of credentials) {
      expect(password).toHaveLength(16);
      // Neither the passwords nor the stored hashes may ever be printed.
      expect(out).not.toContain(password);
    }
    expect(out).not.toContain('$argon2id$');
  });

  it('also creates the five demo tickets in a development database, once', async () => {
    run('migrate', { DATABASE_MIGRATOR_URL: url });

    const first = run('seed', { DATABASE_MIGRATOR_URL: url });
    const second = run('seed', { DATABASE_MIGRATOR_URL: url });

    expect(first.status).toBe(0);
    expect(first.out).toMatch(/created 5 demo ticket\(s\)/);
    expect(second.out).not.toMatch(/demo ticket/);
    expect(await query('SELECT 1 FROM tickets')).toHaveLength(5);
  });

  it('creates no demo tickets when NODE_ENV is production, but still seeds the accounts', async () => {
    run('migrate', { DATABASE_MIGRATOR_URL: url, NODE_ENV: 'production' });

    const { status, out } = run('seed', { DATABASE_MIGRATOR_URL: url, NODE_ENV: 'production' });

    expect(status).toBe(0);
    expect(out).toMatch(/created 7 account\(s\)/);
    expect(out).not.toMatch(/demo ticket/);
    expect(await query('SELECT 1 FROM tickets')).toEqual([]);
    expect(await query('SELECT 1 FROM users')).toHaveLength(7);
  });

  it('on a second run creates nothing and leaves the credentials file as it was', async () => {
    run('migrate', { DATABASE_MIGRATOR_URL: url });
    run('seed', { DATABASE_MIGRATOR_URL: url });
    const before = readFileSync(credentialsFile, 'utf8');
    const hashes = await query('SELECT login, password_hash FROM users ORDER BY login');

    const { status, out } = run('seed', { DATABASE_MIGRATOR_URL: url });

    expect(status).toBe(0);
    expect(out).toMatch(/nothing to create/);
    expect(readFileSync(credentialsFile, 'utf8')).toBe(before);
    expect(await query('SELECT login, password_hash FROM users ORDER BY login')).toEqual(hashes);
  });

  it('keeps the credentials file out of Git', () => {
    const { status } = spawnSync(
      'git',
      ['check-ignore', '-q', 'apps/backend/.local/initial-credentials.txt'],
      {
        cwd: repoRoot,
      },
    );

    expect(status).toBe(0);
  });

  it('exits non-zero with a clear message when DATABASE_MIGRATOR_URL is missing, creating nothing', () => {
    const { status, out } = run('seed', {});

    expect(status).toBe(1);
    expect(out).toMatch(/db:seed failed: Set DATABASE_MIGRATOR_URL/);
    expect(existsSync(path.join(tmp, '.local'))).toBe(false);
  });

  it('exits non-zero when the users table is missing, writing no credentials', async () => {
    await db.$client.query('DROP TABLE users CASCADE');
    const { status, out } = run('seed', { DATABASE_MIGRATOR_URL: url });

    expect(status).toBe(1);
    expect(out).toMatch(/db:seed failed: PostgreSQL rejected/);
    expect(existsSync(credentialsFile)).toBe(false);
  });

  it('never prints a hash or the failed SQL when an insert fails', async () => {
    run('migrate', { DATABASE_MIGRATOR_URL: url });
    await db.$client.query(`
      CREATE FUNCTION block_seed_users() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'insert blocked'; END; $$;
      CREATE TRIGGER block_users BEFORE INSERT ON users
      FOR EACH ROW EXECUTE FUNCTION block_seed_users();
    `);

    const { status, out } = run('seed', { DATABASE_MIGRATOR_URL: url });

    expect(status).toBe(1);
    expect(out).toMatch(/db:seed failed: PostgreSQL rejected/);
    // The failed statement carries the Argon2id hashes as parameters. Today Drizzle reports only
    // the driver message; if a Drizzle upgrade starts adding the statement or its parameters to
    // error messages, this assertion fails instead of the console leaking hashes.
    expect(out).not.toMatch(/argon2id|params|insert into|failed query/i);
    expect(await query('SELECT 1 FROM users')).toHaveLength(0);
    expect(existsSync(credentialsFile)).toBe(false);
  });

  it('aborts before creating any account when the credentials file cannot be stored', async () => {
    run('migrate', { DATABASE_MIGRATOR_URL: url });
    writeFileSync(path.join(tmp, '.local'), 'a file where the directory should be');

    const { status } = run('seed', { DATABASE_MIGRATOR_URL: url });

    expect(status).toBe(1);
    expect(await query('SELECT 1 FROM users')).toHaveLength(0);
  });

  it('aborts before creating any account when the credentials file exists but is read-only', async () => {
    run('migrate', { DATABASE_MIGRATOR_URL: url });
    mkdirSync(path.dirname(credentialsFile), { recursive: true, mode: 0o700 });
    writeFileSync(credentialsFile, '# kept\n', { mode: 0o400 });
    chmodSync(credentialsFile, 0o400);

    const { status, out } = run('seed', { DATABASE_MIGRATOR_URL: url });

    expect(status).toBe(1);
    expect(out).toMatch(/db:seed failed: .*EACCES/);
    // Otherwise the accounts would be committed with their passwords saved nowhere, and the next
    // run would report "nothing to create": ADMIN could only be recovered by wiping the database.
    expect(await query('SELECT 1 FROM users')).toHaveLength(0);
    expect(readFileSync(credentialsFile, 'utf8')).toBe('# kept\n');
  });
});

describe('db:seed:test (NODE_ENV=test)', () => {
  it('seeds the test database but persists no passwords anywhere', async () => {
    const env = { NODE_ENV: 'test', DATABASE_MIGRATOR_URL: url };
    expect(run('migrate', env).status).toBe(0);

    const { status, out } = run('seed', env);

    expect(status).toBe(0);
    expect(out).toMatch(/NODE_ENV=test\) - created 7 account\(s\)/);
    expect(out).toMatch(/not persisted/);
    expect(await query('SELECT 1 FROM users')).toHaveLength(7);
    expect(await query('SELECT 1 FROM tickets')).toHaveLength(5);
    expect(existsSync(path.join(tmp, '.local'))).toBe(false);
  });
});

describe('npm scripts', () => {
  const scripts = JSON.parse(readFileSync(path.join(backendDir, 'package.json'), 'utf8'))
    .scripts as Record<string, string>;

  it('run the seed CLI, the test variant against the test database', () => {
    expect(scripts['db:seed']).toMatch(/tsx .*scripts\/seed\.ts$/);
    expect(scripts['db:seed:test']).toMatch(/^NODE_ENV=test tsx scripts\/seed\.ts$/);
  });
});
