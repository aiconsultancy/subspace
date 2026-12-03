---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-20-sqlite-lowercase.md]
work-items: []
---

# Port document type management

**Covers:** REQ-03 and the version and name guarantees in REQ-04.

Own `src/project-documents/types.ts`, `src/stores/document-types/`
and their store tests in `subspace-api`. Port listing, active type
lookup, creation, rename and retirement. Keep permissions, version
conflicts, paging and response fields shared. Keep PostgreSQL's queries
and locks. `types.ts` is the only document-type writer; `records.ts`,
`documents.ts` and `document-approval-policy.ts` only read the types.

Add a SQLite-only `name_key` to the unreleased baseline and index it
with the organisation ID. Derive the key from the measured Alpine
mapping in the same statement that saves the name. Treat retired names
as reserved, as PostgreSQL does. Keep the extra column out of document
type responses and declare this difference in schema conformance tests.
PostgreSQL migrations and runtime backend selection stay unchanged.

Verify Unicode collisions, stale versions, same names across
organisations, retirement and a rolled-back rename. Check that a
rename releases its old key and that the SQLite unique index rejects
a duplicate key even without the policy's precheck.

## Evidence

Both stores rejected Unicode name collisions and kept retired names
reserved. One concurrent rename won; the other returned 409 with the
current version. SQLite rolled back the name and key together and
refused a direct insert with a duplicate key. Regenerating the baseline
reported no changes. The focused run passed 125 tests with no failures
or skips, plus pinned typecheck and lint.
