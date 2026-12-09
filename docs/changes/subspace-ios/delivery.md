---
from: spec.md
status: approved
created: "2026-12-08"
approval:
  by: Jack
  date: "2026-12-08"
work-items:
  - provider: subspace
    project: SUB
    id: SUB-75
    last-verified: "2026-12-08"
---

# Delivery: Subspace on iPhone and iPad, first release

## Outcome and scope

A member pairs an iPhone or iPad from Desktop and uses fleet channels and
issues on it over the embedded or an existing private network. Covers REQ-01
to REQ-12. Exclusions are those in the specification.

## Implementation approach

The work lands as a series of pull requests, each leaving `main` working.

1. **Shared Rust first.** Separate GPUI from logic in the desktop crates the
   app needs, and move Desktop onto the separated crates so both use one
   implementation (REQ-11):
   - `subspace-api-client` gains a `gpui` feature for its GPUI parts, and the
     Framework gains a `client` feature without the dashboard. The Apple
     keyring store gets its `protected` feature on iOS.
   - A new UI-free crate holds the Channels state, markup, reactions and
     managed-network planning that `spaces/irc` keeps today. Desktop's
     Channels hub uses it.
   - A new UI-free crate holds the issue models, filters, listing and
     Markdown rewriting from `spaces/issues`. Desktop's Issues Space uses it.
   - The pairing link of REQ-02 is encoded and parsed in shared Rust, with
     tests, so Desktop and the app agree on it.
   - The IRC and API clients accept a SOCKS5 route for each connection or
     client, as well as today's HTTP CONNECT proxy. A connection the app
     opens itself is deferred: the embedded node offers SOCKS5.
2. **Desktop pairing.** Desktop's Pair a phone or tablet screen (REQ-01) uses
   the shared link encoder and a QR code crate.
3. **Mobile core.** A `subspace-mobile-core` crate exposes the shared Rust to
   Swift through UniFFI. A script builds it as an XCFramework for device and
   simulator.
4. **The app.** `subspace-ios/` follows the structure of the OpenCode iOS
   client: a Tuist `Project.swift` that generates the Xcode project, one
   folder per subsystem with its own `AGENTS.md`, area docs under `docs/`,
   test plans by tier, and repository scripts that check the layout and
   docs. Swift owns networking lifecycle, Keychain, Secure Enclave, camera,
   links and TailscaleKit. SwiftUI owns screens; UIKit owns long lists where
   SwiftUI cannot keep up.

## Acceptance criteria

- [ ] Acceptance examples A-01 to A-19 pass on a physical iPhone and iPad.
- [ ] Desktop's checks (`make check`, `make quality`) and the Framework's
      pass after every shared Rust change (A-13).
- [ ] `subspace-ios` builds and its unit tests pass in CI on every pull
      request that touches it.

## Verification

- Rust: `make check` and `make test` in `subspace-framework/` and
  `subspace-desktop/`; `cargo check --target aarch64-apple-ios` and
  `aarch64-apple-ios-sim` for the shared crates with
  `IPHONEOS_DEPLOYMENT_TARGET=18.0`.
- App: the `subspace-ios` scripts' unit test plan on the simulator, and the
  layout and doc checks.
- Devices: A-01 to A-19 by hand, with a test deployment and Headscale.

## Dependencies, risks, and release conditions

- Embedded pairing and the embedded network (task 10) wait for open
  question 7 in the specification. Task 09 pairs with sign-in invites only.
- Follow-up, not part of these tasks: the local demo installer
  (`subspace-installer/vm/local-demo-network.sh` and
  `subspace-installer/lib/runtime.py`) must issue the API and IRC
  certificates from one private root, as D-00120-SUB requires for a link's
  `ca`. The installer is not changed here.
- libtailscale has unfinished App Store packaging upstream; the app builds
  its own framework from a pinned commit and audits its privacy manifest.
- `keyring` has no usable default store on iOS at run time; the app keeps its
  secrets in the Keychain through Swift.
- Every code-changing pull request needs the thermo-nuclear review and the
  two model reviews in the root `AGENTS.md` before it merges.

## Tasks

| Task | Covers | Depends on |
| --- | --- | --- |
| [01 Split GPUI from the API client](task-01-api-client-split.md) | REQ-11 | |
| [02 Pairing link and contract](task-02-pairing-link.md) | REQ-02, REQ-03 (contract text) | |
| [03 Shared Channels state](task-03-irc-core.md) | REQ-07, REQ-08, REQ-11 | 01 |
| [04 Shared issue logic](task-04-issues-core.md) | REQ-06, REQ-11 | 01 |
| [05 Scaffold the app](task-05-ios-scaffold.md) | REQ-10 | |
| [06 Desktop Pair a phone or tablet](task-06-desktop-pair-phone.md) | REQ-01 | 02, 15 |
| [07 Mobile core and XCFramework](task-07-mobile-core.md) | REQ-11 | 01, 02, 03, 04 |
| [08 SOCKS5 routes for the clients](task-08-client-proxies.md) | REQ-05 | 01 |
| [09 Pair the app with a sign-in invite](task-09-ios-pairing.md) | REQ-04 steps 2 to 5, REQ-09 except leaving the tailnet, REQ-12 | 05, 07, 15 |
| [10 Network modes, TailscaleKit and embedded pairing](task-10-ios-network.md) | REQ-04 step 1, REQ-05, REQ-09 leaving the tailnet | 08, 09 |
| [11 Issues in the app](task-11-ios-issues.md) | REQ-06 | 07, 09 |
| [12 Channels in the app](task-12-ios-channels.md) | REQ-07, REQ-08 | 07, 09 |
| [13 iPad layout and shortcuts](task-13-ipad.md) | REQ-10 | 11, 12 |
| [14 Device acceptance](task-14-device-acceptance.md) | All | 06, 10, 11, 12, 13 |
| [15 API changes for phone pairing](task-15-api-pairing.md) | REQ-03 (cancellation, redeemed device, revocation problem) | |
