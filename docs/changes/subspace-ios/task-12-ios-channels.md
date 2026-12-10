---
from: delivery.md
status: draft
created: "2026-12-08"
approval:
  by: null
  date: null
depends-on:
  - task-07-mobile-core.md
  - task-09-ios-pairing.md
work-items: []
---

# Task 12: Channels in the app

## Objective and coverage

Channels in the app. Covers REQ-07, REQ-08.

## Scope and prerequisites

`subspace-ios/Subspace/Channels`.

## Work

- [ ] Server discovery, credentials, the per-installation IRC connection ID (REQ-07), channel and DM lists with counts, reading with formatting, sending, history catch-up and local history.

## Acceptance and verification

- [ ] Unit tests for A-08 to A-10, including the catch-up ordering and de-duplication of A-09 and the reconnect without loss or repeats of A-10. The simulator scenario for A-08 is `WorkspaceAcceptanceTests`. The lock part of A-09 and the radio-handoff part of A-10 need a device (task 14).

## Evidence

None yet.
