---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-27-credential-management.md, task-74-pairing-invite-ops.md]
work-items: []
---

# Port device pairing redemption

**Covers:** Device registration and one-use invites in REQ-03 and REQ-04.

Check the invite's secret before acquiring a write lock. Recheck it
inside the transaction, using the database clock for expiry. Keep
member and issuer authority checks, network enrolment, credential
registration, invite consumption and audit together. Preserve the
client's problem types and never log the invite.

Exercise both engines for concurrent redemption, expired and
withdrawn invites, duplicate certificates and rollback. Leave
invite routes, owner bootstrap and backend selection unchanged.

## Evidence

Both engines admitted one of two concurrent redemptions and passed
expiry, issuer, duplicate-certificate and rollback checks. The
SQLite race uses two requests on the same connection. Listener
parity will exercise redemption again after backend selection.
The focused integration run passed 284 tests without failures or skips.
