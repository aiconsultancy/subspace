---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-04-store-slice.md, task-17-issue-lookup.md]
work-items: []
---

# Port issue snapshot facts

**Covers:** REQ-03 and the scope and snapshot guarantees in REQ-04.

Own `issueSnapshot` and `issueProgress` in `src/issues.ts`,
`src/stores/issue-snapshot/` and `tests/issue-snapshot-store.test.ts`
under `subspace-api`. Load labels, live comment and todo counts, the
latest activity, blockers, linked pull requests, member placement and
tracker progress through native stores. Keep DTO mapping and any caller's
snapshot transaction intact. Move PostgreSQL queries without changing
their filters, ordering or recursion. Implement cycle-safe recursion
and the same bounded samples on SQLite.

Use real migrated databases and test grouped counts, equal-time activity
ordering, tracker cycles, archived children and another organisation's
records. Keep runtime calls on PostgreSQL. Do not port filtering, issue
detail or todo reads and writes in this task. Run the existing issue
HTTP regressions and pinned API checks.

## Evidence

Both engines returned the same facts for grouped counts, tied activity,
linked pull requests and tracker cycles. The SQLite recursive query counts
all reachable issues and returns at most 40 samples per tracker in the
caller's deferred snapshot. SQLite label ordering follows the pinned
PostgreSQL image's bytewise order. The existing PostgreSQL query keeps
the configured database collation.

Pinned lint and typecheck passed. The combined suite passed 788 tests
across 61 files with no failures or skips.
