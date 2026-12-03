---
status: in-progress
author: "GPT-6.2 Sol, coding agent"
created: "2026-12-02"
approval:
  by: "Project owner (session user)"
  date: "2026-12-02"
work-items: []
---

# Intent: SQLite as a Subspace API database option

## Problem and reason to act

The Subspace API requires a PostgreSQL server. An operator should be able to
run the API against a local SQLite file instead, without running a separate
database service.

## Affected users and systems

This change affects people who run `subspace-api` locally or operate their own
instance. Existing PostgreSQL operators and API clients should not need to
change anything.

## Desired outcome and success measures

- An operator can explicitly select SQLite, initialise an empty database, and
  retain data across API restarts.
- Existing PostgreSQL installations keep working with their current
  configuration, data, and migration workflow.
- Clients get the same API behaviour on either database. Verification must
  exercise both backends, including data integrity and access controls.

## Constraints and exclusions

- Keep PostgreSQL as the default for existing deployments. Do not switch the
  database automatically or fall back to SQLite when PostgreSQL is unavailable.
- Limit the proposed SQLite deployment to one API instance on one machine with
  a persistent local database file. Sharing the file between replicas and
  moving existing data between PostgreSQL and SQLite are outside this proposal.
- Leave the fleet installer, its bundled PostgreSQL setup, and IRC storage
  unchanged. SQLite is an option for the API, not an installer mode.

## Evidence and open questions

The [API README](../../../subspace-api/README.md) documents `DATABASE_URL` as a
PostgreSQL connection URL and describes the existing startup and migration
workflow. The [migration runner](../../../subspace-api/scripts/migrate.ts)
uses PostgreSQL advisory locks and checks the PostgreSQL migration ledger.

The current database does more than store rows. An
[inbox trigger](../../../subspace-api/drizzle/20261119042922_issue_inbox/migration.sql)
creates issue notifications, and the [live updates service](../../../subspace-api/src/updates.ts)
uses PostgreSQL `LISTEN`. A backend change must preserve these effects, not
just return the same OpenAPI document.

The [push check](../../../scripts/check-push.py) runs `bun test` without
starting a database or API. A passing push check alone does not establish
backend parity.

The [fleet installation guide](../../../INSTALL.md) describes a bundled
PostgreSQL setup with separate databases for the API and IRC history. The API
option need not change that deployment.

The project owner accepted single-instance self-hosting, not just development
and tests. The fleet installer, IRC storage and cross-engine data transfers
remain out of scope.
