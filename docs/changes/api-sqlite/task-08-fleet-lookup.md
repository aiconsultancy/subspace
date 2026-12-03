---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-04-store-slice.md]
work-items: []
---

# Port scoped fleet lookup

**Covers:** REQ-03 and the organisation boundary in REQ-04.

Own `subspace-api/src/stores/fleet-lookup/`, the `findFleet` implementation
in `subspace-api/src/fleets.ts` and `subspace-api/tests/fleet-lookup-store.test.ts`.
Move the existing PostgreSQL query and lock option without changing the
callers in registration, enrolment, provisioning or fleet updates. Add the
SQLite query with native types. Resolve UUID comparisons in canonical case
without treating a UUID-shaped slug as an ID if no ID matches. Prefer the
ID where both match. Filter by organisation before selecting either.

Keep the PostgreSQL row lock for callers that request it. Do not expose a
SQLite lock flag that silently changes isolation: SQLite write callers
must do locked reads in their owned write transaction. The read-only path
needs no transaction for this one query. Do not port fleet DTOs, ships,
pagination or writes in this task.

Use the same scenarios on both backends: slug, UUID and uppercase UUID,
UUID-shaped slug fallback, ID precedence, missing reference and cross-tenant
refusal. Run the native store tests and PostgreSQL fleet and provisioning
regressions with pinned typecheck and lint.

## Evidence

Both engines passed the lookup cases, including ID precedence, exact
slug matching and organisation isolation. Removing SQLite's UUID
normalisation or ID priority made the corresponding test fail. PostgreSQL
`FOR UPDATE` was exercised. The integrated suite passed 582 tests, with
no failures or skips, plus typecheck and lint.
