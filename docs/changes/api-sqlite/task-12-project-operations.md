---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-09-project-lookup.md]
work-items: []
---

# Port project listing and issue numbering

**Covers:** REQ-03 and the shared project counter in REQ-04.

Own the `listProjects` and `takeIssueNumber` paths in `src/projects.ts`,
new `src/stores/project-operations/` and `tests/project-operations-store.test.ts`.
Keep case-insensitive project filters, archived-state visibility, cursor
scoping, and DTO projection in the shared project domain. Move the raw
PostgreSQL project and lead SELECT and the atomic counter UPDATE without
changing them. Make the SQLite versions native and typed. Do not issue an
independent transaction from the counter: it belongs to the caller's
issue creation transaction on both backends.

Test equivalent list results, including Unicode search, continuation and
organisation scoping. Race independent number reservations, verify each
number is claimed once, and roll a reservation back. Keep existing API
callers on PostgreSQL. Run issue creation and project regression tests,
typecheck and lint.

## Evidence

Both engines passed shared list tests, including Unicode search and
continuation with equal names. A race across independently opened
transactions returned distinct issue numbers. A rolled-back reservation
did not advance the counter. The integrated run passed 650 tests with no
failures or skips, plus pinned typecheck and lint.
