---
from: delivery.md
status: completed
created: "2026-12-02"
depends-on: [task-13-key-token-storage.md, task-14-audit-store.md, task-24-people.md]
work-items: []
---

# Port agent credential management

**Covers:** REQ-03 and the credential and audit guarantees in REQ-04.

Own `src/agent-credentials.ts`, `src/stores/credential-management/`
and `tests/credential-management-store.test.ts` under `subspace-api`.
Port certificate insertion and the agent administrator's list, add
and revoke operations. Keep the existing PostgreSQL wrappers used by
enrolment and pairing. Share certificate validation, permission and
conflict handling, revoked-key rules and DTOs. Keep PostgreSQL's
organisation and row locks. SQLite writes use a single transaction for
the credential and its audit row.

Test global active-fingerprint uniqueness, refusal to re-register a
key revoked in its organisation, same-team access boundaries and
idempotent revocation. Use fictional certificates. Verify that a
fingerprint conflict cannot hide an unrelated constraint failure.
Leave pairing, enrolment, device management, schema, migrations and
runtime backend selection alone.

## Evidence

Both engines kept one active fingerprint across organisations and rolled
back credential writes when audit failed. The SQLite conflict target
matches only the active fingerprint index; a spent invite with a new
key still raises its own constraint error. An upper-case agent ID first
returned 404 in SQLite. Canonicalising UUIDs in the store restored parity
for add, list and revoke. The combined run passed 820 tests with no
failures or skips, and pinned typecheck and lint passed.
