---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: []
work-items: []
---

# Repair the PostgreSQL baseline fixture

**Covers:** REQ-03 verification.

Edit only `subspace-api/tests/agent-listener.test.ts`. The HTTP fixture gets
400 creating an initiative because it omits `ownerId`, which
`CreateInitiative` requires. Use the signed-in fixture member's ID and
preserve the tests and their assertions. Fix another fixture mismatch only
if the same tests expose it and the API contract proves what is missing.
Do not change the API, skip the tests, or regenerate OpenAPI in this task.

Use TDD with the known failing invocation as red evidence. Run the modified
tests against a fresh PostgreSQL cluster and both local API listeners with
`TEST_API_URL`, `TEST_AGENT_API_URL` and `TEST_AGENT_ORGANISATION`. Verify the
previously blocked scenarios run and pass. Run typecheck and lint.

## Evidence

Before the fix, the existing PostgreSQL fixture returned 400 and stopped
the listener scenarios. The corrected fixture uses the signed-in member's
ID. The focused run passed all 21 cases. On the integrated branch, Bun
1.4.4 typecheck and lint passed, and the disposable PostgreSQL 17.11 stack
ran all 449 tests with zero failures or skips.
