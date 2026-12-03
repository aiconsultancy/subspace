---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-09-project-lookup.md, task-11-fleet-reads.md]
work-items: []
---

# Port initiative reads

**Covers:** Initiative read contracts and snapshots in REQ-03.

Port initiative list, detail, member initiatives and initiative project
pages. Share hierarchy, fleet inheritance, visibility, filtering and
response mapping. Keep the existing PostgreSQL queries and isolation
levels. On SQLite, run membership and project pages in a read snapshot.
Keep JavaScript comparisons and cursor scopes unchanged.

Test both engines for a nested initiative, inherited fleet membership,
archived branches, project roll-ups, continuations and foreign records.
Leave placement checks, initiative and stakeholder writes, and backend
selection to other tasks.

## Evidence

Both engines matched hierarchy, inherited fleet membership, archived
branches, roll-ups and cursor scopes. SQLite's mixed-case membership
test checks the bytewise order measured on the pinned PostgreSQL
image. PostgreSQL keeps the deployment's own collation. The focused
run passed 110 tests without failures or skips. Typecheck and lint
passed.
