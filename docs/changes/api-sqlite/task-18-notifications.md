---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-04-store-slice.md, task-14-audit-store.md, task-17-issue-lookup.md]
work-items: []
---

# Port inbox and subscription operations

**Covers:** REQ-03 and the inbox and audit boundaries in REQ-04.

Own `src/notifications.ts`, `src/stores/notifications/` and
`tests/notifications-store.test.ts` under `subspace-api`. Port inbox lists
and read markers, issue subscriptions and active subscriber lists. Keep
pagination, DTOs and rules shared. PostgreSQL keeps its current queries,
including the row lock for marking one notification. SQLite mutations
use one managed write transaction for issue lookup, inbox or subscription
updates, and audit. Use the existing issue lookup and audit stores;
leave trigger-derived notification creation untouched.

Test each operation against both databases. Cover private inboxes,
unread filtering, repeated read marks, bulk audit grouping, subscriber
visibility and repeated subscription changes. Verify rollback of a state
change and its audit. Run the issue HTTP parity suite and pinned checks.
Do not change either database schema or runtime backend selection.

## Evidence

Both engines passed tests for private inboxes, unread pagination, repeat
marks and subscriptions, active subscribers and project-level audit
grouping. Forced audit failures rolled back the state and audit changes.
The integrated run passed 706 tests with no failures or skips. Pinned
typecheck and lint passed.
