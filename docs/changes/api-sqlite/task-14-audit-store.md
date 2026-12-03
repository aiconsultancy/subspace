---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-04-store-slice.md, task-09-project-lookup.md]
work-items: []
---

# Port explicit audit reads and writes

**Covers:** REQ-03 and the audit and organisation boundaries in REQ-04.

Own `src/audit.ts`, `src/stores/audit/` and `tests/audit-store.test.ts`
under `subspace-api`. Port `recordAudit` and the storage operations behind
`listAudit`. Share attribution, caller permissions, input-range
validation, project lookup outcomes, page scoping and DTO enrichment.
Keep PostgreSQL's predicates and existing service usage. Run SQLite
queries natively, preserving framework row types and handling UUID case.
Audit writes join the caller's transaction. This task does not port
the issue activity trigger; its equivalent is already in task 04.

Test human and agent visibility, matching filters and pages, another
organisation's records, and audit rollback with real migrated files and
isolated loopback PostgreSQL. Keep the runtime API configured for
PostgreSQL, and run the existing audit and issue HTTP regressions plus
pinned typecheck and lint.

## Evidence

Both native stores passed visibility, filter and cursor tests. The write
tests confirmed that rolling back a caller's transaction removes its audit
row. The integrated audit and HTTP regression run passed 81 tests with
no failures or skips. Pinned typecheck and lint passed.
