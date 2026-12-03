---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-03-sqlite-schema.md]
work-items: []
---

# Port GitHub poll bookkeeping

**Covers:** GitHub polling and integration status in REQ-03 and REQ-04.

Port mapping reads, status counts and monotonic poll checkpoints.
Share pagination, cutoffs and error handling. Keep remote GitHub
requests outside database transactions and keep the PostgreSQL
statement order. Accept a pull request recorder so the separate
ingestion port can supply the native SQLite write.

Exercise both engines for active mappings, organisation scope,
pagination, failure without checkpoint advancement and a replay
that cannot move the checkpoint backwards. Leave webhook writes
and backend selection unchanged.

## Evidence

Both engines passed mapping, pagination, status and checkpoint tests.
The combined focused run passed 350 tests without failures or skips.
The initial SQLite poll test used a recorder double. Task 82
replaced it with the native pull request writer.
