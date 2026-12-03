---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-04-store-slice.md, task-09-project-lookup.md, task-17-issue-lookup.md]
work-items: []
---

# Port issue todo operations

**Covers:** REQ-03 and the write and event guarantees in REQ-04.

Own `src/todos.ts`, `src/todo-model.ts`, `src/stores/todos/` and
`tests/todos-store.test.ts` under `subspace-api`. Share todo read and
mutation rules and DTOs. Keep PostgreSQL's locking and SQL. SQLite
owns the write transaction, including archive checks, version checks,
position updates, activity timestamp and activity append. Use the
existing SQLite issue and project lookups and activity transaction.
Keep existing PostgreSQL exports used by issue detail and the API.

Verify capacity, position changes, stale-version refusal and concurrent
edits on real databases. A failed mutation must leave no todo update,
activity or event. Verify successful events only appear after commit.
Run the existing todo HTTP regressions and pinned checks. Do not edit
`issues.ts`, the schema, migrations or backend selection.

## Evidence

Both engines passed todo capacity, ordering, version and tenant tests,
including concurrent writes and rollback. The SQLite store uses the
existing activity transaction and only publishes after the audit row is
visible. Read snapshots do not reserve the SQLite write lock. The combined
run passed 771 tests with no failures or skips. Pinned typecheck and lint
passed.
