---
from: delivery.md
status: completed
created: "2026-12-08"
approval:
  by: null
  date: null
depends-on: []
work-items: []
---

# Task 15: API changes for phone pairing

## Objective and coverage

Give members what Desktop's phone pairing and the app need from the API.
Covers REQ-03 apart from the contract text in task 02.

## Scope and prerequisites

`subspace-api/` routes, stores, policy, tests, `openapi.json` and README;
`subspace-web/` generated API types if the build requires regenerating them.

## Work

- [x] `DELETE /api/v1/me/pairing/invites/{id}` lets the issuer cancel a pending invite they issued, on PostgreSQL and SQLite. Cancelling a redeemed invite fails and leaves the device alone; cancelling someone else's invite is refused.
- [x] `GET /api/v1/me/pairing/invites/{id}` includes the redeeming device's ID and label once used.
- [x] Requests whose device signature and claims verify but whose device is revoked are refused with a revocation problem type distinct from an invalid or expired token. IRC sign-in failures stay generic.
- [x] Update `openapi.json`, the README contract and regenerate the web types.

## Acceptance and verification

- [x] `bun test` passes, with tests for cancellation racing redemption, cancelling another member's invite, redeemed-device details and the revocation problem type.
- [x] The web app's checks pass after regenerating its API types.

## Evidence

Merged in #220. `bun test` against PostgreSQL passed: 2,295 passed, 105
skipped, none failed. The tests cover cancellation by the issuer, a second
device and a provider account, 404 and 409 cases, cancel-versus-redeem races
on both engines, replay across revocation, and the query plans on both engines
with the new index. Type check, lint, format and an idempotent
`bun run openapi` passed, and the web app's check passed on Node 26.5.0. The
Web app workflow, run 48034033470, passed on head `1eaeb40`. No hosted run
covers `bun test` for that head; the test counts are the PR's local run. Open
follow-ups are on SUB-122.
