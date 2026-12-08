# iOS app guidance

The app targets iPhone and iPad on iOS 18 or later. Keep secrets, real service
identifiers and signing credentials out of this public project.

| Area | Folder | Rules | Documentation | Tests |
| --- | --- | --- | --- | --- |
| App shell | `Subspace/App` | [AGENTS.md](Subspace/App/AGENTS.md) | [Architecture](docs/architecture.md) | Smoke |
| Shared primitives | `Subspace/Core` | [AGENTS.md](Subspace/Core/AGENTS.md) | [Architecture](docs/architecture.md) | Unit |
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
Access the shared Rust core only through the UniFFI module from task 07. The
state architecture decision remains deferred to tasks 07/09.

## File size

Keep each Swift file below 1,200 non-blank lines and inside its subsystem
folder. `make check` enforces this and requires subsystem guidance files.

## Testing

`Unit` covers feature and service logic on a simulator. `Smoke` launches the
app through the UI test runner. Area ownership is recorded in
`TestPlans/tiers.json`. Add or update a test with every behaviour change; run
`make check`, `make test` and, for launch or presentation changes, `make smoke`.

## Docs

Update the relevant area document in the same commit when behaviour changes.
