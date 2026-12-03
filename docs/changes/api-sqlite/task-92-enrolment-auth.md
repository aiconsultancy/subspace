---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-89-enrolment-tokens.md]
work-items: []
---

# Port enrolment token authentication

**Covers:** Enrolment credential verification in REQ-03 and REQ-04.

Read the enrolment grant without taking a write lock. Share token
parsing, the constant-time hash check and expiry and revocation
rules. Preserve error precedence and the grant provided to the
handler. An exhausted grant can authenticate but cannot register
a new key. The redemption route needs this distinction to return
an existing registration without consuming another use.

Exercise both engines for known and unknown tokens, a mismatched
secret, revocation, expiry and an exhausted grant. Do not log
token text or hashes. Leave redemption and backend selection unchanged.

## Evidence

Both engines accepted exhausted grants and refused expired, revoked
or mismatched credentials. Tests confirmed the check writes nothing.
The combined run passed 215 tests without failures or skips.
