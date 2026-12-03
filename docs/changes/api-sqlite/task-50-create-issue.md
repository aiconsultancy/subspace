---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-12-project-operations.md, task-29-mention-people.md, task-35-issue-parent-eligibility.md, task-36-tracker-refresh.md, task-37-issue-comparison-keys.md, task-42-issue-relation-writes.md, task-43-human-approvals.md, task-44-fleet-ownership.md, task-45-issue-details.md, task-47-issue-media-references.md]
work-items: []
---

# Port issue creation

**Covers:** REQ-03 and idempotency, transaction and event guarantees in
REQ-04.

Port `createIssue`. Share validation and the order of its side
effects. Preserve the PostgreSQL organisation lock and trigger
behaviour. SQLite claims the number and writes the folded text,
links, activity, audit, inbox and derived tracker state in one
transaction. Build the returned detail on that same transaction.
An idempotency replay must not take another number or publish again.

Test both engines for a race on an idempotency key, rollback after
number allocation, tenant and fleet refusal, ready-for-agents
invariants, references and post-commit delivery. Do not port edits,
moves or HTTP backend selection here.

## Evidence

Both engines allocated one number and returned one issue when two
requests used the same key. A refusal after allocation rolled back
the issue, its counter and related records without publishing. The
full suite passed 1,153 tests without failures or skips. Typecheck,
lint and the generated OpenAPI comparison passed.
