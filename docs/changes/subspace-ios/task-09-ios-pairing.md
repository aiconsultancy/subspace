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
  - task-15-api-pairing.md
work-items: []
---

# Task 09: Pair the app with a sign-in invite

## Objective and coverage

Pair the app with a sign-in invite. Covers REQ-04 steps 2 to 5, REQ-09 except leaving the tailnet, and REQ-12. Links that carry a Headscale key are refused until task 10.

## Scope and prerequisites

`subspace-ios/Subspace/Pairing`, `Core`.

## Work

- [ ] Open the link from the camera, an in-app scanner and Paste link; create the P-256 Secure Enclave key; redeem; confirm with `GET /api/v1/me`; store the pending identity before redemption and confirm with `GET /api/v1/me` when the response is lost; store the identity in the Keychain; wipe only on the revocation problem type; never on IRC or network failures; offer **Unpair** in Settings.

## Acceptance and verification

- [ ] Unit tests with a fake API; A-03, A-04, A-11, A-15 and A-16 on the simulator; A-19 with task 10.

## Evidence

None yet.
