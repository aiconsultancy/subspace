---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-16-member-lookup.md, task-22-issue-snapshots.md]
work-items: []
---

# Port mention member lookup and validation

**Covers:** REQ-03 and organisation scope in REQ-04.

Share mention validation between PostgreSQL and SQLite. Resolve member
placement using the existing native queries. Run SQLite lookups on the
caller's connection, including inside a write transaction, and reuse the
lookup for issue snapshots. Keep the Markdown syntax, member projection
and validation rules unchanged.

Test that new mentions resolve to active members in the caller's
organisation, that removing or keeping an old mention needs no new
permission, and that an inactive member still appears as unavailable when
rendering old text. This task does not change any call site's permissions or
port the records that contain mentions.

## Evidence

Both engines reject new mentions of inactive or foreign members while
retaining old mentions. SQLite reads uncommitted local rows within the
caller's transaction and shares the member query with issue snapshots.
The focused run passed 90 tests with no failures or skips. Pinned
typecheck and lint passed.
