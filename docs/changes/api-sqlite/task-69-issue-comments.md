---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-04-store-slice.md, task-17-issue-lookup.md, task-29-mention-people.md, task-47-issue-media-references.md, task-58-issue-edits.md]
work-items: []
---

# Port issue comments and timeline

**Covers:** Comment and activity contracts in REQ-03 and REQ-04.

Port thread pages, comment location, creation, edit, delete, resolution and the
issue timeline. Share checks for archived issues and projects, actor
permissions, reply depth, versions, managed media and mentions.
Preserve PostgreSQL's queries and snapshots. On SQLite, commit the
comment, activity and derived inbox and audit together, then publish.

Exercise both engines for nested replies and paging, stale versions,
scope, edited mentions, linked files, timeline references and
rollback. Keep issue edits and backend selection unchanged.

## Evidence

Both engines passed comment paging, compare-and-set races, mention
audits and rollback. Uppercase IDs in edits retain their spelling
in the audit; SQLite stores the canonical UUID only in the inbox
foreign key. The combined focused run passed 350 tests without
failures or skips. Existing text comparisons in comment location
and reply lookup are unchanged.
