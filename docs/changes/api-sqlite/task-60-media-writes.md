---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-09-project-lookup.md, task-17-issue-lookup.md, task-55-attachment-removal-checks.md, task-56-media-reads.md]
work-items: []
---

# Port attachment mutations

**Covers:** Attachment lifecycle in REQ-03 and REQ-04.

Port issue upload, removal and restore. Keep validation, response
mapping and blob handling shared. Preserve the PostgreSQL queries
and locks. On SQLite, reserve pending metadata with the scoped issue
and project checks in one write transaction. Commit before uploading
bytes and mark ready only after the blob write. Removal and restore
check the upload state in the write transaction. Removal must not
race a change that references the file.

Exercise both engines for an upload and content read, archived or
foreign references, linked-file refusal, removal and restore, and a
failed blob write. Leave cleanup, chat and backend selection unchanged.

## Evidence

Both engines uploaded, removed and restored the same file bytes. A
failed blob write left a pending row that could not be read. SQLite
waited for a competing reference change before refusing removal.
Removing the write transaction made that test fail. The focused run
passed 105 tests without failures or skips. Typecheck and lint passed.
