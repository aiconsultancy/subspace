---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-43-human-approvals.md, task-65-document-reads.md, task-72-decision-writes.md]
work-items: []
---

# Port issue document writes

**Covers:** Issue documents, revision history and human approvals in REQ-03 and REQ-04.

Port issue document creation, edits, archive and restore. Share
reference and revision allocation, media checks and the approval
rules. On SQLite, keep the document, revision, approval decision,
readiness change and activity in one write transaction. Preserve
PostgreSQL's queries and lock order.

Exercise both engines for custom types, stale revisions and no-ops,
approval replacement, restore readiness, media scope and rollback.
Leave project document types and references, blob I/O and backend
selection unchanged.

## Evidence

Both engines passed approval replacement, revision checks,
readiness on restore, media scope and rollback. The focused
integration run passed 327 tests without failures or skips.
