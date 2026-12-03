---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-68-decision-reads.md, task-72-decision-writes.md]
work-items: []
---

# Port the Slack decision relay

**Covers:** Optional Slack decision reads and answers in REQ-03 and REQ-04.

Use the SQLite decision reads and writes for the relay's bound member
and captain. Keep the credential checks, workspace, ownership,
available-member rules and response shape. Preserve the typed Slack
answer source and the decision's audit and outcome behaviour.

Exercise both engines for disabled or refused relays, a valid answer,
stale versions and out-of-scope decisions. Leave configuration,
schemas and backend selection unchanged.

## Evidence

Both engines passed disabled relay, ownership, stale version and
trusted answer checks. The SQLite fixture supplies the agent-name
comparison key. The integrated run with the pinned PostgreSQL image
passed 1,851 tests without failures or skips.
