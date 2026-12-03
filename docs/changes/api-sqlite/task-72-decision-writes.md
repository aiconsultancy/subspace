---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-04-store-slice.md, task-15-decision-outcome-delivery.md, task-68-decision-reads.md]
work-items: []
---

# Port decision writes and outcomes

**Covers:** Decision mutations, approvals and delivery in REQ-03 and REQ-04.

Port decision creation, edits, responses, supersession and the
helpers used by document approval and issue moves. Share provenance,
approval and chat rules. Preserve PostgreSQL's statements, locks and
outcome trigger. On SQLite, write the text keys with the decision and
keep its counter, links, revisions, audit, activity and any outcome in
the same transaction. Expose approval helpers that use the caller's
transaction.

Exercise both engines for repeated approval submissions, supersession,
stale edits, role and issue scope, choice responses, outcomes and
rollback. Leave document writes, Slack integration and backend
selection unchanged.

## Evidence

Both engines passed proposal, approval and supersession checks.
SQLite records outcomes only for a proposal's acceptance or
rejection when the recorder meets the same conditions as the
PostgreSQL trigger. The focused run passed 350 tests without
failures or skips, and the integrated full run passed 1,628.
