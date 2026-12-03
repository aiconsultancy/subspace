---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-20-sqlite-lowercase.md, task-47-issue-media-references.md]
work-items: []
---

# Port attachment removal checks

**Covers:** Attachment visibility and integrity in REQ-03 and REQ-04.

Keep the existing PostgreSQL query that checks candidate uploads for
references in the issue description, live comments and all document
revisions. SQLite must run the equivalent query on the caller's
transaction, including references in quoted text and older revisions.
Keep the archived, linked and available results shared.

Test both engines for each reference source, a deleted comment, a
reference on another issue and a wrong-kind path. Check SQLite's ASCII
reference matching against the pinned PostgreSQL lowercase mapping.
Leave attachment mutations and blob operations unchanged.

## Evidence

Both engines kept files linked by an issue description, a live comment
or an older revision of an archived document. Deleted comments,
wrong-kind paths and other issues did not block removal. SQLite also
matched dotted capital I as the pinned locale does. The focused run
passed 75 tests without failures or skips. Typecheck and lint passed.
