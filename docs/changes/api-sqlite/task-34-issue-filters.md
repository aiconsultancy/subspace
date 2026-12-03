---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-17-issue-lookup.md, task-22-issue-snapshots.md, task-32-issue-pages.md, task-35-issue-parent-eligibility.md, task-37-issue-comparison-keys.md, task-41-issue-summaries.md]
work-items: []
---

# Port issue filtering and list queries

**Covers:** REQ-03 and read snapshots and organisation scope in REQ-04.

Port list and group queries over the existing issue page and fact
stores. Keep the same project, state, label, due date, cycle, person,
subscription and parent filters. Match the PostgreSQL treatment of
archived rows and projects. Check how each PostgreSQL predicate
compares UUIDs: an explicit cast to text does not behave like UUID
equality. Only normalise the latter in SQLite.

Use the keys from task 37 for search and state names. Run each page,
count, group and fact lookup in a single deferred read transaction.
Use the ancestry predicate from task 35 for the parent picker, including
cycle prevention and archived ancestors.
Preserve terminal group counts and the continuation rules.

Verify real queries on both engines for mixed and Unicode search,
UUID case, organisation isolation, all cycle selectors, parent
exclusion and paging with ties. Do not wire the HTTP or saved view
backend selector from this task.

## Evidence

The SQLite and PostgreSQL stores returned the same lists, group
counts and cursors for the fixed fixture. Cases covered Unicode and
literal substring search, UUID case, cycle selectors, ancestry and
foreign records. The integrated suite passed 1,042 tests without
failures or skips. Typecheck and lint passed.
