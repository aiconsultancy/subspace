---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-11-fleet-reads.md, task-20-sqlite-lowercase.md]
work-items: []
---

# Port fleet and ship writes

**Covers:** Fleet and ship changes in REQ-03 and REQ-04 and ship keys in task 21.

Port fleet create and edit and ship create and rename. Share the
permissions, channel checks, version handling and responses. Preserve
PostgreSQL's locks and queries. On SQLite, write the folded ship name
with its source and use it for fleet-scoped uniqueness. Supply the
same helper for later agent registration and enrolment.

Exercise both engines for duplicate slugs and names, case collisions,
permissions, stale versions, no-ops and rollback. Leave agent writes,
enrolment, provisioning and backend selection unchanged.

## Evidence

Both engines passed fleet and ship permission, version and conflict
checks. SQLite passed the reference image's Unicode name collisions
and the baseline generator found no changes. The focused run passed
350 tests without failures or skips, and the integrated full run
passed 1,628.
