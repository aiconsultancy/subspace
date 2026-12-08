---
from: delivery.md
status: draft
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
- `ca` is the SHA-256 of the first certificate in the network profile's
  `api_ca_pem`, the certificate Desktop's API client trusts as its only
  root. A profile whose `irc_ca_pem` names a different certificate, or that
  has one only for IRC, cannot be paired with a link, and the screen says so.
- Follow-up for the spec: a Desktop on the system transport that trusts a
  private root through the operating system's store has no profile
  certificate, so its sign-in links carry no `ca`. Neither the API nor the
  deployment configuration publishes a pin it could use.

## Evidence

Fixture captures in Twilight Two, with their Capn cards and specs, are in
[`subspace-desktop/docs/changes/subspace-ios/evidence/`](../../../subspace-desktop/docs/changes/subspace-ios/evidence/):

- `phone-pair-entry-review.png`: Headscale settings before and after.
- `phone-pair-creating-review.png`, `phone-pair-showing-review.png`,
  `phone-pair-expired-review.png`, `phone-pair-paired-review.png`,
  `phone-pair-failed-review.png` and `phone-pair-sign-in-only-review.png`:
  each state.

`make capture` with `CAPTURE_PHONE_PAIRING` reproduces them
([Desktop capture](../../../subspace-desktop/docs/capture.md)).
