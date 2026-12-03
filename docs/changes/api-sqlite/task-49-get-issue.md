---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-17-issue-lookup.md, task-43-human-approvals.md, task-45-issue-details.md]
work-items: []
---

# Compose the complete SQLite issue read

**Covers:** REQ-03 and the issue detail snapshot in REQ-04.

Resolve the issue reference, load its detail and read any approval
status in one SQLite read transaction. Include approval status only
for issues with an applicable item or frontend requirement. Reuse
the same status mapping on PostgreSQL without changing its queries.
Keep the live route on PostgreSQL until backend selection.

Compare stored issue detail on both engines for a matching and a
missing approval requirement, a tracker, and an issue alias. A
foreign reference still returns 404.

## Evidence

Both stores resolved the alias and included the pending and approved
status for the same revision. They omitted approval status for a
tracker and an issue with no applicable document. The focused run
passed 108 tests with no failures or skips. Typecheck and lint passed.
