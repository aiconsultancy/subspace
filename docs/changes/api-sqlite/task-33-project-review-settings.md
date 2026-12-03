---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-14-audit-store.md, task-26-document-types.md]
work-items: []
---

# Port project review and approval settings

**Covers:** REQ-03 and transactional audit and scope in REQ-04.

Port model review requirement reads and persistence and the custom
document type check for selecting human approval requirements. Keep kind
normalisation, audit fields and selection rules shared. Retain a
previously selected retired type and reject newly selected retired or
foreign types. Save model requirements and their audit row using the
caller's write transaction. Preserve existing PostgreSQL call sites and
queries.

Test both engines for replacement, audit and rollback. Exercise
uppercase custom type IDs and scoped rejection. This task does not port
issue review records, project writes or the approval state machine.

## Evidence

Both engines replaced the complete model requirement set and rolled
back the requirements and audit row together. They accepted upper-case
IDs for active custom types, refused a foreign or newly added retired
type and allowed an existing retired type to remain. The focused run
passed 80 tests with no failures or skips. Pinned lint and typecheck passed.
