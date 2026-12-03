---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-19-chat-uploads.md]
work-items: []
---

# Port upload cleanup

**Covers:** Background upload cleanup in REQ-03.

Keep the existing 100-row batch and eligibility: deleted rows,
expired uploads and pending uploads older than one hour. Skip rows
already purged. Delete the blob before marking the upload purged. A
storage failure leaves the row eligible for retry and does not stop
the rest of the batch. Do not hold a database transaction across
blob deletion.

Exercise selection, successful removal and retry with both engines.
Keep the PostgreSQL queries and background job wiring unchanged.

## Evidence

Both engines removed the eligible blobs and left newer and already
purged uploads alone. A forced storage failure left the row and blob
intact, did not stop the batch and was successful on retry. The focused
run passed 97 tests without failures or skips. Typecheck and lint passed.
