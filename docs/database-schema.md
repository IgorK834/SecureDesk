# Database schema

SecureDesk uses PostgreSQL 17 through Drizzle's `pg-core` schema and an asynchronous `pg.Pool`.

| Component                                | Source                                                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Drizzle tables and types                 | [Schema](../apps/backend/src/server/db/schema/index.ts)                                                 |
| Deployed schema and triggers             | [PostgreSQL migrations](../apps/backend/src/server/db/migrations-postgres)                              |
| Pool, transactions and audit commit hook | [Connection](../apps/backend/src/server/db/connection.ts)                                               |
| Roles and startup checks                 | [Configuration](../apps/backend/src/server/db/postgres-config.ts)                                       |
| Demo data                                | [Seeds](../apps/backend/src/server/db/seeds)                                                            |
| Legacy database                          | [SQLite schema](database-schema-sqlite-legacy.md) and [import runbook](migration-sqlite-to-postgres.md) |

## Connections and migrations

`DATABASE_URL` uses `securedesk_app`. `DATABASE_MIGRATOR_URL` uses `securedesk_migrator`, which
owns the public schema and applies migrations. Startup verifies the application's effective role
and rejects elevated privileges or schema creation rights. The API reuses one pool per process,
with a 10-connection limit, a 30-second idle timeout and a 15-second statement timeout.

Use `npm run db:up` and `npm run db:migrate` for local PostgreSQL. Append migration files under
`migrations-postgres` and register them in the [migration runner](../apps/backend/src/server/db/migrate-postgres.ts).
Applied versions are recorded in `securedesk_migrations`. Use the baseline as the starting point
on a new PostgreSQL server. The SQLite histories are frozen for import compatibility.

`40001` and `40P01` restart the entire transaction for up to three total attempts. The
transaction-scoped advisory lock serializes service writes under PostgreSQL's default
`READ COMMITTED` isolation. It protects session checks and updates, credential attempt
reservations and audit sequence allocation across app processes. The audit anchor advances
after commit. The app can read and append audit entries. PostgreSQL rejects audit updates,
deletions and truncation through role grants and database triggers.

## SQLite parity

The import integration test compares the table and column lists of the frozen SQLite migrations
with a migrated PostgreSQL database. All 15 application tables and all legacy columns are
preserved. The test allows one PostgreSQL-only application column, `login_attempts.sequence`,
which establishes a stable ordering for attempts with equal timestamps. Import inserts attempts
in SQLite `rowid` order so it preserves tie order. Migration bookkeeping is engine-specific.

| Stored value                 | PostgreSQL representation                                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Record UUIDs                 | `uuid`. Role and permission codes stay text                                                                                                |
| Epoch-millisecond timestamps | `timestamptz`. Optional lifecycle times are nullable until that action occurs                                                              |
| Integer flags                | `boolean`                                                                                                                                  |
| Security event details       | `jsonb`                                                                                                                                    |
| Audit sequence               | `bigint GENERATED ALWAYS AS IDENTITY`. An explicit sequence binds each canonical entry to its predecessor and preserves the imported chain |
| Audit timestamp and details  | `text`. The `sd-audit-v1` chain depends on the exact timestamp and JSON bytes                                                              |
| Normalized login             | `text` with a unique index on the normalized value                                                                                         |
| Closed sets of values        | `text` with `CHECK` constraints                                                                                                            |

## Seeding

Run `npm run db:seed` with the migrator URL to create roles, permissions, settings, the built-in
`ADMIN` and demo accounts. The seed preserves existing credentials on rerun. Newly generated
passwords are written to the owner-readable file `apps/backend/.local/initial-credentials.txt`.
Every seeded account must replace its temporary password at first sign-in.

### ADMIN does not lapse after 12 hours

The initial built-in ADMIN credential has no expiry because no other account can recover it.
An administrator-initiated password reset still gets the regular 12-hour window. To recover
a disposable development instance with a lost ADMIN credential, create and seed a fresh
PostgreSQL database.

## Entity relationship diagram

This diagram reflects the migrated PostgreSQL catalog. It omits migration bookkeeping.
To refresh the standalone Mermaid source from a migrated development database, run
`node --env-file=.env.postgres scripts/postgres-schema.mjs > docs/database-schema.mmd`.
Update the embedded diagram at the same time. The schema tests check both copies and
exercise indexes, foreign keys, checks and protection triggers.

