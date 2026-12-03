---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-73-fleet-writes.md, task-94-agent-officers.md]
work-items: []
---

# Port the agent catalogue and registration

**Covers:** Agent administration and officer registration in REQ-03 and REQ-04,
and agent display-name comparison keys in task 21.

Port the agent catalogue and administrator create, edit, deactivate
and reactivate operations. Use the registration helpers from task
94. Keep the PostgreSQL queries and locks. Write ship keys with ship
names and keep agent, username, credential and audit changes atomic.

Exercise both engines for scope, collisions, versions, ship
assignment, officer reconciliation and rollback. Leave enrolment
and provisioning callers, runtime configuration and selection
unchanged.

## Evidence

Both engines paged past a timestamp tie, preserved linked ship
and fleet names, and refused a foreign agent. Administrator
changes passed version, scope, placement and rollback checks.
A new test first reproduced an SQLite-only bug: another agent
could take a renamed agent's old IRC nick. SQLite now retires it
in the update transaction, as the PostgreSQL trigger does. The
combined run passed 268 tests without failures or skips.
