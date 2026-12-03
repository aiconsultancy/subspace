---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-20-sqlite-lowercase.md, task-52-usernames.md]
work-items: []
---

# Port shared agent registration and officer reconciliation

**Covers:** Agent identity and comparison keys in REQ-03 and REQ-04.

Keep name and username conflict rules and PostgreSQL's queries.
SQLite stores the locale comparison key with each agent's display
name. Human rows carry no key. The agent listener still uses its
separate ASCII comparisons. Provisioning and enrolment can use these
helpers inside their own transactions.

## Evidence

The schema and fixture changes passed the full isolated run on
both engines: 1,762 tests without failures or skips. The SQLite
baseline regenerated without changes. The combined run passed
215 tests, including officer reuse, name conflicts and rollback.
