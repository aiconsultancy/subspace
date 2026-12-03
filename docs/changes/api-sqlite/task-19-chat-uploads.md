---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-04-store-slice.md]
work-items: []
---

# Port chat upload metadata

**Covers:** REQ-03 and upload ownership and integrity in REQ-04.

Own the chat upload paths and shared blob commit operation in
`src/media.ts`, `src/stores/chat-uploads/` and
`tests/chat-uploads-store.test.ts` under `subspace-api`. Port metadata
reservation, lookup, the pending-to-ready update and deletion. Keep
blob I/O, integrity checks, idempotency, expiry and DTO policy shared.
Retain PostgreSQL's existing queries and the same pending behaviour after
blob write failure. The issue attachment path keeps using the PostgreSQL
blob commit wrapper and does not change behaviour. Leave purge, issue
attachment operations, storage configuration and runtime selection alone.

Test both native stores with isolated databases and local blob storage.
Cover a successful write and range read, repeated requests with identical
content, conflicts and tenant separation, failure before the ready marker,
expiry and uploader-only deletion. Run existing upload regressions and
pinned typecheck and lint.

## Evidence

Both stores passed chat upload tests with a local blob directory. They
cover whole and ranged reads, identical retries, tenant isolation,
expiry and uploader-only deletion. A failed blob write leaves the upload
pending; a stale reservation cannot mark itself ready. The integrated
run passed 728 tests with no failures or skips, including the existing
PostgreSQL media routes. Pinned typecheck and lint passed.
