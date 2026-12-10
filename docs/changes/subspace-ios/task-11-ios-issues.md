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

# Task 11: Issues in the app

## Objective and coverage

Issues in the app. Covers REQ-06.

## Scope and prerequisites

`subspace-ios/Subspace/Issues`.

## Work

- [ ] List, filter, search, detail, comments, create and edit, with live updates and stale-version handling.

## Acceptance and verification

- [ ] Unit tests with a fake API, including the stale-version reload that keeps unsent text (A-07).
- [ ] Enable `testA06…` and `testA07…` in `subspace-ios/SubspaceUITests/WorkspaceAcceptanceTests.swift`, wiring fakes into `FixtureEnvironment` and removing their skips.
- [ ] A-06 device spot-check against Desktop (runbook §7).

## Evidence

None yet.
