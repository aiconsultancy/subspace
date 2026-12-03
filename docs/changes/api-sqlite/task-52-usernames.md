---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-16-member-lookup.md]
work-items: []
---

# Port username allocation and retirement

**Covers:** REQ-03 and account namespace integrity in REQ-04.

Port the username functions shared by sign-in, pairing and operator
commands. Keep the ASCII namespace, reserved names, allocation order,
retired holders, refusal messages and audits shared. Retain
PostgreSQL's locks and triggers. On SQLite, retire the previous name
and check the retired holder inside the transaction that writes its
replacement. Keep retirement and explicit release separate.

Test both engines for contested names, conflicts with agent names and
nicks, deterministic allocation, retirement and release, same-holder
reuse and audit rollback. Keep command entry points and backend
configuration unchanged.

## Evidence

Both engines preserved the allocation order, agent namespace, retired
names and audit rollback. With two SQLite connections, one claimant
won the name and the other received the normal conflict. The full
suite passed 1,153 tests without failures or skips. Typecheck and lint
passed.
