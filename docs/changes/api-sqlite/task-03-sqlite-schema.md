---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: []
work-items: []
---

# Create the separate SQLite schema

**Covers:** REQ-02 and the database constraints for REQ-04.

Own `subspace-api/src/db/sqlite-schema.ts`, `subspace-api/drizzle.sqlite.config.ts`,
`subspace-api/drizzle-sqlite/` and `subspace-api/tests/sqlite-schema.test.ts`.
The SQLite declarations and generated baseline describe the final PostgreSQL
schema, not its data migration history. Keep the PostgreSQL schema and ledger
untouched. Include current table, key and relationship constraints. Map UUIDs
to canonical text, JSON and scopes to validated JSON text, and timestamps to
millisecond integers mapped to `Date`. Do not recreate the PostgreSQL triggers
here; document each projection or write invariant the stores must supply.

Use native types, not a cast from either dialect's schema. Run `bunx
drizzle-kit generate --config drizzle.sqlite.config.ts` with Bun 1.4.4,
verify the baseline applies to a clean SQLite file and that generation reruns
without unintended changes. Run `bun test tests/sqlite-schema.test.ts`,
typecheck and lint. Exercise composite foreign keys, cascades, partial
uniqueness and validated scope data. Report any constraint whose semantics
cannot be preserved.

The integrator owns `subspace-api/.oxfmtrc.json` and `subspace-api/tsconfig.json`.
Treat SQLite's generated snapshots like PostgreSQL's for formatting, and
include the SQLite generator configuration in the normal typecheck.

## Evidence

The corrected baseline applied through the internal SQLite migrator to a
clean file. It produced 50 application tables, reported no pending
migrations and passed `integrity_check` and `foreign_key_check`. Regenerating
against the existing baseline left both files byte-identical. A fresh
generation produces a new snapshot ID. The 49 schema tests cover malformed
dates, composite references, cascades and partial uniqueness. The integrated
API suite passed 522 tests with no failures or skips; pinned typecheck and
lint passed. The existing PostgreSQL migration tree is unchanged.

Locale-sensitive name equality and ordering remain a store parity check.
The schema uses ASCII folding where PostgreSQL already uses `COLLATE "C"`;
do not assume the same rule for every other PostgreSQL expression index.
