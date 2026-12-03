---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-44-fleet-ownership.md, task-49-get-issue.md, task-72-decision-writes.md, task-77-move-preview.md]
work-items: []
---

# Port issue move writes

**Covers:** Moving issue subtrees in REQ-03 and REQ-04.

Revalidate the preview under the write lock. Keep scoped ownership,
approval checks, aliases, numbering, tracker refresh and both
project events. The identifier stays ASCII and has no comparison
key. Compute the returned issue from the same transaction.

Exercise both engines for stale previews, concurrent moves, aliases,
approvals and rollback. Leave move planning, route schemas and
backend selection unchanged.

## Evidence

Both engines passed the stale-token and concurrent-write checks,
alias lookup, destination approval refusal and rollback. SQLite
sent an event to both projects for each moved issue after commit.
The focused integration run passed 327 tests without failures
or skips.
