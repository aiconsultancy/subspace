---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-73-fleet-writes.md, task-81-owner-bootstrap.md, task-89-enrolment-tokens.md, task-93-provisioning-placement.md, task-94-agent-officers.md]
work-items: []
---

# Port fleet provisioning

**Covers:** The fleet host command in REQ-03 and REQ-04.

Keep organisation, owner, fleet, officer and initiative
reconciliation in the same write transaction. Reuse the native
stores for those operations, repository references and enrolment
grants. Preserve PostgreSQL lock order, audit provenance and
the command's output. Leave the fleet installer unchanged.

Exercise both engines for fresh and repeated provisioning, drift,
initiative assignment, deactivated owners and rollback. Leave
command-line backend selection to task 05.

## Evidence

Both engines passed initial provisioning, repeated runs, drift,
inactive owner refusal and rollback after a late initiative
refusal. The integrated focused run passed 190 tests without
failures or skips.
