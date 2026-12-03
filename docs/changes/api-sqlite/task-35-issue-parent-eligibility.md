---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-17-issue-lookup.md, task-32-issue-pages.md]
work-items: []
---

# Port issue parent eligibility

**Covers:** REQ-03 and issue graph integrity in REQ-04.

Port the shared eligibility predicate used by parent lists and writes.
Walk only ancestors in the caller's organisation. Refuse the moving
issue, any descendant, an archived ancestor or a cycle already in the
database. Keep the PostgreSQL `CYCLE` query. The SQLite predicate must
work both as a correlated condition on a list and on one resolved ID
in a write transaction.

Test pre-existing cycles, archived ancestors and the difference
between choosing a parent for a new issue and reparenting an existing
one. Leave the write and list handlers on PostgreSQL.

## Evidence

Both candidate queries excluded cycles and archived ancestors. For
an existing issue they also excluded the issue itself and its
descendants. SQLite returned the same refusal when the predicate was
given a resolved ID. The combined run passed 868 tests with no
failures or skips. Pinned lint and typecheck passed.
