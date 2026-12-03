---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-17-issue-lookup.md, task-20-sqlite-lowercase.md]
work-items: []
---

# Port decision reads and search keys

**Covers:** Decision read contracts and the decision part of task 21.

Port detail, list, counts and revision reads. Share response mapping,
search interpretation and cursor validation. Preserve PostgreSQL's
queries and snapshots. Use SQLite's measured lowercase mapping for the
six searchable text fields, with a key for each field. Route the
existing SQLite fixtures through the same key functions that creation
and edit will use. Do not change the PostgreSQL migration tree.

Test both engines for short and full references, Unicode and literal
search, tags, related issues, organisation scope, revision history
and paging through tied times. Keep decision writes and backend
selection unchanged.

## Evidence

Both engines matched reference search, literal search, counts and
pages with tied times. SQLite uses the bytewise identifier order
measured on the pinned PostgreSQL image. An MCP regression test
confirmed that linked issues retain their decision ID. The SQLite
baseline regenerated without changes. The focused run passed 260
tests without failures or skips. Typecheck and lint passed.
