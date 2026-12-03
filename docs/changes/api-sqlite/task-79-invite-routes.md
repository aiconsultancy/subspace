---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-24-people.md, task-74-pairing-invite-ops.md]
work-items: []
---

# Port pairing invite routes

**Covers:** Issuing, listing and revoking device pairing invites in REQ-03 and REQ-04.

Share the rules for new people, existing members and self-issued
invites. Preserve the caller recheck, request ID conflicts, pending
list filters and audit. Keep the managed network failure behaviour:
a failure must not replace an existing invite.

Exercise both engines for caller authority, organisation scope,
pending and used invites, request replay and rollback. Leave
redemption, host bootstrap and backend selection unchanged.

## Evidence

Both engines passed own and managed invite issuance, request replay,
list and revoke rules, and rollback when the network coordinator
refused a request. The focused integration run passed 284 tests
without failures or skips.
