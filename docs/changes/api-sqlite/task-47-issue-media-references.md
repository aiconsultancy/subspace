---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-37-issue-comparison-keys.md]
work-items: []
---

# Port managed issue media references

**Covers:** REQ-03 and attachment authorisation in REQ-04.

Port the upload lookup used when rendering or writing issue,
comment and document text. Share Markdown detection, reference
limit, order and descriptor mapping. Keep PostgreSQL's `FOR SHARE`
lock in write validation. SQLite validation reads from the same
write transaction as the text.

Verify both engines omit unavailable links on read and reject
unavailable links on write. Test image and file kind matching,
foreign issues, duplicate references and unrelated URLs. Do not
port upload lifecycle, blob operations or attachment removal here.

## Evidence

Both stores returned the same descriptors, order and deduplication.
Missing, pending, wrong-kind and foreign-issue references were
omitted on read and rejected on write. The 100-file limit still
applies before storage access. The focused run passed 97 tests
without failures or skips. Typecheck and lint passed.
