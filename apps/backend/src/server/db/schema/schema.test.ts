import { getTableName, is } from 'drizzle-orm';
import { PgTable, getTableConfig } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setClockForTests } from '../../time/clock';
import { normalizeLogin } from '../../users/login';
import {
  captureError,
  createMigratedDb,
  ensureRole,
  insertUser,
  newUserValues,
  postgresCode,
} from '../__fixtures__/test-db';
import type { AppDb } from '../connection';
import { ConflictError, ReferenceError as DbReferenceError, mapDbError } from '../errors';
import {
  AUTH_STAGES,
  passwordHistory,
  permissions,
  rolePermissions,
  securitySettings,
  sessions,
  TICKET_STATUSES,
  tickets,
  users,
} from '.';
import * as drizzleSchema from '.';

let db: AppDb;

beforeEach(async () => {
  db = await createMigratedDb();
});

afterEach(async () => {
  setClockForTests();
  await db.$client.end();
});

const tableNames = async () =>
  (
    await db.$client.query<{ name: string }>(`
    SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name <> 'securedesk_migrations'
    ORDER BY table_name
  `)
  ).rows.map(({ name }) => name);

const tableColumns = async (table: string) =>
  (
    await db.$client.query<{ name: string; notnull: boolean; type: string }>(
      `
    SELECT column_name AS name, is_nullable = 'NO' AS notnull, data_type AS type
    FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1
    ORDER BY ordinal_position
  `,
      [table],
    )
  ).rows;

const columnsOf = async (table: string) => (await tableColumns(table)).map(({ name }) => name);

const indexesOf = async (table: string) =>
  (
    await db.$client.query<{ unique: boolean; columns: string[] }>(
      `
    SELECT i.indisunique AS "unique", array_agg(a.attname::text ORDER BY k.ordinal) AS columns
    FROM pg_index i
    CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(num, ordinal)
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.num
    WHERE i.indrelid = to_regclass($1) GROUP BY i.indexrelid, i.indisunique
  `,
      [table],
    )
  ).rows;

function newSession(userId: string, overrides: Partial<typeof sessions.$inferInsert> = {}) {
  return {
    userId,
    tokenHash: 'digest-1',
    expiresAt: new Date('2030-01-01T08:00:00.000Z'),
    authStage: 'FULLY_AUTHENTICATED' as const,
    ...overrides,
  };
}

describe('migrated schema', () => {
  it('contains the core, ticket, abuse-defence, audit and observability tables', async () => {
    expect(await tableNames()).toEqual([
      'audit_log',
      'canary_webhook_receipts',
      'captcha_challenges',
      'honeytokens',
      'login_attempts',
      'loki_ship_cursor',
      'password_history',
      'permissions',
      'role_permissions',
      'roles',
      'security_events',
      'security_settings',
      'sessions',
      'tickets',
      'users',
    ]);
  });

  it('has the indexes the specification requires', async () => {
    expect(await indexesOf('users')).toContainEqual({
      unique: true,
      columns: ['login_normalized'],
    });
    expect(await indexesOf('sessions')).toContainEqual({ unique: true, columns: ['token_hash'] });
    expect(await indexesOf('sessions')).toContainEqual({ unique: false, columns: ['user_id'] });
    expect(await indexesOf('sessions')).toContainEqual({
      unique: false,
      columns: ['last_activity_at'],
    });
    expect(await indexesOf('password_history')).toContainEqual({
      unique: false,
      columns: ['user_id'],
    });
    expect(await indexesOf('permissions')).toContainEqual({ unique: true, columns: ['code'] });
    // The ticket policy filters on creator and assignee, and lists are filtered by status.
    expect(await indexesOf('tickets')).toContainEqual({
      unique: false,
      columns: ['created_by_user_id'],
    });
    expect(await indexesOf('tickets')).toContainEqual({
      unique: false,
      columns: ['assigned_to_user_id'],
    });
    expect(await indexesOf('tickets')).toContainEqual({ unique: false, columns: ['status'] });
    // Module 2 (backlog section 4): attempt counters read by login and by IP, purges by time.
    expect(await indexesOf('login_attempts')).toEqual(
      expect.arrayContaining([
        { unique: false, columns: ['login_normalized', 'occurred_at'] },
        { unique: false, columns: ['ip_key', 'occurred_at'] },
        { unique: false, columns: ['occurred_at'] },
      ]),
    );
    expect(await indexesOf('security_events')).toEqual(
      expect.arrayContaining([
        { unique: false, columns: ['occurred_at'] },
        { unique: false, columns: ['severity', 'acknowledged_at'] },
        { unique: false, columns: ['type'] },
      ]),
    );
    expect(await indexesOf('honeytokens')).toContainEqual({
      unique: true,
      columns: ['login_normalized'],
    });
    expect(await indexesOf('captcha_challenges')).toContainEqual({
      unique: false,
      columns: ['expires_at'],
    });
  });
});

