---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-04-store-slice.md, task-09-project-lookup.md, task-29-mention-people.md, task-30-project-updates.md]
work-items: []
---

# Port project milestones

**Covers:** REQ-03 and versions and related writes in REQ-04.

Port milestone list, progress, create, edit and removal. Keep
selection, order, DTOs and positions shared. Preserve PostgreSQL
queries and organisation locks. SQLite reads use a deferred snapshot
and writes share the issue activity transaction. Deleting a milestone
clears its references, increments affected issue versions and
records issue activity and audit before commit.

Test both databases for grouped progress, archived and foreign
projects, insertion and reordering, stale versions, and rollback
of removal with no emitted event. Do not port cycles, project
settings or issue writes beyond the milestone removal operation.

## Evidence

Both engines preserved milestone counts, positions, version checks
and project scope. Removing a milestone updated its issues and audit
together. SQLite published only after the unlink committed. The
focused run passed 157 tests, and the full suite passed 994, both
without failures or skips. Pinned typecheck and lint passed.
