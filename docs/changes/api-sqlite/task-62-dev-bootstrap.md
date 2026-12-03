---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-16-member-lookup.md, task-52-usernames.md]
work-items: []
---

# Port development sign-in bootstrap

**Covers:** First development sign-in in REQ-03 and REQ-04.

Port `localMember` without changing when development sign-in is
enabled or how it issues a token. Share the rules for the first
administrator, subsequent members and repeat sign-ins. Preserve
PostgreSQL's lock and statements. On SQLite, allocate the username
and create the organisation, member, example fleet, initiative and
membership in one write transaction.

Exercise both engines for competing first sign-ins, reserved names,
separate organisations, existing or inactive members and rollback.
Leave provider registration and listener and CLI wiring unchanged.

## Evidence

Four SQLite processes signing into the same new organisation created
one administrator and distinct usernames. A failure on the last
write removed the organisation and its defaults on both engines. The
focused run passed 241 tests without failures or skips. Typecheck and
lint passed.
