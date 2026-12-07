---
from: delivery.md
status: ready
created: "2026-12-07"
depends-on: [task-01-protect-pairing-profile.md]
work-items: []
---

# Open setup at startup

Expose the two routes and their relevant fields using native controls.
Keep copyable diagnostics and return to startup with the new settings after
save. Use startup UI tests and isolated captures to check that the user can
choose a route, see the destination, correct an entry and import an invite
without a command. Verify that a terminal invocation remains headless.
