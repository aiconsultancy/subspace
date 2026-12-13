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

`Unit` covers feature and service logic on a simulator. `Smoke` and
`Acceptance` launch the app through the UI test runner. Area ownership is
recorded in `TestPlans/tiers.json`. Add or update a test with every behaviour
change.

| Tier | Command | Where it runs | Blocks a merge |
| --- | --- | --- | --- |
| Layout and documentation | `make lint-checks` | Push hook and `iOS gate` | Yes |
| Mobile core | `make core-test`, `make core-tear` | `iOS gate`, when the core or the Rust it shares changes. The push hook also runs `make core-tear` for a change under `core/` | Yes |
| Build, Unit and launch smoke | `make check`, `make test`, the `LaunchTests` class of the Smoke plan | `iOS gate`, for a change to the app | Yes |
| Smoke and Acceptance | `make smoke`, `make acceptance` | `iOS postsubmit`, on `main` after a merge and nightly | No |
| iPad Acceptance and captures | `make acceptance` on an iPad simulator, `make capture` | `iOS postsubmit`, nightly only | No |
| Device | [Device runbook](../docs/changes/subspace-ios/acceptance-matrix.md#device-only-runbook) | By hand, as each feature goes live | No |

`iOS gate` is the app's presubmit check. It should finish within about ten
minutes, so a slower check belongs in the `iOS postsubmit` workflow. A failed
postsubmit run opens a `red-main` issue; see [Merging](../AGENTS.md#merging).

Before pushing, run `make check` and `make test`. Run `make smoke` as well
only for a change to launch, navigation or a screen that a Smoke test drives.
`make check` and the test targets build the shared core first; use
`make lint-checks` for checks that do not require Cargo or Xcode.

By default, test targets select the newest available iPhone simulator. When
running parallel worktrees, create a dedicated simulator per worktree with
`xcrun simctl create`, pass its UDID in the `SIMULATOR_ID` environment variable
(for example `SIMULATOR_ID=<udid> make test`), and delete the simulator with
`xcrun simctl delete <udid>` once the worktree is finished. If a UI test
reproduces an already-fixed symptom or ignores newly compiled code, uninstall
the app bundle (default `com.example.subspace`, or the overridden
`SUBSPACE_BUNDLE_IDENTIFIER`; or erase that dedicated simulator) and clear
`subspace-ios/DerivedData` before debugging the source.

## Docs

Update the relevant area document in the same commit when behaviour changes.
For UI changes, follow [the screenshot capture guide](docs/capture.md) and
include iPhone and iPad Capn evidence in the pull request. Run the guide's
`doctor` preflight first and follow the `subspace-evidence` skill. The same
cards go on the tracker issue as that pull request's one evidence entry,
updated in place when the head moves, never as attachments or pasted into a
comment. Open and inspect
every rendered PNG and Capn card visually (checking orientation, the requested
appearance (dark by default) and layout); dimensions or exit codes alone do not
verify an image.
