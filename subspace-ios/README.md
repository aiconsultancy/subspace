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
Smoke UI launch plan; `make lint-checks` validates layout, documentation
links and checker tests without Xcode; `make check` runs those checks and
builds; `make clean` removes generated output. Simulator tests select the
newest available iPhone by default; set `SIMULATOR_ID` to choose a specific
available simulator.

The default bundle identifier is the reserved example value
`com.example.subspace`. Override `SUBSPACE_BUNDLE_IDENTIFIER` at build time
for local signing; never commit an organisation identifier or signing data.
CI explicitly selects `/Applications/Xcode_26.6.app` on `macos-26` before
building so simulator destinations do not depend on the runner's default
Xcode selection. It caches the Rust core's build output from `main`, keyed
to the Xcode build and deployment target; pull requests restore that cache
but do not save one.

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
