---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-04-store-slice.md]
work-items: []
---

# Port issue relation page queries

**Covers:** REQ-03 and the organisation boundary in REQ-04.

Own `subspace-api/src/stores/issue-relations/`, only `listRelations`
query wiring in `subspace-api/src/issues.ts`, and
`subspace-api/tests/issue-relations-store.test.ts`. Move the PostgreSQL
linked-row query out unchanged. Implement the same bounded keyset query
on SQLite. Keep member and issue lookup, scoped cursor validation, DTO
enrichment and the read snapshot in the existing `listRelations` caller.
Given an organisation, issue, optional anchor and limit, return ordered
linked IDs, directed kinds and cursor anchors. SQLite's bytewise ordering
must match the existing explicit `COLLATE "C"` key.

Exercise outgoing and inverse kinds, continuation, missing links and
organisation isolation against both real databases. Confirm PostgreSQL's
existing relations and move HTTP scenarios still pass. Run typecheck and
lint. Do not change issue write paths, the activity store, cursor wire
format or operator backend selection.

## Evidence

The shared test passed on both real engines, covering opposite relation
directions, continuation after removing the anchor issue and organisation
isolation. PostgreSQL test writes now run in isolated local databases.
Existing relations and move HTTP tests, pinned typecheck and lint passed.
The integrated suite passed 582 tests with no failures or skips.
