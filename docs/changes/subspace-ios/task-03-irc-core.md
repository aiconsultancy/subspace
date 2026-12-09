---
from: delivery.md
status: ready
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

- [ ] `cargo check -p subspace-irc-core --target aarch64-apple-ios` succeeds.
- [ ] `make check` and `make test` pass in `subspace-desktop/`, and the moved tests still run.

## Evidence

None yet.
