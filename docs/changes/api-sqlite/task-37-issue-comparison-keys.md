---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-20-sqlite-lowercase.md, task-28-saved-views.md]
work-items: []
---

# Add issue and workflow comparison keys

**Covers:** Stored text used by issue filters in REQ-03.

Add SQLite-only keys for the issue title, summary and description and
the workflow state's name. Use the reference mapping from task 20.
Issue identifiers are derived from ASCII project keys and issue numbers
and can use SQLite `lower()` directly. Keep the nullable description
key null when its source is null.

Add typed helpers that pair source text and keys for SQLite inserts and
sparse updates. Omitted source fields must leave their keys unchanged.
Use those helpers in the SQLite fixtures. Issue creation and editing
and project creation and workflow replacement must use them when those
writers are ported. Do not add a nullable default for a required key to
make existing seed code pass.

Regenerate the unreleased SQLite baseline and extend schema conformance
tests for the new keys. Verify writes for replacement, omission, a
cleared description and rollback on a real SQLite database. Do not
change PostgreSQL schema or query code.

## Evidence

SQLite preserved the folded fields through sparse updates, clearing
and rollback. Raw inserts missing required keys or separating a null
description from its key failed. The regenerated baseline applied
cleanly, and running the generator against it produced no changes.
Pinned lint and typecheck passed.