describe('the Drizzle schema in code matches the migrations', () => {
  // Catches the classic slip of editing a table definition without running `npm run
  // db:generate`: the application would then query columns the migrated database lacks.
  const declaredTables = () =>
    (Object.values(drizzleSchema) as unknown[])
      .filter((value): value is PgTable => is(value, PgTable))
      .map((table) => getTableConfig(table));

  it('declares exactly the migrated tables', async () => {
    expect(
      declaredTables()
        .map((table) => table.name)
        .sort(),
    ).toEqual(await tableNames());
  });

  it('declares the same columns, with the same NOT NULL-ness, as the migrated tables', async () => {
    for (const table of declaredTables()) {
      const migrated = (await tableColumns(table.name)).map(
        (column) => `${column.name}:${column.notnull}`,
      );
      const declared = table.columns.map((column) => `${column.name}:${column.notNull}`);

      expect(declared.sort(), `table ${table.name}`).toEqual(migrated.sort());
    }
  });

  it('declares the same foreign keys as the migrated tables', async () => {
    const declared = declaredTables().flatMap((table) =>
      table.foreignKeys.map((foreignKey) => {
        const { columns, foreignTable, foreignColumns } = foreignKey.reference();
        return `${table.name}.${columns.map((c) => c.name)} -> ${getTableName(foreignTable)}.${foreignColumns.map((c) => c.name)}`;
      }),
    );
    const { rows } = await db.$client.query<{ source: string; destination: string }>(`
      SELECT kcu.table_name || '.' || kcu.column_name AS source,
             ccu.table_name || '.' || ccu.column_name AS destination
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu USING (constraint_schema, constraint_name)
      JOIN information_schema.constraint_column_usage ccu USING (constraint_schema, constraint_name)
      WHERE tc.table_schema = 'public' AND tc.constraint_type = 'FOREIGN KEY'
    `);
    const migrated = rows.map(({ source, destination }) => `${source} -> ${destination}`);

    expect(declared.sort()).toEqual(migrated.sort());
    // role_permissions -> roles, role_permissions -> permissions, users -> roles,
    // password_history -> users, sessions -> users, security_settings -> users,
    // tickets -> users (creator), tickets -> users (assignee), security_events -> users (subject),
    // security_events -> users (acknowledged by), security_events -> honeytokens,
    // audit_log -> users (actor)
    expect(declared).toHaveLength(12);
  });
});

// What a column or table that holds a secret tends to be called. Broad on purpose: a false alarm
// costs one line in the lists below, a missed secret is a plaintext credential in the database.
// `pass(?!ed)` covers password, passwd and passphrase without matching "passed".
const CREDENTIAL_NAME =
  /pass(?!ed)|pwd|(^|_)pin(_|$)|(^|_)key(_|$)|(^|_)otp(_|$)|secret|token|plain|hash|digest|salt|pepper|credential|cipher|crypt|hmac|totp|mfa|recovery/i;

