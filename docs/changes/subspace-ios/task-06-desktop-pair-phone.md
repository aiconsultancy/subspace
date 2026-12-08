---
from: delivery.md
status: draft
created: "2026-12-08"
approval:
  by: null
  date: null
depends-on:
  - task-02-pairing-link.md
work-items: []
---

# Task 06: Desktop Pair a phone or tablet

## Objective and coverage

Desktop Pair a phone or tablet. Covers REQ-01.

## Scope and prerequisites

`subspace-desktop/products/subspace/src/pairing_settings*` and a QR code dependency.

## Work

- [ ] Add Pair a phone or tablet beside the existing invite actions, creating a 5-minute invite and showing the QR code, Copy link, countdown, renewal and Paired state.
- [ ] Revoke an unused invite when the screen closes.
- [ ] Fixture capture of each state for review.

## Acceptance and verification

- [ ] Unit tests for the state machine; captures of each state; `make check` passes.

## Evidence

None yet.
