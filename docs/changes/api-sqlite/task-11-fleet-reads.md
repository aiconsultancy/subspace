---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-08-fleet-lookup.md]
work-items: []
---

# Port fleet and ship reads

**Covers:** REQ-03 and the organisation boundary in REQ-04.

Own `src/fleets.ts` read paths and roster mapping, `src/stores/fleet-reads/`
and `tests/fleet-reads-store.test.ts` under `subspace-api`. Port the operations
behind `listFleets`, `getFleet`, `loadFleetDtos` and `listShips`. Keep the DTO
mapper, roster ordering, cursor decoding and error rules shared. PostgreSQL
keeps its SQL and repeatable-read transaction. Select and enrich SQLite
pages on one native transaction, using the existing scoped fleet lookup.
Preserve the cursor format and stable continuation for equal timestamps.

Test complete read results on real databases, including multiple ranks,
empty lists, unavailable agents, tied cursors and foreign organisations.
Keep the production call sites PostgreSQL-only and leave all writes and
the schema to other tasks. Run the API and fleet regressions and pinned
typecheck and lint.

## Evidence

Both databases passed the same fleet page, roster and ship cases. SQLite
pages and ship lookups also accept uppercase UUIDs. A test held an
uncommitted writer open on a separate connection and verified that a
SQLite fleet read still returned the last committed result. The combined
run passed 650 tests with no failures or skips. Pinned typecheck and lint
passed.
