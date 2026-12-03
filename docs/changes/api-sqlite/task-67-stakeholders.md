---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-14-audit-store.md, task-54-initiative-reads.md]
work-items: []
---

# Port initiative stakeholder operations

**Covers:** Stakeholder contracts and integrity in REQ-03 and REQ-04.

Port stakeholder lookup, create, edit and removal. Share the owner
and administrator checks, archived-branch refusal, and the rule
requiring at least one contact handle. Keep the PostgreSQL queries
and lock. On SQLite, read the current initiative and its stakeholders
inside the transaction that changes the row and writes its audit.

Exercise both engines for scoped lookup, permissions, archived parents,
validation and audit rollback. Leave initiative changes and backend
selection unchanged.

## Evidence

Both engines checked the owner, archive and organisation boundaries
and refused to clear the last contact handle. A forced rollback after
creation removed the contact and its audit row. The focused run passed
107 tests without failures or skips. Typecheck and lint passed.
