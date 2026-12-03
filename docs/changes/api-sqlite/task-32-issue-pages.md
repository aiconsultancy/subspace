---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-22-issue-snapshots.md]
work-items: []
---

# Port issue page ordering and cursor positions

**Covers:** Issue ordering and pagination in REQ-03.

Share issue cursor encoding, scope and position validation. Keep the
PostgreSQL sort expressions, predicates and response format. Use SQLite
row-value comparisons on the existing index keys and scope the joined
issue, state and project to the caller's organisation. The caller owns
the read transaction so that it can load snapshot facts for the page.

Run identical page traversals on both engines for manual, priority,
created and activity ordering. Cover equal timestamps, priority zero,
foreign rows and a continuation after its anchor is removed. Leave issue
filters, grouped counts and the runtime backend unchanged.

## Evidence

Traversals on both engines returned every issue exactly once in all four
orders. SQLite rejected a cursor from another ordering and resumed after
deletion of the anchor. The focused run passed 92 tests with no failures
or skips. Pinned typecheck and lint passed.
