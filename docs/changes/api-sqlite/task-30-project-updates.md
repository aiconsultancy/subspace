---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-09-project-lookup.md, task-14-audit-store.md, task-29-mention-people.md]
work-items: []
---

# Port project updates

**Covers:** REQ-03 and version and audit integrity in REQ-04.

Port only the project update list, create, edit and remove operations
in `src/planning.ts`. Keep DTOs, validation, author and project roles,
cursor scope, previous health and no-op behaviour shared. Preserve the
PostgreSQL statements and organisation lock. SQLite reads take a deferred
snapshot. SQLite writes keep the update, project health and audit record
in one transaction. Use the native project lookup and mention member
queries in that transaction.

Test both engines for archived and foreign projects, denied edits, a
version race, unchanged saves, latest-update deletion and rollback.
Exercise tied timestamp paging, content omission and mention resolution.
Do not change milestones, labels, the project CRUD operations or runtime
backend selection.

## Evidence

Both engines preserved update ordering and previous health, rejected
stale writes and rolled update text, project health and audit back
together. SQLite reads the committed snapshot even while another
connection holds the write lock. The focused run passed 92 tests with
no failures or skips. Pinned typecheck and lint passed.
The full integration run then passed 889 tests without skips.

A later full run exposed a fixture that assumed two writes would
always have different millisecond timestamps. The fixed fixture gives
the older update an explicit timestamp. The separate tied-timestamp
test still checks order by ID. Production sorting is unchanged.
