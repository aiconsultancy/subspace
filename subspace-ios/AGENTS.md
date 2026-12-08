# iOS app guidance

The app is SwiftUI-first and targets iPhone and iPad on iOS 18 or later. Keep
Swift files within their owning subsystem and below 1,200 lines. Keep secrets,
real service identifiers and signing credentials out of this public project.

| Area | Folder | Rules | Documentation | Tests |
| --- | --- | --- | --- | --- |
| App shell | `Subspace/App` | [AGENTS.md](Subspace/App/AGENTS.md) | [Architecture](docs/architecture.md) | Smoke |
| Shared primitives | `Subspace/Core` | [AGENTS.md](Subspace/Core/AGENTS.md) | [Architecture](docs/architecture.md) | Unit |
| Pairing | `Subspace/Pairing` | [AGENTS.md](Subspace/Pairing/AGENTS.md) | [Architecture](docs/architecture.md) | Unit |
| Network lifecycle | `Subspace/Network` | [AGENTS.md](Subspace/Network/AGENTS.md) | [Architecture](docs/architecture.md) | Unit |
| Issues | `Subspace/Issues` | [AGENTS.md](Subspace/Issues/AGENTS.md) | [Architecture](docs/architecture.md) | Unit |
| Channels | `Subspace/Channels` | [AGENTS.md](Subspace/Channels/AGENTS.md) | [Architecture](docs/architecture.md) | Unit |
| Settings | `Subspace/Settings` | [AGENTS.md](Subspace/Settings/AGENTS.md) | [Architecture](docs/architecture.md) | Unit |

## Architecture

Use SwiftUI for screens and Swift services for device and network capabilities.
Avoid introducing a state-management framework until the architecture decision
in tasks 07/09. Keep the shared Rust core behind the planned UniFFI boundary.

## Testing

`Unit` is the fast simulator test tier; `Smoke` launches the app in the UI
runner. Tier-to-area ownership is recorded in `TestPlans/tiers.json`. Run
`make check` and `make test` before handing off changes.
