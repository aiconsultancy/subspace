---
from: delivery.md
status: in-progress
created: "2026-12-08"
approval:
  by: Jack
  date: "2026-12-08"
depends-on: []
work-items: []
---

# Task 01: Split GPUI from the API client

## Objective and coverage

Split GPUI from the API client. Covers REQ-11.

## Scope and prerequisites

`subspace-desktop/clients/subspace-api`, `subspace-framework` (facade `Cargo.toml`, `src/lib.rs`, `services/core/Cargo.toml`), the desktop workspace `Cargo.toml` and lockfiles.

## Work

- [x] Add a non-default `gpui` feature to `subspace-api-client` that owns `gpui-kit`, the initiative catalogue, document previews, `Hub::reconnect_when_account_ready` and starting or stopping the search cache.
- [x] Add a Framework `client` feature (core, contracts, account, search, web, agent-tools) that `space` includes, and depend on it from the API client without default features.
- [x] Split `use_native_account` into a GPUI-free `use_native_account_credentials` and a GPUI wrapper with the current signature.
- [x] Enable `apple-native-keyring-store`'s `protected` feature on iOS in `subspace-core`.
- [x] Give `uuid` its own `serde` feature in the API client.

## Acceptance and verification

- [ ] `cargo check -p subspace-api-client --no-default-features --target aarch64-apple-ios` and `--target aarch64-apple-ios-sim` succeed with `IPHONEOS_DEPLOYMENT_TARGET=18.0`.
- [ ] `make check` and `make test` pass in `subspace-framework/` and `subspace-desktop/`, and Desktop behaves as before.

## Evidence

Merged in #219. `cargo test --locked -p subspace-api-client` passed, with 516
unit tests and the integration suites (PR body). Clippy with `-D warnings`
passed with `gpui` on and off (PR body). The `ios-check` tasks in the
Framework and in Desktop check the device target only, without
`--no-default-features`, so the acceptance check for the simulator and for
`--no-default-features` is not recorded and stays unticked. Not verified: a
keychain round trip from a signed app on a device.