```mermaid
erDiagram
  audit_log {
    bigint seq PK "generated identity"
    uuid id
    text occurred_at
    text actor_type
    uuid actor_user_id FK "nullable"
    text actor_login "nullable"
    text subject_login "nullable"
    text subject_ref "nullable"
    text ip "nullable"
    text action
    text description
    text outcome
    text details
    text request_id
    text prev_hash
    text entry_hash
  }
  canary_webhook_receipts {
    text digest PK
    bigint received_at
  }
  captcha_challenges {
    uuid id PK
    text purpose
    text answer_mac
    timestamptz created_at
    timestamptz expires_at
    timestamptz consumed_at "nullable"
    text ip_key
  }
  honeytokens {
    text id PK
    text kind
    text label
    text login_normalized "nullable"
    text alert_url_env "nullable"
    boolean enabled "default true"
    timestamptz created_at
    timestamptz last_triggered_at "nullable"
    integer trigger_count "default 0"
  }
  login_attempts {
    uuid id PK
    text login_normalized "nullable"
    text ip_key
    text kind
    text outcome
    timestamptz occurred_at
    timestamptz resolved_at "nullable"
    bigint sequence "generated identity"
  }
  loki_ship_cursor {
    integer id PK
    text destination
    bigint last_seq
    text last_hash
    text lease_owner "nullable"
    bigint lease_until "default 0"
  }
  password_history {
    uuid id PK
    uuid user_id FK
    text password_hash
    timestamptz created_at
  }
  permissions {
    text id PK
    text code
    text description
  }
  role_permissions {
    text role_id PK, FK
    text permission_id PK, FK
  }
  roles {
    text id PK
    text name
    text description
  }
  security_events {
    uuid id PK
    text type
    text severity
    timestamptz occurred_at
    text ip_key "nullable"
    text user_agent "nullable"
    text login_normalized "nullable"
    uuid user_id FK "nullable"
    text honeytoken_id FK "nullable"
    jsonb details
    text request_id
    timestamptz acknowledged_at "nullable"
    uuid acknowledged_by FK "nullable"
    text alert_status "default 'NONE'::text"
    timestamptz alert_attempted_at "nullable"
  }
  security_settings {
    integer id PK
    integer min_password_length "default 12"
    boolean reject_personal_data_in_password "default false"
    integer password_max_age_days "nullable"
    integer session_idle_timeout_minutes "default 15"
    integer max_failed_login_attempts "default 5"
    integer ip_failed_attempt_limit "default 20"
    integer spraying_distinct_login_threshold "default 8"
    integer security_event_retention_days "default 90"
    timestamptz updated_at
    uuid updated_by FK "nullable"
  }
  sessions {
    uuid id PK
    uuid user_id FK
    text token_hash
    timestamptz created_at
    timestamptz last_activity_at
    timestamptz expires_at
    timestamptz revoked_at "nullable"
    text auth_stage
  }
  tickets {
    uuid id PK
    text title
    text description
    text status "default 'OPEN'::text"
    uuid created_by_user_id FK
    uuid assigned_to_user_id FK "nullable"
    timestamptz created_at
    timestamptz updated_at
  }
  users {
    uuid id PK
    text login
    text login_normalized
    text first_name
    text last_name
    text role_id FK
    text password_hash
    boolean must_change_password
    timestamptz temporary_password_expires_at "nullable"
    timestamptz password_changed_at "nullable"
    boolean is_blocked "default false"
    timestamptz deleted_at "nullable"
    timestamptz created_at
    timestamptz updated_at
    text totp_secret_encrypted "nullable"
    timestamptz totp_enabled_at "nullable"
    integer totp_last_used_step "nullable"
  }
  users |o--o{ audit_log : "actor_user_id"
  users ||--o{ password_history : "user_id"
  permissions ||--o{ role_permissions : "permission_id"
  roles ||--o{ role_permissions : "role_id"
  users |o--o{ security_events : "acknowledged_by"
  honeytokens |o--o{ security_events : "honeytoken_id"
  users |o--o{ security_events : "user_id"
  users |o--o{ security_settings : "updated_by"
  users ||--o{ sessions : "user_id"
  users |o--o{ tickets : "assigned_to_user_id"
  users ||--o{ tickets : "created_by_user_id"
  roles ||--o{ users : "role_id"
```
