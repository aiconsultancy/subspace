---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-14-audit-store.md, task-24-people.md, task-27-credential-management.md]
work-items: []
---

# Port device listing and cascade revocation

**Covers:** REQ-03 and transaction and credential guarantees in REQ-04.

Port a person's device list and revocation, including pending invites
and devices issued by the revoked device and its descendants. Walk
devices that were revoked earlier without changing their timestamp or
attribution. Keep the audit records, owner and administrator rules,
and caller recheck inside the existing lock boundary.

SQLite runs the cascade, its audit and the caller recheck in one
write transaction. Keep PostgreSQL's organisation, credential and
descendant row locks. Preserve the PostgreSQL wrapper the owner
recovery command uses. Test both engines for nested cascades,
unrelated members and organisations, repeat revocation, concurrent
issuer withdrawal and rollback. Do not port pairing or owner
recovery in this task.

## Evidence

Both engines revoked pending invites and descendant devices, including
through an already revoked device, and left other organisations alone.
SQLite refused the competing mutation while a second connection held the
write lock, then refused the request after that connection revoked the
signing device. Neither refusal changed the target or wrote audit.
The integrated run passed 934 tests without failures or skips.
