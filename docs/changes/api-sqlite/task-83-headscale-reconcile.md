---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-74-pairing-invite-ops.md]
work-items: []
---

# Port managed Headscale reconciliation

**Covers:** Optional pairing management in REQ-03 and REQ-04.

Share the rules for withdrawing expired or unauthorised invites and
removing their managed network keys. Commit withdrawals before the
network call. Record successful removal separately and retry failed
removals without losing the batch position. Keep PostgreSQL's query,
filters and organisation lock.

Exercise both engines with a local fake coordinator for retry,
revoked devices, expired and redeemed invites, and organisation
scope. Leave network enrolment, credentials and startup unchanged.

## Evidence

Both engines passed retry, scope and redeemed-device checks against
a local coordinator fixture. Its separate database connection saw
the withdrawal before the removal call. The integrated full run
passed 1,698 tests without failures or skips.
