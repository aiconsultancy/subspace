---
from: delivery.md
status: deferred
created: "2026-12-10"
approval:
  by: null
  date: null
depends-on:
  - task-03-ios-core-channels-and-login-models.md
work-items: []
---

# Task 06: Adopt Tear in iOS Swift (deferred)

## Objective and coverage

Defer Swift adoption until both prerequisites are met, then add a standalone
macOS SwiftPM host package in `subspace-ios/TearModels/` using Tear's
`TearHost` product to model `PairingModel` (state machine, clock/sleep expiry
and cleanup races), `CancellableCall` and optionally `ChannelsViewModel`
without modifying the Tuist iOS app build or linking `TearPBTCore.xcframework`.

## Scope and prerequisites

**Hard prerequisites (do not start before both land):**
1. `docs/changes/subspace-ios/task-09-ios-pairing.md` merges `PairingModel`
   into `subspace-ios/Subspace/Pairing/` on `main`.
2. `anomalyco/tear` publishes a tagged release (`v0.3.1` or newer) with a
   matching GitHub Release so SwiftPM can resolve a tagged version cleanly (or
   the maintainer explicitly approves pinning a 40-character git `revision` in
   `Package.swift` + `Package.resolved`).

Repository: `aiconsultancy/subspace`, folders `subspace-ios/TearModels/`,
`subspace-ios/Makefile` and `.github/workflows/ios.yml`.
`subspace-ios/Project.swift` stays untouched (no Tuist SPM dependency, no
binary `TearPBTCore.xcframework` in the iOS app or simulator target).

## Work

- [ ] Create a standalone macOS SwiftPM package at
      `subspace-ios/TearModels/Package.swift` (`swift-tools-version: 6.0`,
      `.macOS(.v15)`, `.swiftLanguageMode(.v6)`) depending only on
      `.product(name: "TearHost", package: "tear")` with an exact pinned tag or
      revision and committed `Package.resolved`.
- [ ] Compile the pure-Swift state-machine files (`PairingModel`,
      `CancellableCall`, injected protocol fakes, and optionally
      `ChannelsViewModel`) into the macOS host executable (or extract a small
      shared pure-Swift source list with zero UIKit imports). Keep all files
      under `subspace-ios/Subspace/` compliant with `scripts/check-layout.py`
      (under 1,200 non-blank lines, inside their subsystem folders).
- [ ] Write **Model 1 (PairingModel and CancellableCall)** driving
      `PairingModel` against fake `PairingApiProtocol`, fake `DeviceKeySigner`,
      fake Keychain store and injectable monotonic/wall clocks:
      - Actions: open link (valid, expired, malformed, replacement while
        pending), start redemption, cancel mid-redemption via `CancellableCall`,
        advance monotonic sleep clock and wall clock independently, inject API
        replies (201, 401 `pairing-invite-unusable`, 401 generic, 401
        `device-revoked`, 409, transport error), confirm via `/me`, and user
        Unpair.
      - Invariants: pending identity is stored before redemption and never
        discarded while redemption outcome is uncertain; only `device-revoked`
        wipes an established identity automatically (generic 401, expired
        token, `pairing-invite-unusable` and transport failures never wipe);
        wall-clock jumps never extend an expired link or shorten the shared
        redemption/confirmation budget; cancelling `CancellableCall` resumes
        the continuation exactly once with `CancellationError` and discards
        late results.
      - Planted bug (`bug: "wipe-on-generic-401"` or
        `"drop-pending-on-cancel"`): switchable via `ctx.bug`.
- [ ] Optionally write **Model 2 (`ChannelsViewModel`)** driving
      `ChannelsViewModel` (`subspace-ios/Subspace/Channels/ChannelsViewModel.swift`)
      with fake `ChannelsService` snapshot streams:
      - Actions: deliver snapshots (new lines, reordered/unchanged last line),
        `selection` switches, `transcriptBottomChanged(atBottom, byUser)`,
        `jumpToLatest`, `send`, `loadOlder`, `join`/`openQuery` with
        `pendingConversation`.
      - Invariants: a reply target from another buffer is never sent; new
        lines arriving while scrolled away do not trigger `markRead`; drafts
        edited during an in-flight `send` are not cleared on completion;
        `sendingBuffers` and `loadingOlderBuffers` clear on every error path.
- [ ] Add `swift-tear` target to `subspace-ios/Makefile` (`swift build
      --package-path TearModels` + `tear test --host ... --fixed --seed 1
      --runs 50 --max-steps 20`) and wire it into `.github/workflows/ios.yml`.
- [ ] Prove every model catches its planted bug, shrinks it, and replays
      identically with `--replay <token> --twice`.

## Acceptance and verification

- [ ] `PairingModel` (and optional `ChannelsViewModel`) host fails with exit
      code `1` under `--plant-bug`, replays identically under `--replay <token>
      --twice`, and passes with exit code `0` under `--fixed`.
- [ ] `make check`, `make test` and `make swift-tear` pass in `subspace-ios/`.
- [ ] `scripts/check-layout.py` and `scripts/check-doc-links.py` pass without
      adding exemptions for `Subspace/`.
- [ ] `subspace-ios/Project.swift` and the iOS app bundle remain free of any
      Tear dependency or binary XCFramework.
- [ ] Thermo-nuclear review and both independent model reviews (GPT-6.2 Sol and
      Claude Opus 5.5) recorded and clear before merge.

## Evidence

None yet.
