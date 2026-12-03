---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-09-project-lookup.md, task-10-issue-relations.md, task-17-issue-lookup.md]
work-items: []
---

# Port issue relation writes

**Covers:** REQ-03 and issue graph integrity in REQ-04.

Port the relation writer called by issue creation and edits. Share
reference validation, canonical direction, removals before additions,
duplicate-chain validation and the resulting state transition. Keep
the current caller's PostgreSQL transaction and statements. Run
SQLite reads and writes on the caller's write transaction.

Test both engines for direction and idempotency, removal of a link to
an archived issue, rejection of foreign or invalid targets, rejection
of duplicate cycles, restoration of the default state and rollback.
Leave issue versions, audit, activity and publication to the caller;
do not change the HTTP handlers or the relation read store.

## Evidence

Both engines preserved edge direction and duplicate state transitions,
rejected the same invalid targets, and rolled failed changes back.
The focused run passed 95 tests without failures or skips. Pinned
typecheck and lint passed.
