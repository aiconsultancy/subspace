---
from: delivery.md
status: draft
created: "2026-12-08"
approval:
  by: null
  date: null
depends-on:
  - task-11-ios-issues.md
  - task-12-ios-channels.md
work-items: []
---

# Task 13: iPad layout and shortcuts

## Objective and coverage

iPad layout and shortcuts. Covers REQ-10.

## Scope and prerequisites

`subspace-ios/Subspace/App`.

## Work

- [ ] Sidebar, list and detail layout; Split View and Stage Manager; the REQ-10 shortcuts.

## Acceptance and verification

- [ ] Enable `testA12…` in `subspace-ios/SubspaceUITests/WorkspaceAcceptanceTests.swift`, removing its skip. The acceptance tier runs on iPhone, so this scenario needs an iPad destination: add one to the `acceptance` target in this task.
- [ ] A-12 on an iPad, with a hardware keyboard, in Split View and Stage Manager (runbook §8).

## Evidence

None yet.
