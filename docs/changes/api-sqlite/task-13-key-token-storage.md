---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-07-token-replay.md]
work-items: []
---

# Port key token storage and verification

**Covers:** REQ-03 and the credential constraints in REQ-04.

Own the database-facing work in `src/agent-keys.ts`,
`src/stores/key-token/` and `tests/key-token-store.test.ts` under
`subspace-api`. Put credential and principal lookup, use timestamp,
token ID recording and expiry pruning behind typed store operations.
Reuse the completed token replay store. Keep the sequence of checks,
JWT and certificate verification, refusal handling and logs shared.
The existing HTTP and IRC callers still select the PostgreSQL
implementation. Do not change `api.ts`, other auth modules, migration
files or operator settings.

Use fictional keys and a real migrated SQLite file to run the existing
verification logic through an SQLite-backed store. Verify a valid token,
duplicate use, a revoked credential, and expiry pruning. Cover the
database clock and one-minute update threshold. Confirm the full existing
key token and IRC PostgreSQL tests still pass, plus typecheck and lint.

## Evidence

Both engines verified fictional signed tokens through the shared policy.
The tests cover replay and refusal without recording a use, a failed claim,
the one-minute touch threshold and expiry pruning. The integrated run
passed 598 tests with no failures or skips, including the PostgreSQL key
token and IRC suites. Pinned typecheck and lint passed. SQLite token
verification remains reachable only from tests.
