---
from: delivery.md
status: ready
created: "2026-12-08"
approval:
  by: Jack
  date: "2026-12-08"
depends-on: []
work-items: []
---

# Task 03: Shared Channels state

## Objective and coverage

Shared Channels state. Covers REQ-07, REQ-08, REQ-11.

## Scope and prerequisites

A new crate `subspace-desktop/clients/irc-core` (`subspace-irc-core`) and `subspace-desktop/spaces/irc`.

## Work

- [ ] Move the GPUI-free modules of `spaces/irc` into the new crate: `state.rs` and `state/*`, `lines.rs`, `markup/**`, `reactions/*`, `thread_status/*`, `editor/{draft,validate}.rs`, `compose/suggest.rs` and `managed/{account,ids,login,plan,servers,source}.rs`, with their tests.
- [ ] Make what Desktop needs public in the new crate, and change `spaces/irc` to use it. Leave GPUI code where it is.
- [ ] The new crate depends on `subspace-client-irc` and no GPUI, Framework dashboard or desktop crate.

## Acceptance and verification

- [ ] `cargo check -p subspace-irc-core --target aarch64-apple-ios` succeeds.
- [ ] `make check` and `make test` pass in `subspace-desktop/`, and the moved tests still run.

## Evidence

None yet.
