---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-09-project-lookup.md, task-17-issue-lookup.md, task-37-issue-comparison-keys.md]
work-items: []
---

# Port issue move planning

**Covers:** Issue move preview and revalidation in REQ-03 and REQ-04.

Share the move preview with the plan used in the write transaction.
Keep PostgreSQL's repeatable-read preview and its write locks. Use a
deferred SQLite read snapshot for a preview and let a future SQLite
writer evaluate the same plan inside its own transaction. Preserve
the preview token format and the reference database's identifier order.

Exercise both engines for subtree ordering, state and estimate
mapping, stale versions and foreign or archived destinations. Leave
issue move mutations, approval supersession and backend selection
unchanged.

## Evidence

Both engines produced the same token, ordered subtree and state
mapping on the shared fixture. Both passed the refusal cases.
The combined focused run passed 350 tests without failures or skips.
