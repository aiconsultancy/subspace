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

Pair the app with a sign-in invite. Covers REQ-02 trust evaluation, REQ-04 steps 2 to 5, REQ-09 except leaving the tailnet, and REQ-12. Links that carry a Headscale key are refused until task 10.

## Scope and prerequisites

`subspace-ios/Subspace/Pairing`, `Core`.

## Work

- [ ] Open the link from the camera, an in-app scanner and Paste link; create the P-256 Secure Enclave key; redeem; confirm with `GET /api/v1/me`; store the pending identity before redemption and confirm with `GET /api/v1/me` when the response is lost; store the identity in the Keychain; wipe only on the revocation problem type; never on IRC or network failures; offer **Unpair** in Settings.

## Invite and redemption rules

Adapted from Desktop's pairing screen (task 06), which met the same API. The
expiry, redemption retry, definite answer, budget, new link and recovery rules
are stated once, in REQ-04 of the specification; these rules apply them.

- The expiry display ends at whichever comes first of a deadline that keeps
  running through sleep and a wall-clock deadline, both set from the time left.
  Neither sleep nor a clock change keeps an expired link usable.
- If the `Date` header is missing or unreadable, the display uses the device
  clock for the time left. Redemption stops on the device-clock rule of REQ-04.
  Neither fallback shortens the shared redemption and confirmation budget.
- The shared redemption and confirmation budget (REQ-04) ignores wall-clock
  changes: a clock change never shortens or extends it.
- `pairing-invite-unusable` settles the invite, not the device. Only a
  `device-revoked` refusal wipes the identity automatically. A generic 401, an
  expired token, or a transport failure never wipes. Unpair is the member's
  separate action (REQ-09).

## Acceptance and verification

- [ ] Unit tests with a fake API and a fake log sink, including `PairingModelTests` and the REQ-02 trust evaluation (the unit part of A-17).
- [ ] Enable these scenarios in `subspace-ios/SubspaceUITests/PairingAcceptanceTests.swift`, wiring fakes into `FixtureEnvironment` and removing each skip: `testA03…`, `testA04…`, `testA11…`, `testA14…`, `testA15…`, `testA16…` (its IRC leg waits for task 12), `testA17…`, and `testA19…` (which also needs task 10).
- [ ] Settings shows a **Key storage** field whose value is Secure Enclave or Keychain, so the A-01 device check can observe the key type (runbook §1).
- [ ] A-03, A-04, A-11, A-14, A-15, A-16 and A-17 pass on the simulator, and A-19 with task 10.

## Evidence

None yet.
