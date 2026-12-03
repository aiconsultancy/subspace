---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-16-member-lookup.md]
work-items: []
---

# Port the agent listener directory

**Covers:** Agent listener identity resolution in REQ-03.

Port the listener's candidate lookup using SQLite's ASCII `lower()`,
which matches PostgreSQL's `"C"` comparison for these names. Keep
scope, active ordering and fleet and ship placement consistent. Reuse
the existing rules for choosing an agent. Do not change the listener's
address, request guard or route allowlist, or wire backend selection.

Exercise name and nick matches, organisation scope, deactivation,
ambiguity and placement on both engines.

## Evidence

The two stores returned active candidates first and used the names
from their fleet and ship references. Both excluded humans and other
organisations and applied the existing ambiguity and deactivation
rules. The focused run passed 43 tests without failures or skips.
Typecheck and lint passed.
