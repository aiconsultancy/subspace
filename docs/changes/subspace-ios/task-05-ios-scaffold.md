---
from: delivery.md
status: completed
created: "2026-12-08"
approval:
  by: Jack
  date: "2026-12-08"
depends-on: []
work-items: []
---

# Task 05: Scaffold the app

## Objective and coverage

Scaffold the app. Covers REQ-10.

## Scope and prerequisites

`subspace-ios/` only, plus a CI workflow file and the root `AGENTS.md` table and README row.

## Work

- [x] Create a Tuist `Project.swift` that generates `Subspace.xcodeproj` (gitignored) with the app target `Subspace`, a unit test target and a UI test target, iOS 18.0, iPhone and iPad, bundle ID `com.example.subspace` set at build time.
- [x] One folder per subsystem (`App`, `Core`, `Pairing`, `Network`, `Issues`, `Channels`, `Settings`), each with an `AGENTS.md` naming what lives there and its traps; `subspace-ios/AGENTS.md` with the subsystem table, rules and test tiers; area docs under `docs/`.
- [x] A minimal SwiftUI app shell: a tab bar on iPhone and a sidebar on iPad with empty Channels and Issues screens.
- [x] Test plans by tier (`Unit`, `Smoke`) and a `tiers.json`.
- [x] Scripts: a layout check (every Swift file in a subsystem folder, under 1,200 lines), a doc link check and a `make project` target that runs `tuist generate`.
- [x] A `mise.toml` pinning Tuist and a `Makefile` with `make project`, `make build`, `make test`, `make check`.
- [x] A GitHub workflow on macOS that runs `make check` and the unit tier for pull requests touching `subspace-ios/`, and a prek hook for the layout and doc checks.
- [x] Write every file ourselves: follow the OpenCode iOS client's patterns without copying its text.

## Acceptance and verification

- [x] `make check` and `make test` pass in `subspace-ios/` locally.
- [x] The root prek hooks pass.

## Evidence

Merged in #216. `make check`, `make test` (Unit), `make smoke` (Smoke) and
`make lint-checks` passed locally with Xcode 27.2. The iOS app workflow, run
48011750036, passed on head `92f45ca2e` (its `check` job on `macos-26`; the PR
records the Unit and Smoke tiers passing on that head). The push hooks passed on the whole range.
