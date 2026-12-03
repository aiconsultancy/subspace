---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-59-initiative-placements.md, task-61-initiative-writes.md, task-75-github-read-settings.md]
work-items: []
---

# Port provisioning's initiative and repository checks

**Covers:** Initiative selection, fleet assignment and repository checks in REQ-03 and REQ-04.

Keep the order of initiative matches, including explicit adoption,
ambiguity and a fleet rename. Share initiative assignment and
repository checks between the engines. Use the caller's write
transaction and preserve PostgreSQL's lock order and audit.

Exercise both engines for reuse, adoption refusal, new initiative
creation, archived proposals, repository scope and rollback. Leave
owner, officer and fleet reconciliation and backend selection unchanged.

## Evidence

Both engines passed placement and repository checks, including
adoption refusal and rollback. The integrated focused run passed
183 tests without failures or skips.
