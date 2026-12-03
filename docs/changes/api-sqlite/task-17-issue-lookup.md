---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-04-store-slice.md]
work-items: []
---

# Port issue reference lookup

**Covers:** REQ-03 and the organisation boundary in REQ-04.

Own `readIssue` in `src/issues.ts`, `src/stores/issue-lookup/` and
`tests/issue-lookup-store.test.ts` under `subspace-api`. Keep the
organisation scope on both lookups. Resolve UUIDs as IDs and resolve
current and historical identifiers case-insensitively, giving an alias
priority over a current identifier. Return the same issue row through
native queries. Keep `readIssue`'s existing 404 and leave visibility
decisions and transaction ownership with callers.

Test current identifiers, aliases, UUIDs and foreign organisation
references against real databases. Run the API and issue move
regressions with pinned typecheck and lint. Do not port issue lists,
detail enrichment, writes or runtime backend selection.

## Evidence

Both engines resolved current and historical identifiers and uppercase
UUIDs. A second organisation's alias did not mask the local identifier,
and an alias took precedence over a current identifier within the same
organisation. The PostgreSQL wrapper still returned 404 for missing and
foreign issues. The focused run with issue HTTP regressions passed 91
tests with no failures or skips. Pinned typecheck and lint passed.
