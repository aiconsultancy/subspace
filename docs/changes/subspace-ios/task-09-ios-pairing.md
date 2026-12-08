---
from: delivery.md
status: draft
created: "2026-12-08"
approval:
  by: null
  date: null
depends-on:
  - task-05-ios-scaffold.md
  - task-07-mobile-core.md
work-items: []
---

# Task 09: Pair the app

## Objective and coverage

Pair the app. Covers REQ-04, REQ-09, REQ-12.

## Scope and prerequisites

`subspace-ios/Subspace/Pairing`, `Core`.

## Work

- [ ] Open the link from the camera, an in-app scanner and Paste link; create the P-256 Secure Enclave key; redeem; confirm with `GET /api/v1/me`; store the identity in the Keychain; handle revocation.

## Acceptance and verification

- [ ] Unit tests with a fake API; A-03, A-04 and A-11 on the simulator.

## Evidence

None yet.
