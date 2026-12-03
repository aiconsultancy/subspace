---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: []
work-items: []
---

# Separate the live update source

**Covers:** REQ-03 and the live update part of REQ-04.

Own `subspace-api/src/updates.ts`, `subspace-api/src/updates/postgres.ts`,
`subspace-api/src/api.ts` only where it builds the update hub, and
`subspace-api/tests/update-source.test.ts`. Add one scoped interface for
opening the issue changes stream. The PostgreSQL adapter still listens on
`subspace_issues`. Keep readiness, reconnect, queue limits, filtering and
the SSE wire contract in the existing consumer. Do not add the SQLite
publisher, change the HTTP handlers, change the PostgreSQL listener
behaviour or modify production migration SQL.

Use TDD and keep the port small. Drive the hub with an independent test
source and assert project and organisation filtering and that losing the
source closes existing subscriptions. Run typecheck, lint and the existing
live HTTP update scenarios against the disposable PostgreSQL stack.

## Evidence

The source contract tests failed before the port existed and pass after it.
They exercise project and organisation isolation, malformed payload
handling, subscription closure and reconnect. The integrated PostgreSQL run
passed all 453 tests without skips, including live HTTP update cases. Bun
1.4.4 typecheck and lint passed.
