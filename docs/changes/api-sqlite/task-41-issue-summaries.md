---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-22-issue-snapshots.md, task-32-issue-pages.md]
work-items: []
---

# Port issue summaries by ID

**Covers:** REQ-03 and issue snapshot scope in REQ-04.

Share the existing issue summary mapping and use it for SQLite
joined rows and facts. Run the reads on the caller's snapshot.
Keep requested order and repeated IDs and omit missing or foreign
rows. Preserve the existing PostgreSQL SQL and shared JavaScript
case comparisons. Leave issue filters, detail and relation handlers
on PostgreSQL.

Exercise both engines with issue and tracker summaries containing
labels, counts, latest activity, assignees and a tied input order.
Verify that comparison keys and other storage-only columns do not
appear in the DTO.

## Evidence

Both stores returned the same facts in request order, including a
repeated ID. They omitted foreign, missing and case-mismatched
references. SQLite's new comparison fields stayed out of the
summary. Pinned typecheck and lint passed.
