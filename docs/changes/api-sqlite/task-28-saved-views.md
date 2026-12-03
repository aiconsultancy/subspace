---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-14-audit-store.md, task-20-sqlite-lowercase.md, task-26-document-types.md]
work-items: []
---

# Port saved issue views

**Covers:** REQ-03 and the version, uniqueness and audit guarantees in REQ-04.

Own `src/views.ts`, `src/stores/issue-views/` and
`tests/issue-views-store.test.ts` under `subspace-api`. `views.ts` is the
only writer of `issue_views`. Add a SQLite-only `name_key` in the baseline,
unique within `organisation_id` and `owner_id`. Derive it in the same
write as the name. Keep PostgreSQL's `lower()` lookup and organisation
lock. Preserve definition validation, resolution of unavailable, hidden
and former-member filters, sorting, authorisation and response shapes.

Accept the existing issue list operation as a dependency when counting
matches. Do not port it or invoke PostgreSQL from the SQLite store. The
composition task will supply the SQLite issue-list implementation. Keep
mutations and their audit writes in one transaction. Test both databases
for personal and shared visibility, referenced filter scope, Unicode
name collisions, a stale edit and rollback. Verify the existing HTTP
saved view scenarios without changing their contracts.

## Evidence

Both engines kept personal views private and resolved filters against
the caller's organisation. SQLite reserves the folded name per owner
and rolls changes and audit back together. Regenerating the baseline
reported no changes. The combined run passed 868 tests without skips,
plus pinned lint and typecheck. SQLite still needs an issue-list
implementation before it can supply real view counts.
