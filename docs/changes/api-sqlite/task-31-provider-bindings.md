---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-14-audit-store.md, task-16-member-lookup.md]
work-items: []
---

# Port provider organisation bindings

**Covers:** REQ-03 and organisation binding integrity in REQ-04.

Port the transaction-scoped provider account claim and the administration
operations that list and release bindings. Keep the PostgreSQL advisory
lock before organisation row locks. SQLite claim and release run inside a
write transaction so reads cannot race another registration or release.
Use the SQLite member lookup. Share the binding and audit record mapping.

Test own-organisation and foreign binding claims, provider scoping,
counts, selective release, repeated release and rollback of the deletion
when audit fails. Keep the existing PostgreSQL wrappers used by
registration, account linking and the command. Do not change callers,
configuration or the administration command's backend selection.

## Evidence

Both engines grouped bindings and released only the requested
provider's accounts. An audit failure left every link in place. The
combined run passed 868 tests without skips. Pinned typecheck and lint
passed. SQLite lists bindings in the reference image's bytewise order;
PostgreSQL retains the operator's database collation.
