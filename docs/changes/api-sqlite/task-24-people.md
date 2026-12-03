---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-16-member-lookup.md]
work-items: []
---

# Port managed-member and caller lookups

**Covers:** REQ-03 and membership and credential boundaries in REQ-04.

Own `src/people.ts`, `src/stores/people/` and `tests/people-store.test.ts`
under `subspace-api`. Keep person visibility, administrator checks,
and the post-lock membership, role and credential policy shared.
PostgreSQL keeps its existing selects and `FOR SHARE` when rechecking a
caller. SQLite rechecks in the writer's transaction, without a
separate transaction or a lock mode flag. Keep existing callers on
PostgreSQL until the complete backend can be selected.

Verify person lookup and refusal, current active state, the token role
cap, and revocation after sign-in against both stores. Exercise the
existing device, invite and linked account regressions. Do not port
credential mutation or broaden access.

## Evidence

Both engines kept managed targets scoped to people in the caller's
organisation. Tests cover the token role cap, a withdrawn role, device
revocation and deactivation after sign-in. PostgreSQL retains both
`FOR SHARE` checks. The combined run passed 734 tests with no failures
or skips, plus pinned typecheck and lint.