describe('no plaintext credentials can be stored', () => {
  // Any column whose name suggests it holds a secret must be listed here on purpose. Adding a
  // `password`, `token`, `api_key`, `pin` or similar column fails this test until a reviewer
  // decides.
  const CREDENTIAL_COLUMNS = [
    'users.password_hash',
    'users.totp_secret_encrypted',
    'password_history.password_hash',
    'sessions.token_hash',
  ];
  const NON_SECRET_METADATA = [
    'users.must_change_password',
    'users.temporary_password_expires_at',
    'users.password_changed_at',
    'users.totp_enabled_at',
    'users.totp_last_used_step',
    'security_settings.min_password_length',
    'security_settings.reject_personal_data_in_password',
    'security_settings.password_max_age_days',
    // `ip_key` is a normalized client address and `honeytoken_id` the id of a trap: neither is a key.
    'login_attempts.ip_key',
    'security_events.ip_key',
    'security_events.honeytoken_id',
    // A keyed replay fingerprint and the hash of an acknowledged audit row are metadata.
    'canary_webhook_receipts.digest',
    'loki_ship_cursor.last_hash',
    'captcha_challenges.ip_key',
    // Audit row digests describe chain integrity.
    'audit_log.prev_hash',
    'audit_log.entry_hash',
  ];

  it('limits credential-like columns to password_hash and token_hash plus non-secret metadata', async () => {
    const credentialLike = (
      await Promise.all(
        (await tableNames()).map(async (table) =>
          (await columnsOf(table))
            .filter((column) => CREDENTIAL_NAME.test(column))
            .map((column) => `${table}.${column}`),
        ),
      )
    ).flat();

    expect([...credentialLike].sort()).toEqual(
      [...CREDENTIAL_COLUMNS, ...NON_SECRET_METADATA].sort(),
    );
  });

  // `honeytokens` is a registry of traps: it holds the NAME of an environment variable, never a
  // Canarytokens URL or key.
  it('has no table that looks like it keeps credentials, other than the password history', async () => {
    expect(
      (await tableNames()).filter(
        (table) => CREDENTIAL_NAME.test(table) && table !== 'honeytokens',
      ),
    ).toEqual(['password_history']);
  });

  // Guards the guard: a pattern that matched nothing new would let the tests above pass forever.
  it.each([
    'password',
    'passwd',
    'pwd',
    'passphrase',
    'token_hash',
    'user_pin',
    'api_key',
    'private_key',
    'key',
    'credential',
    'otp_code',
    'totp_seed',
    'recovery_code',
    'digest',
    'hmac_value',
    'cipher_text',
    'mfa_secret',
  ])('treats a column called %s as credential-like', (name) => {
    expect(CREDENTIAL_NAME.test(name)).toBe(true);
  });

  it.each([
    'id',
    'login',
    'first_name',
    'created_at',
    'auth_stage',
    'role_id',
    'status',
    'title',
    'description',
    'assigned_to_user_id',
    'expires_at',
    'updated_by',
    'is_blocked',
    'deleted_at',
    'code',
    'name',
    'last_activity_at',
    'login_normalized',
  ])('does not treat a column called %s as credential-like', (name) => {
    expect(CREDENTIAL_NAME.test(name)).toBe(false);
  });

  it('stores every credential as text in an explicitly hash-or-encrypted column', async () => {
    for (const qualified of CREDENTIAL_COLUMNS) {
      const [table, column] = qualified.split('.') as [string, string];
      const info = await tableColumns(table);

      expect(column).toMatch(/(?:_hash|_encrypted)$/);
      expect(info.find((candidate) => candidate.name === column)?.type.toLowerCase()).toBe('text');
    }
  });
});

