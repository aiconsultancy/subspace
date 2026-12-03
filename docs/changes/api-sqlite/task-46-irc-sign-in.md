---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-13-key-token-storage.md]
work-items: []
---

# Port IRC sign-in lookups

**Covers:** REQ-03 and the credential scope in REQ-04.

Keep passphrase validation, certificate fallback and registered
account names shared. Port the hook's scoped certificate lookup,
member lookup and bound credential recheck. Reuse the existing last
use update in each backend. Do not change token format, hook
authorisation, response policy or the IRC service's own storage.

Test valid and revoked bound credentials, certificate scope and role,
foreign organisations, case and last-use writes on both engines.
Keep the live hook on PostgreSQL until backend selection.

## Evidence

Both stores accepted an active agent certificate and a bound password,
updated their last-use timestamps, and refused revoked credentials.
They also rejected a person's certificate, a certificate without IRC
scope and sign-in from another organisation. The focused run, which
included the existing PostgreSQL hook tests, passed 164 tests with no
failures or skips. Pinned typecheck and lint passed.
