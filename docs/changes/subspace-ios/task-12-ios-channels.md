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

- [ ] Unit tests for `draft/chathistory` catch-up ordering and de-duplication (A-09), reconnect without loss or repeats (A-10), and the IRC credential refresh that A-16 uses.
- [ ] Enable `testA08…` in `subspace-ios/SubspaceUITests/WorkspaceAcceptanceTests.swift`, wiring fakes into `FixtureEnvironment` and removing its skip.
- [ ] Enable the IRC leg of `PairingAcceptanceTests.testA16…` with task 09.
- [ ] A-08's second-client check is a device step in runbook §7 (task 14). The lock part of A-09 and the radio-handoff part of A-10 are device steps in runbook §4 (task 14). The rest of A-08 to A-10 is covered by the unit tests and the scenario above.

## Evidence

None yet.
