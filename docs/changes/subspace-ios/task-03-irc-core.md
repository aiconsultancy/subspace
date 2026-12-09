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

The Space-owned crate `subspace-desktop/spaces/irc/crates/core`
(`subspace-irc-core`), `subspace-desktop/spaces/irc`, and, for two pure text
helpers, the Framework's `subspace-core`. Refactoring Desktop for reuse is
approved (D-00118-SUB); Desktop's behaviour does not change.

## Work

- [x] Move the GPUI-free modules of `spaces/irc` into the core crate, with
  their tests: `state.rs` and `state/*`, `lines.rs`, `thread_status/*`,
  `Endpoint` and `comparable_host` (from `initiatives.rs`), and
  `managed/{account,env,login,plan,servers,source}.rs`.
- [x] Split `managed/ids.rs` and `managed/device.rs`. The core owns the
  account network id, its reserved prefix and the `RESERVED` message, the
  person digest and owner, the device ID's form and the SASL username. The
  Space keeps where the device ID is stored (preferences) and which stored
  lines search hides (the full-text store).
- [x] Move `editor/{draft,validate,ids}.rs`, the saved network's draft, its
  checks and a new network's id, to the core's `editor`. The forms and
  views stay in the Space.
- [x] Move `markup/**` to the core's `markup`, and the styled runs and their
  link and reference marks to the core's `styled`. A run's mIRC colour is a
  `styled::Colour`, what the colour stands for, not the dashboard's `Tone`;
  the Space maps it to a `Tone` (`style::tone`) and keeps nick tones and
  line views. `safe_url` and `escape_markdown` moved from the dashboard to
  `subspace_core::text`, which the Framework's `client` feature provides;
  the dashboard and the Spaces use them there, and the dashboard no longer
  names them.
- [x] Move what reading reactions needs to the core's `reactions`: the
  reaction book as kept, support, refusals, echoes and the reaction
  choices. The send gate (`reactions/gate.rs`) and agent Stop
  (`reactions/stop.rs`) stay in the Space: they read the fleet roster and
  agent notices.
- [x] `compose/suggest.rs` stays in the Space. It reads the dashboard's
  fleet universe and chat-input completion, and the fleet, tracker and ask
  modules; composition suggestions on iOS are out of scope for the first
  release.
- [x] A kept server login (`managed::login::ServerLogin`) belongs to the
  account of the client that asked for it (`Client::account_key`). Nothing
  is given through a client whose account was superseded, and an answer
  that arrives after an account switch is neither kept nor returned.
- [x] A typed password in a settings draft (`editor::draft::SecretEdit`)
  is the Framework's `Secret`, so formatting a draft never shows it; only
  the saved settings JSON holds it.
- [x] Make what Desktop needs public in the core crate, and change
  `spaces/irc` to use it. GPUI code stays where it is.
- [x] The core crate depends on `subspace-client-irc`, on
  `subspace-api-client` without its `gpui` feature and on the Framework's
  `client` feature only: no GPUI, Framework dashboard or Space crate.

## Acceptance and verification

- [x] `cargo check -p subspace-irc-core --target aarch64-apple-ios` succeeds.
- [x] `make check` and `make test` pass in `subspace-desktop/`, and the moved
  tests still run, in release too (`cargo test --release -p subspace-irc-core`).

## Evidence

Slice 1 merged in #217: `state`, `thread_status`, `lines` and the mention nick
helper. Slice 2 merged in #230: `Endpoint` and `comparable_host`, and the managed
`env`, `account` and `login` checks.

Slice 3, on top of slice 2 (`7353147a3`):

- Tests: `subspace-irc-board` and `subspace-irc-core` ran 1,111 tests (and 4
  ignored) before the moves, split 1,002 and 109. After them they run the
  same 1,111, split 911 and 200. Review fixes added three core tests: a
  login kept for another account, an answer after an account switch, and
  a draft's Debug output (911 and 203). The Framework's `subspace-core` and
  `subspace-dashboard` ran 1,186 unit tests before and after, with the two
  helper tests moved from the dashboard to `subspace-core`.
- `cargo check --locked -p subspace-irc-core --target aarch64-apple-ios`,
  `mise run ios-check`, `mise run architecture` and `mise run quality`
  (Desktop and Framework, 100.0%, no findings) pass, as does
  `cargo test --release -p subspace-irc-core`.
- `make check` passes in `subspace-framework/` and in `subspace-desktop/`.
