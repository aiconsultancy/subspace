---
from: delivery.md
status: in-progress
created: "2026-12-08"
approval:
  by: Jack
  date: "2026-12-08"
depends-on:
  - task-01-api-client-split.md
work-items: []
---

# Task 03: Shared Channels state

## Objective and coverage

Shared Channels state. Covers REQ-07, REQ-08, REQ-11.

## Scope and prerequisites

A new crate `subspace-desktop/spaces/irc/crates/core` (`subspace-irc-core`) and `subspace-desktop/spaces/irc`.

## Work

- [ ] Move the GPUI-free modules of `spaces/irc` into the new crate: `state.rs` and `state/*`, `lines.rs`, `markup/**`, `reactions/*`, `thread_status/*`, `editor/{draft,validate}.rs`, `compose/suggest.rs` and `managed/{account,login,plan,servers,source}.rs` and `Endpoint` and `comparable_host`,
  extracted from `initiatives.rs`, which they use, with their tests. `managed/ids.rs` and `managed/device.rs` stay in
  the Space: they use the dashboard's full-text store and preferences.
- [ ] Make what Desktop needs public in the new crate, and change `spaces/irc` to use it. Leave GPUI code where it is.
- [ ] The new crate depends on `subspace-client-irc` and `subspace-api-client` without its `gpui` feature, and on no GPUI, Framework dashboard or Space crate.

## Acceptance and verification

- [x] `cargo check -p subspace-irc-core --target aarch64-apple-ios` succeeds.
- [ ] `make check` and `make test` pass in `subspace-desktop/`, and the moved tests still run.

## Evidence

Slice 1 merged in #217. The crate at `spaces/irc/crates/core` holds `state`,
`thread_status` and `lines`, with their tests, and the mention nick helper
split out of `markup`. It depends only on `subspace-client-irc`, chrono, serde
and serde_json, and builds for `aarch64-apple-ios` and
`aarch64-apple-ios-sim`. `cargo test -p subspace-irc-core -p subspace-irc-board`
passed. Markup, reactions, the editor and managed-network planning follow in
later slices, so the other work items stay open.
