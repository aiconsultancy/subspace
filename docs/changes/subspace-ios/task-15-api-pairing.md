---
from: delivery.md
status: draft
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

- [ ] `DELETE /api/v1/me/pairing/invites/{id}` lets the issuer cancel a pending invite they issued, on PostgreSQL and SQLite. Cancelling a redeemed invite fails and leaves the device alone; cancelling someone else's invite is refused.
- [ ] `GET /api/v1/me/pairing/invites/{id}` includes the redeeming device's ID and label once used.
- [ ] Requests whose device signature and claims verify but whose device is revoked are refused with a revocation problem type distinct from an invalid or expired token. IRC sign-in failures stay generic.
- [ ] Update `openapi.json`, the README contract and regenerate the web types.

## Acceptance and verification

- [ ] `bun test` passes, with tests for cancellation racing redemption, cancelling another member's invite, redeemed-device details and the revocation problem type.
- [ ] The web app's checks pass after regenerating its API types.

## Evidence

None yet.
