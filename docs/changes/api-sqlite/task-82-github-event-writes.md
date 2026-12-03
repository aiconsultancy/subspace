---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-36-tracker-refresh.md, task-75-github-read-settings.md, task-78-github-poll.md]
work-items: []
---

# Port GitHub event writes

**Covers:** Pull request and deployment ingestion in REQ-03 and REQ-04.

Preserve how observations advance pull request state, link issues and
aliases, complete eligible issues and refresh their trackers. Keep
PostgreSQL's queries and locks. Put SQLite's pull request, link,
issue, tracker and activity changes in the same transaction. Supply
the native recorder to the poll policy without changing startup.

Exercise both engines for stale or repeated observations, scoped
mappings, merged and unlinked pull requests, completion, deployment
deduplication and rollback. Leave signature verification, App
authentication and backend selection unchanged.

## Evidence

Both engines passed merge completion, alias matching, observation
replay, deployment deduplication and rollback. The poll tests now
use the SQLite event writer. The focused integration run passed
327 tests without failures or skips.
