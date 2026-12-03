---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-04-store-slice.md, task-06-change-source.md]
work-items: []
---

# Provide a SQLite issue update source

**Covers:** Issue change publication in REQ-04.

Give SQLite one process-local source and publisher through
`IssueChangeSource`. Use the existing transaction callback to publish
only after commit. The existing hub owns filtering, admission and
buffering for each SSE connection. Keep PostgreSQL's `LISTEN` and
startup unchanged.

Drive the shared hub from a real SQLite write. Check the event after
commit, organisation and project filtering, no event after rollback
and scope cleanup.

## Evidence

A real SQLite commit reached matching subscribers on the shared
hub. Rolled-back writes sent nothing, and a later subscription
did not replay earlier commits. The focused integration run passed
284 tests without failures or skips. Startup does not yet select
this source.
