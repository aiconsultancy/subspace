---
from: delivery.md
status: completed
created: "2026-12-10"
approval:
  by: Jack
  date: "2026-12-10"
depends-on:
  - task-03-ios-core-channels-and-login-models.md
work-items: []
---

# Task 04: Adopt Tear in Subspace Desktop

## Objective and coverage

Adopt Tear in `subspace-desktop` (`publish = false`) inside its UI-free Rust
crates (`clients/subspace-api`, `spaces/issues/crates/core`,
`spaces/irc/crates/core`), respecting `check-architecture.py`, `cargo-about`,
`cargo-shear`, `cargo-deny` and `rustqual-baseline.json`, with two model tests
covering Hub list / `load_more` paging and the shared IRC `ServerLogin` cache.

## Scope and prerequisites

Repository: `aiconsultancy/subspace`, folder `subspace-desktop/` (and
`scripts/check-push.py` if pre-push wiring is enabled).
Requires task 03 to have validated the pinned Rust `tear-host` crate and `tear`
CLI installation path.

## Work

- [x] Add `tear-host` and `tear-pbt` to `[workspace.dependencies]` in
      `subspace-desktop/Cargo.toml` pinned to the same exact 40-character git
      commit `rev` used in task 03. Reference them **only** under
      `[dev-dependencies]` of the owning UI-free crates (`spaces/issues/crates/core/Cargo.toml`,
      `spaces/irc/crates/core/Cargo.toml`, and `clients/subspace-api/Cargo.toml`
      only if needed). Update `subspace-desktop/Cargo.lock`.
- [x] Pin the `tear` CLI in `subspace-desktop/mise.toml` using the same
      checksum-verified mechanism selected in task 03.
- [x] Copy Tear's agent skill into `subspace-desktop/.agents/skills/tear/SKILL.md`
      (subject to maintainer decision 5).
- [x] Add a `tear` task to `subspace-desktop/mise.toml` (and document it in
      `subspace-desktop/Makefile` if custom targets are listed) that builds the
      `[[example]]` host binaries and runs
      `tear test --host <binary> --fixed --seed 1 --runs 50 --max-steps 20`.
- [x] Keep all example host functions compliant with `subspace-desktop`'s
      `rustqual` rules: IOSP separation, under 60 lines per function, cognitive
      complexity under 15, at most 5 parameters, and zero regressions against
      `subspace-desktop/rustqual-baseline.json`.
- [x] Write **Model 1 (`subspace-desktop/spaces/issues/crates/core/examples/tear_hub_listing.rs`)**
      driving `Listing` (`spaces/issues/crates/core/src/listing.rs`) coupled
      with `Hub` (`clients/subspace-api/src/hub.rs`, `hub/state.rs`) against an
      in-process loopback HTTP fixture:
      - Actions: `activate(query)` (same query, different query, stale query),
        `reload(query)`, `clear_project_scope`, `read_first_page`, `read_more`,
        `Hub::load_more` returning `Queued`/`Later`/`Nothing`, `refuse_page`,
        out-of-order or delayed HTTP responses, transient network failure vs
        fatal failure, and `apply_snapshot`.
      - Invariants: a `Show more` (`read_more`) requested during a reload or
        declined with `PageRequest::Later` is retried once the same-scope list
        settles (`deferred_more`) and cleared if scope changes; a declined
        first page with `retry = true` remains readable on the next snapshot;
        `Hub::load_more` never pages a replaced list installation; `Failure::Offline`
        keeps rows while every other failure clears them; no group stays stuck
        in `More::Loading` after the hub becomes idle.
      - Planted bug (`bug: "drop-refused-deferred-more"` or
        `"page-stale-list-id"`): switchable via `ctx.bug` (mirroring the real
        PR #265 regression).
- [x] Write **Model 2 (`subspace-desktop/spaces/irc/crates/core/examples/tear_server_login.rs`)**
      driving `ServerLogin` (`spaces/irc/crates/core/src/managed/login.rs`)
      directly with `tear_host::parallel_round` and an injectable clock/fetch
      seam (or deterministic `Held` + `ServerLogin::ask_with` driver):
      - Actions (concurrent rounds): `ask` for account A or B, account switch
        mid-fetch (`current()` flips to `false`), `forget`, `retry_now`, clock
        advance across `RENEW_BEFORE`, `MIN_INTERVAL` and exponential backoff,
        API answers returning valid login, zero-lifetime login, `Error::DeviceRevoked`,
        or `Error::Network`.
      - Invariants: a login fetched for account A is never returned to account
        B or after account A is superseded; `Error::DeviceRevoked` always
        clears `kept` and returns `Unavailable::Api(Error::DeviceRevoked)`;
        `asking` returns to `false` after every completed or superseded fetch;
        requests respect `MIN_INTERVAL` and exponential backoff up to
        `RETRY_MAX` unless `retry_now` clears `retry_at`.
      - Planted bug (`bug: "return-superseded-login"` or
        `"ignore-min-interval"`): switchable via `ctx.bug`.
- [x] Prove both models catch their planted bugs, shrink them, and replay
      identically with `--replay <token> --twice`.
- [x] Confirm `subspace-desktop/scripts/check-licences.sh` (`cargo-about`)
      passes unchanged because `about.toml` sets `ignore-dev-dependencies =
      true` and accepts `MIT`.

## Acceptance and verification

- [x] Both `tear_hub_listing` and `tear_server_login` fail with exit code `1`
      under `--plant-bug`, replay identically under `--replay <token> --twice`,
      and pass with exit code `0` under `--fixed`.
- [x] Inside `subspace-desktop/`: `make check` (including `architecture`,
      `licence-check`, `cargo-shear`, `clippy --all-targets`, `ios-check`,
      `test`), `make quality` (no baseline drop, zero new `rustqual . --findings`
      in touched files), `make audit` (`cargo deny` with zero new ignores) and
      `mise run tear` all pass.
- [x] `python3 scripts/sync-lockfiles.py --check` passes at repository root.
- [x] `cargo tree --manifest-path subspace-desktop/Cargo.toml -p subspace --edges normal`
      contains no `tear-*` crate.
- [x] Thermo-nuclear review and both independent model reviews (GPT-6.2 Sol and
      Claude Opus 5.5) recorded and clear before merge.

## Evidence

- PR: #275 (squash commit `1b884f22399b3de56c377a063c2c2fe0a8b7167e`).
  Dependencies, `mise run tear` (`e444d573f`), both models
  (`01a5df0af`, `e1ecec492`), docs (`901e1d9e9`) and the nightly desktop job
  (`e444d573f`).
- Planted-bug tokens, shrink sizes and replay evidence are recorded in
  `subspace-desktop/docs/changes/tear-desktop-models/README.md`; the tokens also
  pass under `--replay --twice`.
