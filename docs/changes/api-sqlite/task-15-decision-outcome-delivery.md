---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-04-store-slice.md]
work-items: []
---

# Port decision outcome delivery

**Covers:** REQ-03 and the fleet boundaries in REQ-04.

Own `src/decision-outcomes.ts`, `src/stores/decision-outcomes/` and
`tests/decision-outcomes-store.test.ts` under `subspace-api`. Put the
pending page query and acknowledgement update behind native stores. Keep
rear admiral permission checks, cursor decoding, DTO projection and
404 handling in one domain implementation. Preserve the PostgreSQL
predicates, sort and clock. For SQLite compare stored milliseconds and
canonical UUIDs, and emit the existing cursor format. Use the database
clock and keep the first delivery timestamp when a receipt is repeated.

Exercise the shared policy on migrated databases, including tied page
times, ineligible recorders, foreign fleets and organisations, and repeat
acknowledgements. A recorder's later rank change must not invalidate an
already valid receipt. Run the existing decision outcome HTTP tests and
pinned checks. Leave decision mutation and outcome creation to the owners
of those write transactions. Do not change runtime backend selection.

## Evidence

Both engines passed paging and acknowledgement tests. The shared policy
keeps the existing exact fleet permission check. Tests show that an
uppercase fleet ID is refused but uppercase cursor and outcome IDs work.
PostgreSQL still orders outcomes at microsecond precision. Repeating a
receipt preserves the original delivery timestamp. The integrated run
passed 688 tests with no failures or skips, plus pinned typecheck and lint.
Neither migration tree changed.
