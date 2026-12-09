---
from: delivery.md
status: completed
created: "2026-12-08"
approval:
  by: null
  date: null
depends-on:
  - task-02-pairing-link.md
  - task-15-api-pairing.md
work-items: []
---

# Task 06: Desktop Pair a phone or tablet

## Objective and coverage

Desktop Pair a phone or tablet. Covers REQ-01.

## Scope and prerequisites

`subspace-desktop/products/subspace/src/pairing_settings*` and a QR code dependency.

## Work

- [x] Add Pair a phone or tablet beside the existing invite actions, creating a 5-minute invite and showing the QR code, Copy link, countdown, renewal and Paired state.
- [x] Cancel an unused invite when the screen closes, with `DELETE /api/v1/me/pairing/invites/{id}`, and show the redeemed device's label from the invite status.
- [x] Fixture capture of each state for review.

## Acceptance and verification

- [x] Unit tests for the state machine; captures of each state; `make check` passes.

## Notes

- One app-level coordinator (`pairing_settings/phone_flow.rs`) owns the
  attempt; Settings pages only render it. Its lifecycle without GPUI is
  `pairing_settings/phone.rs`.
- The screen closes, and an unused invite is cancelled, on **Close**, when
  the Settings view showing it goes, or when the account changes. Switching
  to another Settings page only hides the screen: the invite stays open,
  and is shown again on return, until it expires within 5 minutes.
- An invite stays eligible for cancelling until the API says it is
  unusable: redeemed, revoked or gone. Expiry by Desktop's clock does not
  count, so an invite that expired on screen while the API still called it
  pending is cancelled on **Close**, and when a new invite replaces it.
  Cancelling retries network and server failures until the API answers (an
  expired invite answers 409), but no longer than ten minutes past the
  invite's expiry by the API's clock and never more than 15 minutes after
  it was issued, measured on the monotonic clock only, so setting the wall
  clock forward cannot cut the retries short.
- Quitting the app sends one cancellation, which the app waits for only
  within its quit timeout (200 ms). An invite it misses stays usable until
  it expires, within 5 minutes.
- The signed-in person's invite requests run one at a time, whatever their
  kind: phone, workstation, sign-in or browser. The API revokes a person's
  earlier pending invites when a request commits, so a late request would
  revoke a newer invite. Each request holds the slot only while it talks to
  the API, not during the save dialog or file writes. While one is in
  flight the others are off, with a note. Another account's requests, and
  invites for another member, do not wait.
- The countdown ends at whichever comes first of a monotonic deadline and a
  wall-clock deadline, both from the time left that the API's clock gave
  the invite, so sleep cannot keep an expired code on screen. When the last
  status read fails, the screen says it couldn't confirm and offers
  **Check again** instead of calling the invite expired.
- `ca` is the SHA-256 of the first certificate in the network profile's
  `api_ca_pem`, the certificate Desktop's API client trusts as its only
  root. A profile whose `irc_ca_pem` names a different certificate, or that
  has one only for IRC, cannot be paired with a link, and the screen says so.
- A Desktop on the system transport that trusts a private root through the
  operating system's store has no profile certificate, so its sign-in links
  carry no `ca`. The deployment must install that root on the phone
  (D-00121-SUB, spec REQ-02).

## Evidence

Merged in #226. Clippy with `-D warnings`, `mise run quality` (0 findings) and
Desktop's `make check` passed. Fixture captures in Twilight Two, with their Capn cards and specs, are in
[`subspace-desktop/docs/changes/subspace-ios/evidence/`](../../../subspace-desktop/docs/changes/subspace-ios/evidence/):

- `phone-pair-entry-review.png`: Headscale settings before and after.
- `phone-pair-creating-review.png`, `phone-pair-showing-review.png`,
  `phone-pair-expired-review.png`, `phone-pair-unconfirmed-review.png`,
  `phone-pair-paired-review.png`, `phone-pair-failed-review.png` and
  `phone-pair-sign-in-only-review.png`: each state.
- `phone-pair-self-invites-wait-review.png`: self-invites waiting on a
  phone invite request.

`make capture` with `CAPTURE_PHONE_PAIRING` reproduces them
([Desktop capture](../../../subspace-desktop/docs/capture.md)).
