---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-04-store-slice.md]
work-items: []
---

# Port signed-in member lookup

**Covers:** REQ-03 and the provider and organisation boundaries in REQ-04.

Own `findSignedInMember` and its helper wiring in `src/identity.ts`,
`src/stores/member-lookup/` and `tests/member-lookup-store.test.ts` under
`subspace-api`. Keep registered-before-linked resolution, provider
eligibility, reserved subject refusal and agent placement mapping shared.
Move existing PostgreSQL queries without changing their conditions.
The PostgreSQL wrapper must use the supplied database service, which
some callers provide inside an existing transaction. Add native SQLite
queries usable inside a caller's transaction. Keep the existing
`linkOf` callers and all sign-in and registration decisions intact.

Use real migrated databases to check registered and linked lookup,
provider and external organisation isolation, reserved subjects, and
current and legacy placement fields. Run the existing sign-in and
linked-identity regressions and pinned typecheck and lint. Do not port
registration, provider linking writes, or runtime backend selection.

## Evidence

Both engines passed registered and linked lookup cases, including
provider and tenant isolation, reserved subjects and placement fallback.
A PostgreSQL test also used the existing wrapper with a supplied
transaction. The integrated run passed 671 tests with no failures or
skips, including sign-in and identity-linking regressions. Pinned
typecheck and lint passed.
