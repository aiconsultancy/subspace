---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-09-project-lookup.md, task-26-document-types.md]
work-items: []
---

# Port project document references

**Covers:** Project document references in REQ-03 and REQ-04.

Port project document detail, lists, recent items, creation and
reference changes. Keep project and document type checks, owner
permissions and version handling shared. Preserve PostgreSQL queries
and locks. Keep SQLite reference changes and version bumps in one
transaction without changing the source document.

Exercise both engines for scoped reads, active and archived
references, continuation, stale versions and rollback. Do not change
issue documents, document type management or backend selection.

## Evidence

Both engines preserved reference visibility, version checks and
idempotent reference changes. Competing writes yielded one winner.
A forced failure rolled back the reference and project version. The
focused run passed 241 tests without failures or skips. Typecheck
and lint passed.
