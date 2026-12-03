---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-20-sqlite-lowercase.md]
work-items: []
---

# Use comparison keys in SQLite stores

**Covers:** REQ-03 and case-insensitive uniqueness in REQ-04.

Coordinate with the writers for each affected table. Add keys only
where PostgreSQL applies `lower()` to text that can contain non-ASCII
characters. Store the key with its source value in every SQLite insert
and update. Do not start a schema change until the affected writers and
fixtures are identified. Do not change PostgreSQL SQL or migrations.

| Use | SQLite comparison |
| --- | --- |
| Ship names, agent display names, document type names and saved view names | Apply `sqliteComparisonKey` to both operands where PostgreSQL lowers both. Preserve the existing unique index scopes and predicates. |
| Issue filters and decision search | Use each field already passed to PostgreSQL `lower()`. Continue passing the query through the existing JavaScript case conversion where PostgreSQL receives that value unchanged. |
| Workflow state names | Keep the existing JavaScript conversion of filter values. Compare them against a SQLite key for the stored state name. |

Do not apply the image mapping to ASCII usernames or IRC accounts. Do
not replace ordering or string comparison that already runs in shared
JavaScript. Test case collisions, renames and conflict handling, then
exercise Unicode search and pagination in both engines. Include a
write that rolls back and leaves its comparison key unchanged.

## Writer inventory

- `projectDocumentTypes`: `src/project-documents/types.ts`. Task 26
  already pairs each name with its key.
- `issueViews`: `src/views.ts` only. Task 28 owns that key and index.
- `ships`: fleet writes, agent administration, provisioning and
  enrolment all write the name and key together. Enrolment checks
  the key when it looks up the ship it placed.
- Agent `users.displayName`: `src/agents.ts` inserts and updates agent
  profiles, including the shared path used by enrolment. Human and
  provider sign-in paths write the same column without setting
  `agentRank`. Task 94 added the key and unique index for agent
  rows only. Tasks 86 and 90 use the same helper for their writes.
- `issues`: creation and editing in `src/issues.ts` set searchable
  text. `src/moves.ts` changes `identifier`. Project keys and derived
  identifiers are ASCII. Activity, state and assignment updates do
  not change the searchable text.
- `workflow_states`: `src/projects.ts` inserts default states.
  `src/workflow.ts` creates and renames them in replacement. State
  deletion only adjusts the surviving states' positions.
- `project_decisions`: `src/decisions.ts` creates and edits the
  searchable fields. Document approvals and other automated callers
  use its creation path. Status-only transitions leave the search
  fields unchanged. Task 68 added the keys and updated existing
  SQLite fixtures. Task 72 uses the same helpers for creation and
  edits, including queued approvals.

Issue and decision substring searches lower the stored text using the
database mapping. Their needles already use JavaScript lowercasing.
Keep the nullable text fields separate so searches cannot match across
field boundaries. Use `instr` rather than `LIKE` in SQLite to retain
literal matching, including `%` and `_`.

The writer checks covered the remaining administrator and enrolment
paths. Both engines passed the name, search and pagination scenarios.
The SQLite baseline regenerated without changes.
