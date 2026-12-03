---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-27-credential-management.md, task-89-enrolment-tokens.md, task-92-enrolment-auth.md, task-94-agent-officers.md]
work-items: []
---

# Port fleet enrolment redemption

**Covers:** Credential consumption and agent enrolment in REQ-03 and REQ-04.

Keep token verification, scopes, rank, name and ship rules. Recheck
the grant under the write lock. On SQLite, store the ship name key
with its source and keep agent reconciliation, device credential,
use count and audit in one transaction. Use the same errors as
PostgreSQL without changing its queries or locks.

Exercise both engines for expired and revoked grants, concurrent
last-use requests, duplicate certificates, officer reuse and
rollback. Connect the API to the native store for the selected engine.

## Evidence

The 14 enrolment store scenarios passed on each engine. They cover
last-use and certificate races, officer reuse, Unicode ship name
matching and rollback after the audit insert. PostgreSQL still
batches the final two audit rows in the enrolment transaction.
The SQLite HTTP test paired an owner, issued a grant, enrolled a
captain, repeated the enrolment without spending another use, and
signed in with the captain's key. Replaying the key token was refused.
