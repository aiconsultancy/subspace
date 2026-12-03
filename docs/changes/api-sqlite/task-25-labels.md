---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-14-audit-store.md]
work-items: []
---

# Port issue label operations

**Covers:** REQ-03 and the name and audit guarantees in REQ-04.

Own the label handlers' database operations in `src/projects.ts` and
`src/planning.ts`, plus `src/stores/labels/` and
`tests/labels-store.test.ts` under `subspace-api`. Port listing, creation
and update. Preserve exact-name uniqueness, archived-state filtering,
cursor scope and the administrator restriction on renaming the frontend
label. Leave PostgreSQL's lock and queries in place. SQLite owns the
transaction that reads the approval policy, updates a label and writes
its audit record.

Verify exact-name collisions, same names in different organisations,
pagination, archived labels, frontend rename authority and rollback
on audit failure. Run the existing label HTTP and MCP regressions and
pinned checks. Do not change label assignment on issues, the schema,
or runtime backend selection.

## Evidence

Both stores preserved exact-name uniqueness, organisation scope and
cursor rules. Tests exercised the frontend rename restriction and
confirmed that a forced audit failure rolls back both the rename and
its audit row. The combined run passed 738 tests with no failures or
skips. Pinned typecheck and lint passed.
