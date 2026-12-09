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

Adapted from Desktop's pairing screen (task 06), which met the same API.

- Redemption stops at expiry. The app never redeems a link it has judged
  expired: its `exp` is more than 5 minutes past the device clock, checked
  before any request (REQ-04), or the time left read from the API's `Date`
  header has run out.
- Confirmation does not stop at expiry. A pending identity is confirmed with a
  signed `GET /api/v1/me` after `exp`, and across restarts.
- A redemption whose response is lost near expiry ends in REQ-04's outcome:
  confirmed by a 200 from `GET /api/v1/me`, or the new-link rule of REQ-04.
  It never shows an expiry message.
- Asking for a new link follows REQ-04 alone: a `pairing-invite-unusable`
  refusal, then a fresh `GET /api/v1/me` with the profile's audience and the
  checked device clock that returns 401. Only then is a replacement link
  offered.
- `pairing-invite-unusable` settles the invite, not the device. Only a
  `device-revoked` refusal wipes the identity automatically. A generic 401, an
  expired token, or a transport failure never wipes. Unpair is the member's
  separate action (REQ-09).
- The expiry display ends at whichever comes first of a deadline that keeps
  running through sleep and a wall-clock deadline, both set from the time left.
  Neither sleep nor a clock change keeps an expired link usable.
- If the `Date` header is missing or cannot be parsed, the display uses the
  device clock for the time left. That fallback never shortens a confirmation
  or redemption budget.
- Redemption retries and confirmation checks each have a budget that ignores
  wall-clock changes: 15 minutes from the first redemption request of an
  attempt, and 15 minutes from the start of confirmation, matching Desktop's
  15-minute ceiling. When a budget runs out, the app says it could not confirm
  and offers **Check again**.
- A definite answer is a 2xx, or a 4xx other than 408 and 429. A network
  failure, a 5xx, a 408 or a 429 is unknown: the app retries it within the
  budget, and says it could not confirm if the budget runs out.

## Acceptance and verification

- [ ] Unit tests with a fake API; A-03, A-04, A-11, A-15 and A-16 on the simulator; A-19 with task 10.

## Evidence

None yet.
