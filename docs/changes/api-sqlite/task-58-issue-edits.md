---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-37-issue-comparison-keys.md, task-42-issue-relation-writes.md, task-43-human-approvals.md, task-44-fleet-ownership.md, task-47-issue-media-references.md, task-50-create-issue.md]
work-items: []
---

# Port issue edits and archive

**Covers:** REQ-03 and version, transaction and event guarantees in REQ-04.

Share the order of the edit and archive checks. Reuse creation's
validation for references without changing existing PostgreSQL
queries or locks. Keep primary edits, tracker child changes, tracker
refresh, activity and the returned detail in one SQLite transaction.
Update searchable text with its comparison keys.

Test both engines for a concurrent version conflict, stale and
idempotent archive, readiness and human approval, cross-project
tracker changes and rollback after a refused child. Verify that a
rolled-back edit produces no audit, inbox or live event. Leave
project moves, comments and backend selection unchanged.

## Evidence

Both engines returned one winner for competing versions. Tracker
edits applied across projects, and a refusal after a child change
rolled back the whole edit without a live event. Archive was
idempotent. The focused run passed 241 tests without failures or
skips. Typecheck and lint passed.
