---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-33-project-review-settings.md, task-65-document-reads.md]
work-items: []
---

# Port model review operations

**Covers:** Model reviews and their audit and activity in REQ-03 and REQ-04.

Port review requirements, listing, recording and status. Share the
target checks, model and reasoning matches, requirement ordering
and page rules. Preserve PostgreSQL SQL and locks. On SQLite,
check the selected issue or revision and record the review,
activity and audit in one transaction. Keep project version checks
and requirement changes atomic.

Exercise both engines for external and document targets, current
and older revisions, invalid scope, reviewer matching, stale
requirements and rollback. Leave document edits, human approval
decisions and backend selection unchanged.

## Evidence

Both engines passed review selection for external subjects and
document revisions, including uppercase UUIDs and lowercase
identifiers. Tests checked rollback and post-commit delivery. The
focused integration run passed 155 tests with no failures or skips.
Pinned typecheck and lint passed.
