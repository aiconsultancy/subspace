---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-08-fleet-lookup.md]
work-items: []
---

# Port fleet ownership checks

**Covers:** REQ-03 and transactional fleet scope in REQ-04.

Port effective fleet lookup for project and initiative ancestry, and
the dispatch, move and initiative reparent checks. Keep the nearest
ancestor rule, role exceptions and conflict messages shared. Preserve
the PostgreSQL share locks and lock order. SQLite reads the agent and
the ownership path in the caller's write transaction.

Test both engines for direct and inherited ownership, changes to an
agent's current fleet, other organisations and corrupt ancestry
cycles. Verify a competing update cannot change a decision under the
write lock. Keep callers and runtime backend selection unchanged.

## Evidence

Both engines used the nearest owning initiative and re-read the
agent's current fleet. Cross-connection tests confirmed that a
competing write cannot change the decision while its transaction is
open. The full suite passed 1,071 tests with no failures or skips.
Typecheck and lint passed.
