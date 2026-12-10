# iOS app guidance

The app targets iPhone and iPad on iOS 18 or later. Keep secrets, real service
identifiers and signing credentials out of this public project.

| Area | Folder | Rules | Documentation | Tests |
| --- | --- | --- | --- | --- |
| App shell | `Subspace/App` | [AGENTS.md](Subspace/App/AGENTS.md) | [Architecture](docs/architecture.md) | Unit, Smoke |
| Shared primitives | `Subspace/Core` | [AGENTS.md](Subspace/Core/AGENTS.md) | [Architecture](docs/architecture.md) | Unit |
| Shared Rust core | `core` | This file | [Architecture](docs/architecture.md) | Rust, Unit |
| Pairing | `Subspace/Pairing` | [AGENTS.md](Subspace/Pairing/AGENTS.md) | [Pairing](docs/pairing.md) | Unit |
| Network lifecycle | `Subspace/Network` | [AGENTS.md](Subspace/Network/AGENTS.md) | [Network](docs/network.md) | Unit |
| Issues | `Subspace/Issues` | [AGENTS.md](Subspace/Issues/AGENTS.md) | [Issues](docs/issues.md) | Unit |
| Channels | `Subspace/Channels` | [AGENTS.md](Subspace/Channels/AGENTS.md) | [Channels](docs/channels.md) | Unit |
| Settings | `Subspace/Settings` | [AGENTS.md](Subspace/Settings/AGENTS.md) | [Architecture](docs/architecture.md) | Unit |

## Scope

Implement only behaviour required by the approved mobile specification. Gate
unfinished features so unavailable capabilities are not presented as working.

## Architecture

SwiftUI owns screens; use UIKit only where a SwiftUI list cannot keep up. Views
must not perform side effects: networking, pasteboard access and URL opening
go through services. Inject services rather than adding business singletons.
Access shared domain logic through the shared Rust module
(`subspace-mobile-core`, exposed through UniFFI). Keep the state architecture
simple until its design is agreed.

## File size

Keep each Swift file below 1,200 non-blank lines and inside its subsystem
folder. `make check` enforces this and requires subsystem guidance files.

## Testing

`Unit` covers feature and service logic on a simulator. `Smoke` launches the
app through the UI test runner. Area ownership is recorded in
`TestPlans/tiers.json`. Add or update a test with every behaviour change; run
`make check`, `make test` and, for launch or presentation changes, `make smoke`.
These targets build the shared core first; use `make lint-checks` for checks
that do not require Cargo or Xcode.

When running parallel worktrees, give each worktree its own simulator via
`SIMULATOR_ID` instead of sharing the default booted simulator. If a UI test
reproduces an already-fixed symptom or ignores newly compiled code, uninstall
`com.example.subspace` (or erase that dedicated simulator) and clear
`DerivedData` before debugging the source.

## Docs

Update the relevant area document in the same commit when behaviour changes.
For UI changes, follow [the screenshot capture guide](docs/capture.md) and
include iPhone and iPad Capn evidence in the pull request. Open and inspect
every rendered PNG and Capn card visually (checking orientation, dark
appearance and layout); dimensions or exit codes alone do not verify an image.
