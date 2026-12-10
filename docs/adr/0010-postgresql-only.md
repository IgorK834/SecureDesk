---
status: accepted
date: 2026-11-27
---

# Use PostgreSQL with disposable test databases

## Context and problem statement

SQLite ([ADR 0007](0007-sqlite-as-the-database.md)) limits SecureDesk to one writer and one
process, and offers no database roles. Supporting both engines would double migrations, triggers
and test paths.

## Considered options

- Keep SQLite, add PostgreSQL as an option.
- Move to PostgreSQL and drop SQLite.

## Decision outcome

PostgreSQL is the runtime database (decision D4-01). Tests start a disposable PostgreSQL container
and allocate isolated databases from a migrated template. Two roles, `securedesk_migrator` and `securedesk_app`, separate
schema changes from runtime access. The `sd-audit-v1` format is unchanged (D4-03).

## Transaction locking

Application write transactions acquire the existing transaction-scoped PostgreSQL advisory lock
before reading shared state. The same lock protects audit sequence allocation, credential
reservations and session changes. It releases when the transaction commits or rolls back.

A PostgreSQL 17 loopback benchmark measured 50 contended transactions across two connections,
with 25 transactions per connection. Across seven measured iterations, the median was 15.4 ms
for the advisory lock and 16.2 ms for `SELECT … FOR UPDATE` on a shared row. Both serialized the
work. The advisory lock also avoids maintaining a dedicated lock row.

## Consequences

- Good: one runtime dialect, one migration history, one trigger implementation, least-privilege runtime. The legacy migrations remain available to the SQLite importer.
- Bad: the zero-setup demo is gone; `docker compose up` replaces it. Tests need Docker.

## Related

SD-104 to SD-109 in the Module 4 backlog.
