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

## Invite and redemption rules

These rules come from Desktop's pairing screen (task 06), which met them on
the same API.

- Expiry is judged by the API's clock. Time left is read from the `Date`
  header of an API response, not from the device clock. The device clock
  only refuses a link more than 5 minutes past `exp` before any request
  (REQ-04).
- An expired link is never redeemed. Once the app has judged a link expired,
  it sends no further request for it and says that the link has expired.
- Any timer for an invite's expiry or a retry bound runs on the monotonic
  clock, with a wall-clock cutoff so that sleep cannot keep an expired link
  alive. A change to the wall clock cannot extend or shorten a retry bound.
- Pairing requests for one attempt (redeem, confirm, retry) run one at a
  time. A new request waits for the one in flight.
- A redemption whose response is lost is confirmed with a signed
  `GET /api/v1/me`, as in the list of work above.
- A network failure leaves the outcome unknown, not refused. Until the API
  gives a definite answer, the app says it could not confirm and offers
  **Check again**. Only a definite answer, such as a 200 or the
  `pairing-invite-unusable` refusal, moves the attempt on.
- Retries stop at a bound set from the invite's expiry by the API's clock.

## Acceptance and verification

- [ ] Unit tests with a fake API; A-03, A-04, A-11, A-15 and A-16 on the simulator; A-19 with task 10.

## Evidence

None yet.
