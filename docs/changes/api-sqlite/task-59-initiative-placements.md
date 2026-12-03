---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-44-fleet-ownership.md]
work-items: []
---

# Port initiative placement lookups

**Covers:** Fleet provisioning scope in REQ-03 and REQ-04.

Keep the PostgreSQL placement query. Add a SQLite lookup on the
caller's write transaction. Match an initiative by ID, exact name or
owning fleet ID. Report whether it or an ancestor up to five levels
above it is archived, and the nearest fleet at any depth. Stop at a
cycle or organisation boundary.

Compare results on both engines for each selector, a nearer fleet
override, the archive depth limit and corrupt ancestry. Do not
change initiative reads, writes or fleet provisioning here.

## Evidence

Both engines matched the same IDs, names and fleets. A distant
ancestor supplied the fleet even outside the archive depth limit.
Both queries stopped at an ancestry cycle and excluded the other
organisation. The focused run passed 106 tests without failures or
skips. Typecheck and lint passed.
