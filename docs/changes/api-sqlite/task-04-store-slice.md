---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-01-postgres-baseline.md, task-02-sqlite-lifecycle.md, task-03-sqlite-schema.md, task-06-change-source.md]
work-items: []
---

# Prove a representative store and commit event

**Covers:** REQ-03 and REQ-04.

Establish the typed persistence boundary with issue activity, its derived
records and its event. Keep PostgreSQL queries and triggers in effect. Prove
snapshot reads, write rollback after activity, successful inbox and audit
records, and an issue event only after commit.

Start at `addActivity` in `subspace-api/src/issues.ts`, the shared write path
for issue, comment, integration and planning mutations. Keep its conversion
of the actor, source and relay metadata shared. The load-bearing references
are the final audit definition in `20261119043329_align_audit_trigger`, the
inbox definition in `20261119042922_issue_inbox` and the notification
definition in `20261119042644_agent_audit`. Compare a successful mentioned
issue write, an issue move and a write rolled back after recording activity.
Show that organisation and project subscriptions do not receive unrelated
events. Exercise repeatable reads while another transaction attempts to
update the read row.

Choose bounded file ownership after the SQLite driver and schema interfaces
are verified. The slice owns `subspace-api/src/stores/issue-activity/`,
the `addActivity` wiring in `subspace-api/src/issues.ts`, and
`subspace-api/tests/issue-activity-store.test.ts`. It may introduce a
SQLite-only typed write context under `src/stores/issue-activity/` if needed
to keep the session that writes activity and the session that registers
`afterCommit` inseparable. Use the existing `IssueChangeSource` from the
completed live-update task rather than changing the SSE contract.

Seed fixtures using each backend's real schema, and invoke the same
activity contract after an issue mutation inside each backend's native
transaction. Test expected records and events as well as differences
between the two runs. Exercise `issue.moved` delivery to the source and
destination projects. Do not add an operator flag, cast SQLite to the
PostgreSQL driver, add production routes, or port unrelated issue queries
as part of this slice. Compare the results before unblocking the other
domain stores.

## Evidence

Tests on both engines wrote an issue and its audit, inbox and live update
records, then showed that a rolled-back update exposed none of them. The
SQLite path uses one owner transaction for the writes and its commit hook.
Tests cover move events for both projects, scope filtering, snapshot reads,
and subscriber fanout across query batches. The test for an escaped
callback initially failed; it now shows that no activity can be appended
after the owner transaction closes. On the integrated branch, typecheck
and lint passed and the full run passed 551 tests with no failures or skips.
This slice is tested at the store boundary, not available through SQLite HTTP.
An additional test confirmed that a detached worker cannot reuse a committed
transaction context. The focused run with the issue HTTP regressions later
passed 91 tests with no failures or skips.
