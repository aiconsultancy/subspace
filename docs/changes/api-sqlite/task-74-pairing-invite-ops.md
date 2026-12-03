---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-39-linked-identities.md, task-52-usernames.md]
work-items: []
---

# Port shared pairing invite operations

**Covers:** Pairing invites and issuer authority in REQ-03 and REQ-04.

Port the common operations for paired-only people, issuing and replacing
invites, and checking how a person or issuer can sign in. Keep PostgreSQL
queries and locks. SQLite callers use these operations inside their own
write transaction. Keep the token format, hash, expiry, issuer rules and
audit fields unchanged.

Exercise both engines for new and replaced invites, expired and redeemed
rows, disabled WorkOS sign-in, linked accounts, active and revoked
devices, role ceilings and rollback. Leave the routes, redemption,
owner command, Headscale and backend selection unchanged.

## Evidence

Both engines passed invite replacement, sign-in capability, issuer
checks and rollback. The focused integration run passed 189 tests
with no failures or skips. Pinned typecheck and lint passed.
