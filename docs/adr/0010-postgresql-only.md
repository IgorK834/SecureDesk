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

## Consequences

- Good: one runtime dialect, one migration history, one trigger implementation, least-privilege runtime. The legacy migrations remain available to the SQLite importer.
- Bad: the zero-setup demo is gone; `docker compose up` replaces it. Tests need Docker.

## Related

SD-104 to SD-109 in the Module 4 backlog.
