---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-16-member-lookup.md, task-24-people.md, task-31-provider-bindings.md]
work-items: []
---

# Port linked provider accounts

**Covers:** REQ-03 and account binding and audit integrity in REQ-04.

Port linked account list, link and unlink. Keep the fresh-token check,
provider binding policy, device recheck, administrator rules and typed
problems shared. Preserve PostgreSQL's lock order. SQLite checks the
claim and caller in the same write transaction that changes the link
and audit. Distinguish the two uniqueness constraints from unrelated
write failures.

Test both engines for idempotent link, first binding, cross-organisation
refusal, revoked devices, concurrent competing claims and rollback.
Use fictional provider accounts and keep production HTTP composition
on PostgreSQL. Do not change token verification or registration.

## Evidence

Both engines preserved idempotent links, first-binding rules and
device rechecks. Conflicting requests left one binding, and unrelated
constraint failures were not reported as link conflicts. The focused
run passed 157 tests, and the full suite passed 994, both without
failures or skips. Pinned typecheck and lint passed.