describe('users', () => {
  it('rejects a user without a role (role_id is NOT NULL)', async () => {
    const withoutRole: Partial<typeof users.$inferInsert> = newUserValues();
    delete withoutRole.roleId;

    const error = await captureError(
      async () => await db.insert(users).values(withoutRole as never),
    );

    expect(postgresCode(error)).toBe('23502');
  });

  it('rejects a user whose role does not exist (the foreign key is enforced)', async () => {
    const error = await captureError(
      async () => await db.insert(users).values(newUserValues({ roleId: 'no-such-role' })),
    );

    expect(mapDbError(error)).toBeInstanceOf(DbReferenceError);
  });

  it('accepts a user with a valid role', async () => {
    const id = await insertUser(db, { roleId: await ensureRole(db, 'manager') });

    expect(await db.select().from(users)).toMatchObject([{ id, roleId: 'manager' }]);
  });

  it.each([
    ['letter case', 'EMPLOYEE1'],
    ['Unicode compatibility form (full-width letters)', 'ＥＭＰＬＯＹＥＥ１'],
  ])('rejects a second login that differs only by %s', async (_label, variant) => {
    await insertUser(db, { login: 'employee1' });

    const error = await captureError(
      async () => await db.insert(users).values(newUserValues({ login: variant })),
    );

    expect(mapDbError(error)).toBeInstanceOf(ConflictError);
  });

  it('rejects an accent written decomposed when the composed form already exists', async () => {
    await insertUser(db, { login: 'Zo\u00e9' });

    const error = await captureError(
      async () => await db.insert(users).values(newUserValues({ login: 'Zoe\u0301' })),
    );

    expect(mapDbError(error)).toBeInstanceOf(ConflictError);
  });

  it('keeps the login spelling and allows genuinely different logins', async () => {
    await insertUser(db, { login: 'Employee1' });
    await insertUser(db, { login: 'employee2' });

    expect(
      await db
        .select({ login: users.login, normalized: users.loginNormalized })
        .from(users)
        .orderBy(users.login),
    ).toEqual([
      { login: 'Employee1', normalized: normalizeLogin('Employee1') },
      { login: 'employee2', normalized: 'employee2' },
    ]);
  });

  it('applies the documented defaults: a UUID id, not blocked, not deleted', async () => {
    await insertUser(db);

    const [row] = await db.select().from(users);

    expect(row?.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(row).toMatchObject({
      isBlocked: false,
      deletedAt: null,
      temporaryPasswordExpiresAt: null,
      passwordChangedAt: null,
    });
  });

  it('stores timestamps as timestamp with time zone taken from the injectable clock', async () => {
    setClockForTests({ now: () => new Date('2030-01-02T03:04:05.678Z') });
    await insertUser(db, { temporaryPasswordExpiresAt: new Date('2030-01-02T15:04:05.678Z') });

    const raw = (
      await db.$client.query(
        'SELECT created_at, pg_typeof(created_at)::text AS created_type, temporary_password_expires_at AS expires FROM users',
      )
    ).rows[0];

    expect(raw).toEqual({
      created_at: new Date('2030-01-02T03:04:05.678Z'),
      created_type: 'timestamp with time zone',
      expires: new Date('2030-01-02T15:04:05.678Z'),
    });
  });

  it('refreshes updated_at on update without touching created_at', async () => {
    setClockForTests({ now: () => new Date('2030-01-01T00:00:00.000Z') });
    const id = await insertUser(db);
    setClockForTests({ now: () => new Date('2030-01-01T06:00:00.000Z') });

    await db.update(users).set({ firstName: 'Changed' });

    const [row] = await db.select().from(users);
    expect(row).toMatchObject({
      id,
      createdAt: new Date('2030-01-01T00:00:00.000Z'),
      updatedAt: new Date('2030-01-01T06:00:00.000Z'),
    });
  });
});

describe('roles, permissions and role_permissions', () => {
  it('rejects a duplicate permission code even under a different id', async () => {
    await db.insert(permissions).values({ id: 'a', code: 'users:read', description: 'x' });

    const error = await captureError(
      async () =>
        await db.insert(permissions).values({ id: 'b', code: 'users:read', description: 'y' }),
    );

    expect(mapDbError(error)).toBeInstanceOf(ConflictError);
  });

  it('rejects the same role/permission link twice (composite primary key)', async () => {
    const roleId = await ensureRole(db, 'manager');
    await db.insert(permissions).values({ id: 'users:read', code: 'users:read', description: 'x' });
    const link = { roleId, permissionId: 'users:read' };
    await db.insert(rolePermissions).values(link);

    const error = await captureError(async () => await db.insert(rolePermissions).values(link));

    expect(mapDbError(error)).toBeInstanceOf(ConflictError);
  });

  it('rejects a link to a role or permission that does not exist', async () => {
    await db.insert(permissions).values({ id: 'users:read', code: 'users:read', description: 'x' });

    const error = await captureError(
      async () =>
        await db.insert(rolePermissions).values({ roleId: 'ghost', permissionId: 'users:read' }),
    );

    expect(mapDbError(error)).toBeInstanceOf(DbReferenceError);
  });
});

describe('sessions', () => {
  it.each(AUTH_STAGES)('accepts the auth stage %s', async (authStage) => {
    const userId = await insertUser(db);

    await db.insert(sessions).values(newSession(userId, { authStage }));

    expect(await db.select({ stage: sessions.authStage }).from(sessions)).toEqual([
      { stage: authStage },
    ]);
  });

  it('rejects any other auth stage at the database level', async () => {
    const userId = await insertUser(db);

    const error = await captureError(
      async () =>
        await db.insert(sessions).values(newSession(userId, { authStage: 'ADMIN' as never })),
    );

    expect(postgresCode(error)).toBe('23514');
  });

  it('rejects a second session with the same token digest', async () => {
    const userId = await insertUser(db);
    await db.insert(sessions).values(newSession(userId));

    const error = await captureError(
      async () => await db.insert(sessions).values(newSession(userId)),
    );

    expect(mapDbError(error)).toBeInstanceOf(ConflictError);
  });

  it('rejects a session for a user that does not exist', async () => {
    const error = await captureError(
      async () =>
        await db.insert(sessions).values(newSession('00000000-0000-4000-8000-000000000099')),
    );

    expect(mapDbError(error)).toBeInstanceOf(DbReferenceError);
  });

  it('can be revoked: revoked_at is empty until set, and the row is kept', async () => {
    const userId = await insertUser(db);
    await db.insert(sessions).values(newSession(userId));
    expect((await db.select().from(sessions))[0]?.revokedAt).toBeNull();

    const revokedAt = new Date('2030-01-01T01:00:00.000Z');
    await db.update(sessions).set({ revokedAt });

    expect((await db.select().from(sessions))[0]?.revokedAt).toEqual(revokedAt);
  });

  it('defaults created_at and last_activity_at from the clock', async () => {
    setClockForTests({ now: () => new Date('2030-03-03T03:03:03.000Z') });
    const userId = await insertUser(db);

    await db.insert(sessions).values(newSession(userId));

    expect((await db.select().from(sessions))[0]).toMatchObject({
      createdAt: new Date('2030-03-03T03:03:03.000Z'),
      lastActivityAt: new Date('2030-03-03T03:03:03.000Z'),
    });
  });
});

describe('password_history', () => {
  it('belongs to an existing user and records a hash', async () => {
    const userId = await insertUser(db);
    await db.insert(passwordHistory).values({ userId, passwordHash: 'old-hash' });

    expect(await db.select().from(passwordHistory)).toMatchObject([
      { userId, passwordHash: 'old-hash' },
    ]);

    const error = await captureError(
      async () =>
        await db
          .insert(passwordHistory)
          .values({ userId: '00000000-0000-4000-8000-000000000099', passwordHash: 'h' }),
    );
    expect(mapDbError(error)).toBeInstanceOf(DbReferenceError);
  });
});

describe('security_settings', () => {
  it('accepts the default row: length 12, personal-data rule off, expiry disabled, 15 minutes idle', async () => {
    await db.insert(securitySettings).values({ id: 1 });

    expect(await db.select().from(securitySettings)).toMatchObject([
      {
        id: 1,
        minPasswordLength: 12,
        rejectPersonalDataInPassword: false,
        passwordMaxAgeDays: null,
        sessionIdleTimeoutMinutes: 15,
        updatedBy: null,
      },
    ]);
  });

  it('rejects min_password_length = 11 (the variant-2 floor) on insert and on update', async () => {
    const onInsert = await captureError(
      async () => await db.insert(securitySettings).values({ id: 1, minPasswordLength: 11 }),
    );
    expect(postgresCode(onInsert)).toBe('23514');

    await db.insert(securitySettings).values({ id: 1, minPasswordLength: 12 });
    const onUpdate = await captureError(
      async () => await db.update(securitySettings).set({ minPasswordLength: 11 }),
    );
    expect(postgresCode(onUpdate)).toBe('23514');
  });

  it('allows raising the minimum above 12', async () => {
    await db.insert(securitySettings).values({ id: 1 });

    await db.update(securitySettings).set({ minPasswordLength: 16 });

    expect((await db.select().from(securitySettings))[0]?.minPasswordLength).toBe(16);
  });

  it('refuses a second row: a different id fails the singleton CHECK, the same id the primary key', async () => {
    await db.insert(securitySettings).values({ id: 1 });

    const otherId = await captureError(
      async () => await db.insert(securitySettings).values({ id: 2 }),
    );
    const sameId = await captureError(
      async () => await db.insert(securitySettings).values({ id: 1 }),
    );

    expect(postgresCode(otherId)).toBe('23514');
    expect(mapDbError(sameId)).toBeInstanceOf(ConflictError);
    expect(await db.select().from(securitySettings)).toHaveLength(1);
  });

  it('records which user changed the settings, and only an existing one', async () => {
    const adminId = await insertUser(db);
    await db.insert(securitySettings).values({ id: 1, updatedBy: adminId });
    expect((await db.select().from(securitySettings))[0]?.updatedBy).toBe(adminId);

    const error = await captureError(
      async () =>
        await db
          .update(securitySettings)
          .set({ updatedBy: '00000000-0000-4000-8000-000000000099' }),
    );
    expect(mapDbError(error)).toBeInstanceOf(DbReferenceError);
  });
});

describe('tickets', () => {
  const newTicket = (
    createdByUserId: string,
    overrides: Partial<typeof tickets.$inferInsert> = {},
  ) => ({
    title: 'Printer is broken',
    description: 'It prints blank pages.',
    createdByUserId,
    ...overrides,
  });

  it.each(TICKET_STATUSES)('accepts the status %s', async (status) => {
    const creator = await insertUser(db);

    await db.insert(tickets).values(newTicket(creator, { status }));

    expect(await db.select({ status: tickets.status }).from(tickets)).toEqual([{ status }]);
  });

  it.each(['CLOSED', 'open', ''])('rejects the status %j at the database level', async (status) => {
    const creator = await insertUser(db);

    const error = await captureError(
      async () => await db.insert(tickets).values(newTicket(creator, { status: status as never })),
    );

    expect(postgresCode(error)).toBe('23514');
  });

  it('starts a ticket as OPEN and unassigned, with a UUID id and timestamps from the clock', async () => {
    setClockForTests({ now: () => new Date('2030-03-03T03:03:03.000Z') });
    const creator = await insertUser(db);

    await db.insert(tickets).values(newTicket(creator));
    const [row] = await db.select().from(tickets);

    expect(row?.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(row).toMatchObject({
      status: 'OPEN',
      createdByUserId: creator,
      assignedToUserId: null,
      createdAt: new Date('2030-03-03T03:03:03.000Z'),
      updatedAt: new Date('2030-03-03T03:03:03.000Z'),
    });
  });

  it('refuses a ticket without a creator and one whose creator does not exist', async () => {
    const missing = await captureError(
      async () => await db.insert(tickets).values({ title: 't', description: 'd' } as never),
    );
    const ghost = await captureError(
      async () =>
        await db.insert(tickets).values(newTicket('00000000-0000-4000-8000-000000000099')),
    );

    expect(postgresCode(missing)).toBe('23502');
    expect(mapDbError(ghost)).toBeInstanceOf(DbReferenceError);
  });

  it('refuses an assignee that does not exist, but allows having none', async () => {
    const creator = await insertUser(db);
    await db.insert(tickets).values(newTicket(creator, { assignedToUserId: null }));

    const error = await captureError(
      async () =>
        await db
          .insert(tickets)
          .values(newTicket(creator, { assignedToUserId: '00000000-0000-4000-8000-000000000099' })),
    );

    expect(mapDbError(error)).toBeInstanceOf(DbReferenceError);
    expect(await db.select().from(tickets)).toHaveLength(1);
  });

  it('keeps creator and assignee apart: they may be different users, or the same one', async () => {
    const creator = await insertUser(db, { login: 'guest1' });
    const employee = await insertUser(db, { login: 'employee1' });

    await db.insert(tickets).values(newTicket(creator, { assignedToUserId: employee }));
    await db.insert(tickets).values(newTicket(employee, { assignedToUserId: employee }));

    expect(
      await db.select({ by: tickets.createdByUserId, to: tickets.assignedToUserId }).from(tickets),
    ).toEqual([
      { by: creator, to: employee },
      { by: employee, to: employee },
    ]);
  });

  it('refreshes updated_at when the status changes, without touching created_at', async () => {
    setClockForTests({ now: () => new Date('2030-01-01T00:00:00.000Z') });
    const creator = await insertUser(db);
    await db.insert(tickets).values(newTicket(creator));
    setClockForTests({ now: () => new Date('2030-01-01T06:00:00.000Z') });

    await db.update(tickets).set({ status: 'RESOLVED' });

    expect((await db.select().from(tickets))[0]).toMatchObject({
      status: 'RESOLVED',
      createdAt: new Date('2030-01-01T00:00:00.000Z'),
      updatedAt: new Date('2030-01-01T06:00:00.000Z'),
    });
  });
});
