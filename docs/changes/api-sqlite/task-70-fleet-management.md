---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-08-fleet-lookup.md, task-13-key-token-storage.md]
work-items: []
---

# Port fleet management session reads

**Covers:** Management and OfficerCode sessions in REQ-03.

Port the fleet scope and paired-device checks. Preserve the
PostgreSQL queries. Both engines must re-read the device and
member when checking a session, refuse inactive or revoked
credentials, and apply the configured role ceiling. Do not
change session signing, purpose, expiry or listener wiring.

Exercise both engines for organisation scope, UUID matching,
revocation, deactivation and token-role removal.

## Evidence

Both engines checked the current role and refused foreign fleets,
inactive members and revoked devices. The SQLite test failed when
the revocation predicate was removed. The focused run passed 124
tests without failures or skips. Typecheck, lint and the generated
OpenAPI comparison passed.
