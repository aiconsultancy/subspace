---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-09-project-lookup.md, task-36-tracker-refresh.md, task-37-issue-comparison-keys.md, task-43-human-approvals.md]
work-items: []
---

# Port workflow and estimate settings

**Covers:** REQ-03 and workflow integrity in REQ-04.

Port workflow replacement, state deletion, estimate preview and estimate
scale changes. Share operation order and policy, including which state IDs
and names are compared in JavaScript. Keep PostgreSQL queries and locks.
On SQLite, write the state name with its comparison key. Run mutations,
approval checks, tracker refresh, activity and audit in one write
transaction. Publish changes only after commit.

Exercise both engines for name and position changes, stale versions,
state replacement, estimate remapping and rollback after an approval
refusal. Keep the HTTP contract and backend selection unchanged.

## Evidence

Both engines replaced and removed states, derived tracker state and
mapped estimates. The tests checked that a failed audit restored
readiness and removed the activity it would have committed. SQLite
kept name keys current and the PostgreSQL operation retained its
organisation lock. The focused run passed 106 tests without failures
or skips. Typecheck and lint passed.
