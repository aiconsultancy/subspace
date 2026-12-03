---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-14-audit-store.md, task-16-member-lookup.md, task-31-provider-bindings.md, task-52-usernames.md]
work-items: []
---

# Port provider registration and member provisioning

**Covers:** Provider sign-in and membership commands in REQ-03 and REQ-04.

Port provider registration, token-role changes, username allocation
on sign-in and member provisioning. Share the provider and linked
account rules, profile rules, role ceiling and audit attribution.
Keep the PostgreSQL claim and organisation locks. On SQLite, keep
account and binding checks, username and member changes, and any
pending invite revocations in the caller's transaction.

Exercise both engines for concurrent registration, guests and
linked accounts, role removal, revoked invites, reserved usernames,
membership command updates and rollback. Do not change enabled
providers, development bootstrap or HTTP and CLI backend selection.

## Evidence

Both engines matched registration, binding, guest and role outcomes.
A demotion withdrew pending invites for others and left the member's
own device invites alone. A failed audit rolled back the role and
invite changes. The focused run passed 204 tests without failures
or skips.
