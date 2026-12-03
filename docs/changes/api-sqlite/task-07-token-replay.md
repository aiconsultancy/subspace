---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-02-sqlite-lifecycle.md, task-03-sqlite-schema.md]
work-items: []
---

# Port the atomic credential replay gate

**Covers:** REQ-03 and the single-use credential part of REQ-04.

Own `subspace-api/src/stores/token-replay/`, the replay INSERT call in
`subspace-api/src/agent-keys.ts` and `subspace-api/tests/token-replay-store.test.ts`.
Extract the current PostgreSQL INSERT unchanged. Add an SQLite implementation
with the same typed result: the token ID was newly accepted or it was already
present. The caller still verifies claims, computes the expiry and reports
the same refusal before touching the credential. Do not change the HTTP
auth layer, purge job or any schema, and do not expose SQLite at startup.

Use actual isolated databases. Race writers with the same credential and
token ID; exactly one claim succeeds and one record remains. Distinct token
IDs, and the same ID on different credentials, must not collide. Verify the
stored expiry and use the original PostgreSQL API agent-key replay test as
a regression check. Run the focused tests, typecheck and lint.

## Evidence

The intended-red tests failed before the store existed. The integrated
PostgreSQL-backed run passed all 32 tests across the replay-store and
agent-key suites. The store tests ran against both engines and verified
that six claims for the same credential and token ID persisted one row.
They also checked the original expiry, distinct credentials, and that
an invalid write is an error rather than a replay. Pinned typecheck and
lint passed. Only the PostgreSQL implementation is wired into HTTP.
