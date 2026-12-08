# Subspace for iOS

A native SwiftUI shell for Subspace on iPhone and iPad. The initial release
supports iOS 18 and presents Channels, Issues and Settings entry points.

## Requirements

- Xcode 26.x or later with an iOS Simulator runtime (tested locally with Xcode 27.2)
- mise
- macOS

## Commands

Run `mise install` once, then use `make help` to list tasks. `make project`
generates the ignored Xcode project; `make build` builds for a generic
simulator destination; `make test` runs the Unit plan; `make smoke` runs the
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
Xcode selection.
