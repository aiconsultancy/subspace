---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-09-project-lookup.md, task-17-issue-lookup.md]
work-items: []
---

# Port GitHub repository mapping and reads

**Covers:** Repository settings and GitHub reads in REQ-03 and REQ-04.

Port repository mapping, project references, pull request pages and
deployment status pages. Share permissions, archived and version
checks, casing, cursors and DTOs. Keep the GitHub App access check
outside the write transaction, then re-read the project and its
permissions under the lock. Preserve PostgreSQL queries and locks.

Exercise both engines for scope, repository changes and no-ops,
version conflicts, refused App access, inactive pull request links,
deployment pages and rollback. Leave webhook and poll writes, App
authentication and backend selection unchanged.

## Evidence

Both engines passed scope, App access, version races and rollback.
SQLite keeps the bytewise repository order of the pinned reference
image. PostgreSQL keeps its configured collation. The combined
focused run passed 350 tests without failures or skips.
