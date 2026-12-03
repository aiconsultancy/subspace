---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-04-store-slice.md]
work-items: []
---

# Port project and lead lookup

**Covers:** REQ-03 and the organisation boundary in REQ-04.

Own `subspace-api/src/stores/project-lookup/`, the scoped query and
`readProject` wiring in `subspace-api/src/projects.ts`, and
`subspace-api/tests/project-lookup-store.test.ts`. Keep the existing
PostgreSQL join and scoping, including organisation on the lead join.
Use native SQLite tables to return the same typed project and lead rows.
Keep 404 creation, visibility and DTO decisions in the existing caller.
Preserve project key case handling, UUID case handling and the current
key-versus-ID rule. Do not alter other query paths, add a backend flag or
change the project write or list implementations.

In shared tests, exercise lookup by key and UUID, normalisation, missing
and foreign references, and the lead on the matched project. Use real
migrated databases. Confirm the existing project and issue HTTP tests
still pass on PostgreSQL, with pinned typecheck and lint.

## Evidence

Both engines resolved project references and returned the matching lead.
Removing scope or key normalisation failed the relevant test; removing
UUID lowercasing failed SQLite's uppercase UUID case. Existing PostgreSQL
HTTP project tests, pinned typecheck and lint passed. The integrated
suite passed 582 tests, with no failures or skips.
