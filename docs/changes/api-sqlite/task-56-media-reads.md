---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-17-issue-lookup.md, task-19-chat-uploads.md, task-55-attachment-removal-checks.md]
work-items: []
---

# Port attachment and blob reads

**Covers:** Media contracts in REQ-03.

Port image and file pages, removed file pages, content downloads and
MCP image and text reads. Reuse the existing chat upload store for
chat reads and sharing an attachment to chat. Share response mapping,
cursor rules, validation and the existing blob reads. Keep the
PostgreSQL queries unchanged. On SQLite, read attachment pages and
removal eligibility in one snapshot without holding it open during
blob access.

Exercise both engines for alias and organisation scope, kind and
state filters, cursor continuation, and file bytes and text ranges.
Leave issue upload, removal, restore, purge and backend selection for
later tasks.

## Evidence

Both engines matched attachment pages, scope, file bytes, range
boundaries and attachment sharing to chat. A second SQLite connection
could truncate the WAL during blob access. Holding a read snapshot
open made that check fail. The focused run passed 110 tests without
failures or skips. Typecheck and lint passed.
