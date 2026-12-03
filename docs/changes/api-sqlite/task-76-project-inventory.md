---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-09-project-lookup.md, task-37-issue-comparison-keys.md, task-64-cycles.md]
work-items: []
---

# Port project support lists

**Covers:** Workflow state, active user and cycle lists in REQ-03.

Port the remaining project support lists. Keep the PostgreSQL
queries and share sorting, cursor scopes and response mapping.
Do not expose SQLite comparison keys in MCP results. Preserve
the optional project filter on the cycle list.

Exercise both engines for organisation and project scope, inactive
members, ordering and cursor continuation. Leave the underlying
workflow, cycle and membership writes and backend selection unchanged.

## Evidence

The SQLite test first failed because the workflow state response exposed
`nameKey`. Both engines passed after the SQLite query selected only the
public state fields. The focused run passed 94 tests with no failures
or skips. Pinned typecheck and lint passed.
