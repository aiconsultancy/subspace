---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-08-fleet-lookup.md, task-14-audit-store.md]
work-items: []
---

# Port enrolment token management

**Covers:** Fleet enrolment token issuance, listing and revocation in REQ-03 and REQ-04.

Keep the existing token format, hashing, lifetime, use counts and
administrator checks. Port the fleet-scoped list and revocation.
Supply a SQLite insert for the fleet provisioning transaction.
Return the token text only when issuing it.

Exercise both engines for scope, repeated revocation, audit and
rollback. Leave token redemption and backend selection unchanged.

## Evidence

Both engines passed issue, list and revoke checks, including scope,
repeated revocation and audit rollback. The token text appeared
only in issuance. The focused integration run passed 327 tests
without failures or skips.
