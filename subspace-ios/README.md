# Subspace for iOS

A native SwiftUI shell for Subspace on iPhone and iPad. The initial release
supports iOS 18 and presents Channels, Issues and Settings entry points.

## Requirements

- Xcode 26.x or later with an iOS Simulator runtime (tested locally with Xcode 27.2)
- mise
- macOS

## Commands

Run `mise install` once, then use `make help` to list tasks. `make core` builds
the ignored Rust XCFramework and UniFFI Swift bindings for device and simulator.
`make project` builds the core and generates the ignored Xcode project;
`make build` builds for a generic simulator destination; `make test` runs the Unit plan; `make smoke` runs the
Smoke UI launch plan; `make acceptance` runs the Acceptance UI tier; `make lint-checks` validates layout, documentation
links and checker tests without Xcode; `make check` runs those checks and
builds; `make clean` removes generated output. Simulator tests select the
newest available iPhone by default; set `SIMULATOR_ID` to choose a specific
available simulator.

`make test`, `make smoke` and `make acceptance` share one
`make build-tests` (`build-for-testing`), then run their plan with
`make test-built PLAN=<plan>` (`test-without-building`). `test-built` also
takes `TESTS` and `SKIP_TESTS` (test identifiers such as
`SubspaceUITests/LaunchTests`) and `RETRY=1`. `SKIP_CORE=1` uses the
XCFramework already in `Generated/`.

The default bundle identifier is the reserved example value
`com.example.subspace`. Override `SUBSPACE_BUNDLE_IDENTIFIER` at build time
for local signing; never commit an organisation identifier or signing data.
## CI

CI explicitly selects `/Applications/Xcode_26.6.app` on `macos-26` before
building so simulator destinations do not depend on the runner's default
Xcode selection.

- **Presubmit, the `iOS gate` check** (`.github/workflows/ios.yml`) runs on
  every pull request. `scripts/ci-paths.py` picks the jobs from the changed
  paths: the lint checks for any change here, the app for app code, and the
  Rust core's tests and Tear models (on Ubuntu) when the core or a Rust crate
  it shares changes. The app job restores the XCFramework by a hash of the
  core's inputs, or builds it, then builds once, boots one simulator, and
  runs the Unit plan and the launch smoke tests. A pull request that changes
  none of these paths passes in under a minute.
- **Postsubmit** (`.github/workflows/ios-postsubmit.yml`) runs the full
  suite on `main` after each merge that touches these paths, and nightly:
  the core, Unit and the device build, and the Smoke and Acceptance plans in
  three parallel shards that retry a failed test. Nightly runs also upload
  the iPhone and iPad screenshot captures. Runs never cancel each other; a
  newer merge replaces a pending run.
- **A red `main`.** A failed postsubmit opens or updates an issue labelled
  `red-main`, one for the suite and one for the nightly captures, that names
  the failed jobs and the commits merged since the last green run. The most
  recent person to merge is the build cop and fixes forward, or reverts. The
  next run in which those jobs pass closes the issue. A run that a newer run
  has overtaken leaves the issues alone.

`main` saves the Rust dependency cache. The XCFramework cache is saved by
`main` and by a pull request that builds a new one, so its later Swift-only
pushes restore it.

## Shared Rust core

`core/` is an independent Cargo workspace so it can own an iOS-targeted lockfile
and compile independently of Desktop's GPUI workspace. It consumes the shared
API client by path, with default features (no `gpui`).
`make core` builds the `aarch64-apple-ios` and
`aarch64-apple-ios-sim` static libraries and creates
`Generated/SubspaceCore.xcframework`.
The deployment version is taken from `Project.swift` and passed to Cargo by
the build script. The generated simulator slice is arm64-only.
The generated bindings use UniFFI's static-library metadata mode, so the core
does not build an extra `cdylib`.

UniFFI is pinned at 0.29.4 in the crate manifest. Generated Swift, headers and
the XCFramework are build output and are git-ignored. `make project`, `make build`,
`make test` and `make check` build the core first; Cargo tracks shared inputs and
the bindings and XCFramework are regenerated when needed. If a direct Xcode
build says the framework is missing or stale, run `make core` from this directory.
Pairing invite and coordinator key values are returned together in
`PairingSecrets`; the app should transfer
them directly to Keychain and must not log them.
