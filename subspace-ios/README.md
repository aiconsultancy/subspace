# Subspace for iOS

A native SwiftUI shell for Subspace on iPhone and iPad. The initial release
supports iOS 18 and presents Channels, Issues and Settings entry points.

## Requirements

- Xcode 27.2 or later with an iOS Simulator runtime
- mise
- macOS

## Commands

Run `mise install` once, then use `make help` to list tasks. `make project`
generates the ignored Xcode project; `make build` builds for a simulator;
`make test` runs the Unit plan; `make check` validates layout and documentation
links and builds; `make clean` removes generated output.

The default bundle identifier is the reserved example value
`com.example.subspace`. Override `SUBSPACE_BUNDLE_IDENTIFIER` at build time
for local signing; never commit an organisation identifier or signing data.
