---
from: delivery.md
status: completed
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

- [ ] Add `tear-host` and `tear-pbt` to `[dev-dependencies]` only in
      `subspace-ios/core/Cargo.toml`, pinned to an exact 40-character git
      commit `rev` of `https://github.com/anomalyco/tear`, and update
      `subspace-ios/core/Cargo.lock`.
- [ ] Pin the `tear` CLI in `subspace-ios/mise.toml` (preferred: prebuilt
      GitHub Release archive with per-platform SHA-256 checksums once Tear cuts
      `v0.3.1+`; fallback: `"npm:@anomaly/tear" = "0.3.0"` or pinned
      `cargo install --locked --git ... --rev ... tear-cli`).
- [ ] Copy Tear's agent skill into `subspace-ios/.agents/skills/tear/SKILL.md`
      (subject to maintainer decision 5).
- [ ] Add a `core-tear` target to `subspace-ios/Makefile` that compiles both
      `[[example]]` host binaries (`cargo build --locked --manifest-path
      core/Cargo.toml --example tear_channels --example tear_device_login`) and
      runs `tear test --host <binary> --fixed --seed 1 --runs 50 --max-steps 20`
      for each.
- [ ] Wire `make core-tear` into `.github/workflows/ios.yml` so every PR
      touching `subspace-ios/` or its shared Rust dependencies runs the fast
      seeded models.
- [ ] Write **Model 1 (`subspace-ios/core/examples/tear_channels.rs`)** using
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
- [ ] Write **Model 2 (`subspace-ios/core/examples/tear_device_login.rs`)**
      driving `IssuesClient` (`subspace-ios/core/src/services.rs`) and
      `ServerLogin` (`subspace-irc-core/src/managed/login.rs`) against a local
      loopback HTTP fixture with controlled responses:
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
- [ ] Prove both models catch their planted bugs, shrink them, and replay
      identically with `--replay <token> --twice`.
- [ ] Verify `make core` (`scripts/build-core.sh`) produces
      `SubspaceCore.xcframework` with zero Tear crates in the release staticlib
      dependency graph (`cargo tree --manifest-path core/Cargo.toml --edges
      normal --target aarch64-apple-ios`).

## Acceptance and verification

- [ ] Both `tear_channels` and `tear_device_login` fail with exit code `1`
      under `--plant-bug`, replay identically under `--replay <token> --twice`,
      and pass with exit code `0` under `--fixed`.
- [ ] `make check`, `make core-tear` and `make test` pass in `subspace-ios/`.
- [ ] `cargo tree --manifest-path subspace-ios/core/Cargo.toml --edges normal`
      contains no `tear-*` crate.
- [ ] `python3 scripts/sync-lockfiles.py --check` passes at repository root.
- [ ] `mise run audit` in `subspace-desktop/` passes `cargo deny check
      advisories` on `../subspace-ios/core/Cargo.toml` with zero new ignores.
- [ ] Thermo-nuclear review and both independent model reviews (GPT-6.2 Sol and
      Claude Opus 5.5) recorded and clear before merge.

## Evidence

None yet.
