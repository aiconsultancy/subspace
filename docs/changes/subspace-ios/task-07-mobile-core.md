---
from: delivery.md
status: draft
created: "2026-12-08"
approval:
  by: null
  date: null
depends-on:
  - task-01-api-client-split.md
  - task-02-pairing-link.md
  - task-03-irc-core.md
  - task-04-issues-core.md
work-items: []
---

# Task 07: Mobile core and XCFramework

## Objective and coverage

Mobile core and XCFramework. Covers REQ-11.

## Scope and prerequisites

A new crate `subspace-ios/core` (`subspace-mobile-core`) and a build script.

## Work

- [ ] Expose pairing link parsing, device signing, the API client's issue and IRC-credential calls, the IRC runtime and Channels state through UniFFI.
- [ ] Build an XCFramework for device and simulator and generate the Swift bindings; wire it into `Project.swift`.

## Acceptance and verification

- [ ] The app links the XCFramework and a unit test calls into it on the simulator.

## Evidence

None yet.

## Deferred checks

- The desktop release licence-notice audit does not yet include the iOS core
  workspace. That audit generates the Desktop's published notice inventory and
  checks Desktop-only copied notices; extending it to a separately packaged
  iOS app needs an iOS-specific distribution/notice policy. The mobile core is
  included in the RustSec advisory audit and its lockfile is checked by the
  repository lockfile sync gate.
