---
from: delivery.md
status: partial
created: "2026-12-10"
approval:
  by: Jack
  date: "2026-12-10"
depends-on:
  - task-01-stargate-tear-adoption.md
work-items: []
---

# Task 03: Adopt Tear in iOS Rust core

## Objective and coverage

Adopt Tear in `subspace-ios/core` (`subspace-mobile-core`, `publish = false`)
with exact git-SHA `[dev-dependencies]`, a pinned `tear` CLI in
`subspace-ios/mise.toml`, a `make core-tear` target wired into
`.github/workflows/ios.yml`, and two Rust `tear-host` model tests covering the
Channels delivery pump/lock ordering and the device client / managed IRC login
cache.

## Scope and prerequisites

Repository: `aiconsultancy/subspace`, folders `subspace-ios/` and
`.github/workflows/ios.yml` (read-only audit verification from
`subspace-desktop/mise.toml`).
Requires task 01 to have validated Tear's workflow and replay behaviour.

## Work

- [x] Add `tear-host` and `tear-pbt` to `[dev-dependencies]` only in
      `subspace-ios/core/Cargo.toml`, pinned to an exact 40-character git
      commit `rev` of `https://github.com/anomalyco/tear`, and update
      `subspace-ios/core/Cargo.lock`.
- [x] Pin the `tear` CLI in `subspace-ios/mise.toml` (preferred: prebuilt
      GitHub Release archive with per-platform SHA-256 checksums once Tear cuts
      `v0.3.1+`; fallback: `"npm:@anomaly/tear" = "0.3.0"` or pinned
      `cargo install --locked --git ... --rev ... tear-cli`).
      Landed in `subspace-ios/Makefile` instead: `TEAR_REV` installs the CLI
      into `core/target/tear-<rev>`, because the mise npm and cargo backends
      could not pin the git rev. `mise.toml` is unchanged.
- [x] Copy Tear's agent skill into `subspace-ios/.agents/skills/tear/SKILL.md`
      (subject to maintainer decision 5).
- [x] Add a `core-tear` target to `subspace-ios/Makefile` that compiles both
      `[[example]]` host binaries (`cargo build --locked --manifest-path
      core/Cargo.toml --example tear_channels --example tear_device_login`) and
      runs `tear test --host <binary> --fixed --seed 1 --runs 50 --max-steps 20`
      for each.
- [ ] Wire `make core-tear` into `.github/workflows/ios.yml` so every PR
      touching `subspace-ios/` or its shared Rust dependencies runs the fast
      seeded models.
      **Not done as written:** no PR CI job was added (maintainer decision).
      `core-tear` runs in `scripts/check-push.py` for `subspace-ios/core`
      changes and in `.github/workflows/ios-tear-nightly.yml`; `ios.yml` does
      not run it.
- [x] Write **Model 1 (`subspace-ios/core/examples/tear_channels.rs`)** using
      `tear_host::Host`, `Test`, and `parallel_round` against `ChannelsClient`
      (`subspace-ios/core/src/channels.rs`) and `IrcState`
      (`subspace-irc-core/src/state.rs`) with an in-process or loopback mock
      IRC server:
      - Actions (including concurrent rounds): `configure_networks` (add,
        reconfigure, remove), `set_observer` (attach, replace, clear),
        `send_message`, `mark_read`, `load_history`, inject incoming lines and
        disconnect/status events, and `shutdown`.
      - Invariants: no deadlock across concurrent calls and pump ticks;
        `mark_read` and `load_history` never mutate `model.irc_state` when
        `shutdown` stops the runtime (explicitly testing the lock-drop window
        between `model` and `send_command`); every `send_message` settles to
        `Sent`, `Failed` or `Uncertain` with zero leaked entries in
        `pending_sends` after disconnect, reconfigure or shutdown; observer
        snapshots arrive in monotonic order; history paging anchors stay
        consistent with buffer entries and never exceed `HISTORY_MAX`.
      - Planted bug (`bug: "drop-pending-on-reconfigure"` or
        `"skip-running-check-on-load-history"`): switchable via `ctx.bug`.
- [x] Write **Model 2 (`subspace-ios/core/examples/tear_device_login.rs`)**
      driving `IssuesClient` (`subspace-ios/core/src/services.rs`) and
      `ServerLogin` (`subspace-irc-core/src/managed/login.rs`) against a local
      loopback HTTP fixture with controlled responses:
      **Partly done:** the model drives `ServerLogin` through a device client.
      `IssuesClient` is private to the crate and is not driven, and cancellation
      is not modelled. The planted bug is `keep-login-on-forget`, because a
      revoke needs a renewal that the real 10-second minimum interval blocks.
      - Actions (concurrent rounds): `irc_credential` with fresh or cancelled
        `Cancellation`, `forget_irc_login`, `retry_irc_login`, server returning
        valid credential, already-expired credential, transient 503/network
        failure, or `device-revoked` problem document.
      - Invariants: a `device-revoked` reply clears any kept login and returns
        `ServiceError::DeviceRevoked` instead of serving a stale cached login;
        a transient failure keeps serving an unexpired cached login; a
        cancelled call never wedges `asking = true` or corrupts subsequent
        calls; secret passwords never appear in `Debug` or error strings.
      - Planted bug (`bug: "keep-login-on-revoke"`): switchable via `ctx.bug`.
- [x] Prove both models catch their planted bugs, shrink them, and replay
      identically with `--replay <token> --twice`.
- [x] Verify `make core` (`scripts/build-core.sh`) produces
      `SubspaceCore.xcframework` with zero Tear crates in the release staticlib
      dependency graph (`cargo tree --manifest-path core/Cargo.toml --edges
      normal --target aarch64-apple-ios`).

## Acceptance and verification

- [x] Both `tear_channels` and `tear_device_login` fail with exit code `1`
      under `--plant-bug`, replay identically under `--replay <token> --twice`,
      and pass with exit code `0` under `--fixed`.
- [x] `make check`, `make core-tear` and `make test` pass in `subspace-ios/`.
- [x] `cargo tree --manifest-path subspace-ios/core/Cargo.toml --edges normal`
      contains no `tear-*` crate.
- [x] `python3 scripts/sync-lockfiles.py --check` passes at repository root.
- [x] `mise run audit` in `subspace-desktop/` passes `cargo deny check
      advisories` on `../subspace-ios/core/Cargo.toml` with zero new ignores.
- [x] Thermo-nuclear review and both independent model reviews (GPT-6.2 Sol and
      Claude Opus 5.5) recorded and clear before merge.

## Evidence

- PR: #269 (squash commit `4c11c7e53a65e6a8fb623c0d0696b5f5ae74cbe6`).
  Dev-dependencies, `make core-tear` (`373c1bc3f`), the skill (`d0f753c7d`),
  both models (`d6e9b0fe5`, `287b5ca04`, `d154d4ee6`, `d4d88fde5`), the
  pre-push route (`cfe9d71e4`) and the nightly workflow (`516ca9804`,
  `7711fa256`).
- Gaps recorded in PR #269: no `ios.yml` job; `IssuesClient` and cancellation
  are not modelled; the CLI pin lives in the Makefile, not `mise.toml`.
- A later fix (`ba3e60267`, PR #278) corrected the Channels host build against
  the boolean SASL flag.
