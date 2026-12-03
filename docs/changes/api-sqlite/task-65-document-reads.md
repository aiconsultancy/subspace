---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-17-issue-lookup.md]
work-items: []
---

# Port issue document reads and revisions

**Covers:** Issue document reads in REQ-03.

Port issue document lookup, listing and revision reads. Share
reference checks, archive filters, cursor scope, author mapping and
the omission of content from list responses. Keep PostgreSQL SQL
and wrapper signatures. Make the SQLite lookups usable inside the
caller's transaction for documents, reviews and approvals.

Exercise both engines for references and UUIDs, tenant scope,
archived and missing records, author changes, and continuation
across revisions. Do not change document writes or backend selection.

## Evidence

Both engines returned the document and revision authors, hid content
from lists and rejected cursors from a different scope. The reads saw
their caller's own writes inside a transaction. The focused run passed
204 tests without failures or skips.
