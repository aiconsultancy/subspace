---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-44-fleet-ownership.md, task-54-initiative-reads.md]
work-items: []
---

# Port initiative mutations

**Covers:** Initiative changes in REQ-03 and REQ-04.

Port initiative create, edit, fleet assignment and channel membership
edits. Share permission checks, project and fleet scope, hierarchy
rules, version checks and response mapping. Keep existing PostgreSQL
queries and lock order. On SQLite, check current ancestry and fleet
ownership and read the response inside the caller's write transaction.

Exercise both engines for refused cross-organisation writes and
reparenting, archived ancestry, stale or concurrent versions,
membership and fleet changes, and rollback. Leave stakeholder writes,
placement lookups, provisioning and backend selection unchanged.

## Evidence

Both engines enforced the same hierarchy, fleet and membership
rules. Two writes at one version yielded one success and a 409 with
the saved version. Rollback restored initiative and membership
records. The focused run passed 204 tests without failures or skips.
