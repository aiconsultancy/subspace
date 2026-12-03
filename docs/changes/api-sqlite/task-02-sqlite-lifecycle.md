---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: []
work-items: []
---

# Prove SQLite file and migration lifecycle

**Covers:** REQ-01, REQ-02 and the transaction primitive for REQ-04.

Own `subspace-api/src/db/sqlite.ts`, `subspace-api/src/db/sqlite-migrations.ts`,
`subspace-api/tests/sqlite-foundation.test.ts`, `subspace-api/package.json`
and `subspace-api/bun.lock`. Keep the module internal: do not edit `db.ts`,
`config.ts`, `scripts/migrate.ts`, the image, or either schema or migration
directory. Test with temporary files and migrations. Pin the Effect SQLite
driver to `4.1.4`.

Expose a scoped native Drizzle SQLite handle. An ordinary open must not
create a file. An explicit migrate operation may create it. Use the existing
Drizzle folder format; accept the migration directory as input. Hold the
outer write transaction before reading the ledger; verify foreign keys on
connections that apply application writes. Implement a non-mutating status
check that leaves an absent file absent. Return typed results and errors,
never configuration values or SQL in operator errors.

Use TDD and boundary discipline. Run `bun test tests/sqlite-foundation.test.ts`
with Bun 1.4.4, then typecheck and lint. Prove a new file can migrate and
reopen, missing and pending checks are distinguished, repeating migration is
safe, a broken migration is not recorded and transactions preserve rows and
post-commit callback behaviour. Test the outer lock with two connections or
processes and check that constraints are actually enforced.

## Evidence

The integrated branch passed all 20 SQLite lifecycle tests, including private
file creation, a non-mutating check, foreign-key enforcement, a two-process
migration race and recovery after interruption. An empty migration folder
failed the new test before the guard was added and now fails without creating
a database. Four live-update source tests also passed. Bun 1.4.4 typecheck
and lint passed. This is an internal module; the API and migration CLI still
select PostgreSQL only.
