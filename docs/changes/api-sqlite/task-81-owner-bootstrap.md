---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-40-device-revocation.md, task-74-pairing-invite-ops.md]
work-items: []
---

# Port owner bootstrap

**Covers:** Owner creation and recovery in REQ-03 and REQ-04.

Share how the command finds the first paired administrator, refuses
an unauthorised reactivation and settles their existing devices.
Preserve PostgreSQL lock strength for owner and fleet provisioning
callers. Use the same SQLite transaction for reactivation, device
cascades, invite replacement and audit.

Exercise both engines for initial setup, reruns, reactivation,
device keep and revoke, and rollback. Leave command-line selection,
the fleet provisioning writer and device redemption unchanged.

## Evidence

Both engines passed owner setup, device recovery and reactivation
checks. The focused integration run passed 284 tests without
failures or skips. The command remains on PostgreSQL.
