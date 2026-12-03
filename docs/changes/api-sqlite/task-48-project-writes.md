---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-09-project-lookup.md, task-33-project-review-settings.md, task-37-issue-comparison-keys.md, task-43-human-approvals.md]
work-items: []
---

# Port project creation and settings

**Covers:** REQ-03 and project data integrity in REQ-04.

Port project creation, edit, archive and initiative assignment. Keep
lead and initiative validation, permissions, fixed keys, version
checks and response mapping shared. Preserve PostgreSQL statements
and locks. On SQLite, write default workflow names and keys together.
Save review requirements and audit in the project transaction. If
approval rules tighten, update affected issue readiness and record
activity in that transaction.

Test both engines for duplicate keys, foreign or inactive leads,
default states, initiative assignment, stale versions and idempotent
archive. Verify rollback of project settings, readiness and audit.
Do not change milestone, project update, workflow edit or runtime
backend selection.

## Evidence

Both engines refused duplicate keys, ineligible leads and stale
versions. They agreed on default states, initiative assignment and
idempotent archive. Tests forced a rollback after settings, readiness,
activity and audit had changed and confirmed none of those writes
survived. The full suite passed 1,106 tests without failures or skips.
Typecheck, lint and the generated OpenAPI comparison passed.
