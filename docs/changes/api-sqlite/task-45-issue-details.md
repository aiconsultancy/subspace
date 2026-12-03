---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-10-issue-relations.md, task-17-issue-lookup.md, task-22-issue-snapshots.md, task-23-todos.md, task-41-issue-summaries.md]
work-items: []
---

# Port issue detail and linked relation pages

**Covers:** REQ-03 and read snapshots and organisation scope in REQ-04.

Port the transaction-scoped detail returned by issue writes and the
page of linked issue summaries. Reuse the shared summary, page keys,
snapshot and todo projection. Preserve parent and duplicate
references, archived-child exclusion, mentions, relation directions
and cursor scope. Keep the PostgreSQL queries and caller transactions.

Use a deferred snapshot when opening a SQLite read transaction.
Detail reads from an existing write transaction must reuse it. The
separate approval status check on issue GET is not part of this task.
Test both engines for parent and duplicate references, child
continuation, mentions, todos and foreign records. Do not change
HTTP or MCP routing, filtering or issue writes.

## Evidence

Both stores returned parent and duplicate references, active child
pages, mentions and todos within organisation scope. SQLite detail
also saw an uncommitted write in its caller's transaction. The
focused run passed 113 tests with no failures or skips. Typecheck
and lint passed.
