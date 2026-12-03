---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-04-store-slice.md, task-09-project-lookup.md, task-25-labels.md, task-33-project-review-settings.md]
work-items: []
---

# Port human approval checks

**Covers:** REQ-03 and transactional issue readiness in REQ-04.

Port human approval status and the frontend design evidence checks.
Keep revision matching, screenshot references, decision precedence
and problem messages shared. Keep PostgreSQL's evidenced row locks in
the write path. SQLite uses the caller's transaction for the checks;
status reads use a deferred snapshot.

Port recalculation and clearing of ready-for-agents when evidence no
longer satisfies the policy. The cleared flag, version and activity
commit together. Test archived and superseded documents, applicable
custom types, valid and invalid image evidence, human versus agent
approval, ordering of decisions and rollback. Do not port document or
decision mutations or change runtime backend selection.

## Evidence

Both engines required the current revision and usable image evidence
for frontend approval. They applied the same ordering and human-actor
rules. SQLite published cleared readiness after commit and emitted
nothing on rollback. The integrated suite passed 1,042 tests without
failures or skips. Typecheck and lint passed.
