---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-04-store-slice.md, task-17-issue-lookup.md]
work-items: []
---

# Port tracker state refresh

**Covers:** REQ-03 and derived writes and live updates in REQ-04.

Port only `refreshTrackers` in `src/issues.ts`. The caller owns the
write transaction. Share tracker state selection, versions, timestamps
and activity rules; keep the PostgreSQL queries and call sites. Ascend
through normal issues and archived trackers without changing them.
When an active tracker changes state, update it and record
`issue.state-derived` in the same transaction.

Exercise both engines on real migrated stores with children in
different states, archived children and trackers nested through a
normal issue. Verify that a matching state produces no side effects and
that rollback leaves no state change, audit row or event. Reuse the
SQLite issue activity transaction and the existing state derivation
policy. Do not port workflow changes or other issue mutations here.

## Evidence

Both engines derived tracker states from active children, traversed
normal ancestors and left unchanged and archived trackers alone.
A failed transaction left no state change, audit row or live event.
The focused run passed 106 tests without skips or failures, plus
pinned typecheck and lint. The walk retains the existing assumption
that writes prohibit cyclic ancestry.
