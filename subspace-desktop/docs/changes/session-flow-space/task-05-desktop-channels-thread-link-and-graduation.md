---
from: delivery.md
status: done
created: "2026-12-17"
approval:
  by: owner
  date: "2026-12-17"
depends-on:
  - task-04-desktop-session-flow-live-wiring.md
work-items: []
---

# Task 05: Channels (IRC) thread link and Session Flow release graduation

## Objective and coverage

Add the **View in Session Flow** action to Channels (IRC) threads, graduate
Session Flow out of `unreleased-spaces` into default release builds
(`default_enabled: false`), and update product contract inventories
(`REQ-10`, `REQ-11`, `REQ-12`).

## Scope and prerequisites

- **Repository & worktree:** `subspace-desktop` worktree `feat/session-flow-space`.
- **Bounded files:**
  - `spaces/irc/src/issues.rs` (declare `Declaration::requests::<OpenSessionFlowThread>()`).
  - `spaces/irc/src/view/inspector/thread.rs` (add **View in Session Flow**
    button in `origin`, shown only when `fleet_id.is_some()` and
    `contracts::navigation_target(crate::ID, MessageKey::request::<OpenSessionFlowThread>(), cx).is_some()`,
    emitting `DashboardEvent::Navigate` with `fleet_id`, `channel`,
    `thread.root_id`, and `back::place(buffer)`).
  - `products/subspace/Cargo.toml`, `products/subspace/src/main.rs`,
    `products/descriptor/Cargo.toml`, `products/descriptor/src/lib.rs`,
    `scripts/product.sh` (graduate `session-flow` into default builds with
    `board("session-flow", false)` and remove from `unreleased-spaces` and
    `UNRELEASED_FEATURES`).
  - `docs/spaces-audit.md` (add `irc requests session-flow@1/open-thread` and
    `session-flow responds session-flow@1/open-thread`).
  - `spaces/irc` tests and `products/subspace/tests/no_backend_build.rs`.

## Work

- [x] Declare `OpenSessionFlowThread` request role in `spaces/irc/src/issues.rs`
      and add the gated **View in Session Flow** button to `origin` in
      `spaces/irc/src/view/inspector/thread.rs`.
- [x] Add Channels tests confirming the button appears on fleet threads when
      Session Flow is registered, emits `DashboardEvent::Navigate` with
      `thread.root_id` and `back::place(buffer)`, and hides when non-fleet or
      when Session Flow is disabled.
- [x] Graduate `session-flow` into default `subspace` release builds with
      `default_enabled: false` in `products/descriptor/src/lib.rs`, remove it
      from `unreleased-spaces` and `scripts/product.sh`, and update
      `docs/spaces-audit.md` and product descriptor tests.
- [x] Verify `no_backend_build` (`api_backend: "none"`) passes with zero API
      traffic from Session Flow.

## Acceptance and verification

- [x] `mise exec -- cargo test -p subspace-irc-board -p subspace-descriptor -p subspace --locked`,
      `cargo test -p subspace --test no_backend_build --locked`,
      `mise run architecture`, `mise run licence-check`, and `mise run quality`
      all exit 0.

## Evidence

- Added `Declaration::requests::<OpenSessionFlowThread>()` in `spaces/irc/src/issues.rs` and gated `irc-thread-session-flow` button in `spaces/irc/src/view/inspector/thread/session_flow.rs` + `thread.rs`.
- Added GPUI tests in `spaces/irc/src/tests/initiatives/thread/session_flow.rs` covering fleet thread navigation + `back::place(buffer)`, hidden state without responder, and hidden state on non-fleet channels.
- Graduated `session-flow` out of `unreleased-spaces` into default builds (`default_enabled: false`) across `products/subspace/{Cargo.toml,src/main.rs}`, `products/descriptor/{Cargo.toml,src/lib.rs}`, `scripts/product.sh`, and `docs/spaces-audit.md`.
- `cargo test -p subspace-irc-board -p subspace-descriptor -p subspace --locked` — 181 `subspace` tests, all `subspace-descriptor` tests, and 920 `subspace-irc-board` tests passed (0 failed).
- `cargo test -p subspace --test no_backend_build --locked` — passed with 0 API requests.
- `cargo clippy -p subspace-irc-board -p subspace-descriptor -p subspace --all-targets -- -D warnings` — 0 warnings, 0 errors.
- `mise run architecture`, `mise run licence-check`, and `mise run quality` (100.0%, 0 findings) all passed.
