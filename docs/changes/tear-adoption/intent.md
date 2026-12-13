---
status: approved
author: Jack (owner), drafted by Gemini 4 Neon (agent)
created: "2026-12-10"
approval:
  by: Jack
  date: "2026-12-10"
work-items: []
---

# Intent: Adopt Tear for deterministic model and property testing

## Problem and reason to act

Recent work across Subspace and Stargate has exposed a recurring class of bugs:
state-machine and concurrency races that ordinary example-based unit tests miss
until a review or live run trips over them.

- In `subspace-desktop`, PR #265 (`387bc66c8`, `a4516b82b`, `94dc76958`) fixed
  lost `Show more` pagination requests declined by the hub during a reload and
  replaced-list paging races across `clients/subspace-api/src/hub.rs` and
  `spaces/issues/crates/core/src/listing.rs`.
- In `subspace-ios/core`, commits `a60b95b18`, `1d52dad49` and `a7c87c79d`
  fixed Channels pump startup, typing expiry and runtime checks around
  `mark_read` and `load_history` in `subspace-ios/core/src/channels.rs`.
  Reading that file still shows a race window: `mark_read` and `load_history`
  mutate `model.irc_state` and drop the model lock before calling
  `send_command`, so a concurrent `shutdown` can leave the model mutated after
  the command fails.
- Across `subspace-desktop` and `subspace-ios/core`, commits `540cfda11`,
  `48898d94f` and `2aceaeb4f` fixed managed IRC login caching around device
  revocation and lock contention in
  `spaces/irc/crates/core/src/managed/login.rs`.
- In `subspace-api`, device pairing redemption, single-use `jti` token claims,
  cascading device revocation and issue mutations run shared policy logic over
  both PostgreSQL and SQLite, where lock ordering and concurrent retries are
  hard to cover by hand.
- In `stargate`, core safety guarantees depend on interleaving durability and
  retries: accepted Slack requests must persist before ACK, delivery retries
  must never rerun agent tools, and per-conversation session isolation and
  follow-up steering (`writing`/`uncertain`) must survive restarts and
  compaction holds.

Hand-written regression tests only verify the exact interleaving someone already
thought of. [Tear](https://github.com/anomalyco/tear) (MIT) drives real
application code through seeded, concurrent action sequences, checks invariants
after every step, shrinks failures to minimal step lists, and emits `tpbt1_`
replay tokens. It also provides a shared Rust property-based testing engine
with adapters for `bun test`, `cargo test`, Vitest, Swift Testing and XCTest.

This change record plans where to adopt Tear now, where to wait, and where to
skip it across both repositories, before adding any dependency or test code.

## Affected users and systems

- **Subspace monorepo (`aiconsultancy/subspace`):**
  - `subspace-api/` (Bun 1.4.4, TypeScript, Effect 4.1.4, PostgreSQL and SQLite).
  - `subspace-ios/core/` (Rust 1.100.0 UniFFI core, `publish = false`,
    independent Cargo workspace) and `subspace-ios/Subspace/` (Swift 6.0,
    SwiftUI, Tuist 4.219.0).
  - `subspace-desktop/` (Rust 1.100.0, GPUI, `publish = false`, workspace with
    UI-free client and Space core crates).
  - `subspace-framework/` (Rust 1.100.0, published on crates.io as `0.18.0`).
  - `subspace-web/` (React 19, Vite 8, Node 26.5.0, pnpm 11.29.0, Vitest 5).
  - `subspace-installer/`, `subspace-irc/` and `tools/capn/` (Bash, Python and
    Docker).
- **Stargate (`aiconsultancy/stargate`):** Bun 1.4.4, TypeScript, Effect 4.1.0,
  `bun:sqlite`, strict Oxlint/Oxfmt/tsrs, architecture baseline and self-update
  test environment.

## Desired outcome and success measures

- Each project in both repositories gets an explicit decision (**adopt**,
  **adopt later** or **do not adopt**) backed by toolchain, dependency-policy
  and maturity evidence.
- Every project marked **adopt** adds Tear as a dev-only dependency with an
  exact pin, installs Tear's agent skill (`skills/tear/SKILL.md`), exposes a
  `make` or `mise` target, wires fast deterministic runs into CI, and lands one
  or two real model tests aimed at proven state or concurrency risk areas.
- Every model test is demonstrated to catch a planted bug (`--plant-bug`),
  shrink it, replay it identically twice (`--replay <token> --twice`), and pass
  with the bug removed (`--fixed`).
- No production binary, iOS XCFramework, published crates.io package, or runtime
  dependency tree pulls in Tear.

## Constraints and exclusions

- **Research and planning only in this branch.** No dependencies, lockfiles,
  workflows or tests change until the maintainer approves this plan.
- **Minimal dependencies and strict policy gates.**
  - Stargate bans `zod` (`no-restricted-imports`), pins Effect 4 to the
    OpenCode SDK, enforces `tests/architecture-baseline.json`, runs `tsrs`,
    type-aware Oxlint (`anti-slop/require-readable-spacing`) and Oxfmt, and
    forbids paid provider calls.
  - Subspace Desktop and Framework enforce `cargo-shear`, `cargo clippy -D
    warnings`, `cargo deny check advisories` (`unsound = "all"`),
    `rustqual-baseline.json` (IOSP, functions under 60 lines, cognitive
    complexity under 15), `check-architecture.py` and `sync-lockfiles.py`.
  - Subspace Framework packages and verifies every crate for crates.io, which
    rejects git dependencies.
  - Subspace iOS enforces `check-layout.py` under `Subspace/`, builds via Tuist
    and Xcode 26.6, and checks `subspace-ios/core` with `cargo deny` and
    `sync-lockfiles.py`.
- **Keep Tear isolated to dev and test targets.** Model tests must drive real
  local stores (SQLite, loopback HTTP fixtures, fake transport ports) with zero
  network egress or paid API calls.
- **Single plan location.** Stargate lives in its own repository and gets its
  own PR-sized task (`task-01`), while the cross-repo adoption plan stays here.

## Evidence and open questions

### Upstream Tear maturity assessment (checked 10 December 2026)

Tear is promising, well-engineered and clean in its dependency graph, but it is
brand-new in public and explicitly unstable at `0.x`:

- **Repository and licence:** `anomalyco/tear`, MIT licence (switched from
  dual/internal in PR #6 at `0ec1fd441f5b0ab795ccaf195c20804da3d31a1a` on
  10 December 2026). Public repository created 10 December 2026 with 7 commits
  in public history, 523 stars, 11 forks and 3 open issues.
- **Releases and tags:** Zero GitHub Releases and zero git tags exist as of
  10 December 2026. The npm package `@anomaly/tear` has published versions
  `0.0.0` (1 Dec), `0.1.0` (2 Dec), `0.2.0` (4 Dec) and `0.3.0` (7 Dec,
  licensed `MIT OR Apache-2.0`). `dev` currently bumps `npm/tear/package.json`
  to `0.3.1` (licensed `MIT`), not yet dispatched through `.github/workflows/release.yml`.
  None of `tear-host`, `tear-pbt` or `tear-cli` are on crates.io (HTTP 404),
  and `tear-host/Cargo.toml` sets `publish = false`.
- **API stability:** `PRINCIPLES.md` rule 17 states explicitly: "Change APIs
  directly without compatibility shims, regenerate fixtures in the same
  commit." The host protocol is already on v4. Its own CI runs only TypeScript
  hosts and Rust clippy; the full suite runs locally before merge.
- **Dependency hygiene:** This is Tear's strongest operational property.
  `@anomaly/tear` has **zero** runtime `dependencies`, no `postinstall`
  scripts, platform-specific CLI binaries in `optionalDependencies`, and
  optional `peerDependencies` including `effect: "^4.0.0"` (matching Stargate's
  `4.1.0` and `subspace-api`'s `4.1.4`). It does not depend on Zod. On Rust,
  `tear-host`, `tear-protocol`, `tear-pbt` and `tear-pbt-core` depend only on
  `serde`, `serde_json` and `libc` (Unix). On Swift, `TearHost` depends only on
  a tiny C stdio shim (`CTearHostStdio`), while `TearPBT` links a checked-in
  binary `TearPBTCore.xcframework` / `.artifactbundle`.
- **Runner support and limits:**
  - TypeScript PBT: `bun test`, Vitest, Jest, `node:test`.
  - TypeScript MBT: `tear test` driving `*.tear.ts`, `*.system.ts`,
    `*.tear.tsx` (requires Bun on `PATH`, even in Node projects). `tear export`
    and `tear pin` compile `tpbt1_` tokens into standalone `bun test`, Vitest
    or Jest regressions.
  - Rust PBT: `cargo test` (`#[tear_pbt::test]`). Rust MBT: `tear test --host`
    driving a `tear_host::serve_tests` binary. `tear export` does not support
    Rust or Swift hosts yet; they replay via `tear test --replay` or native
    unit tests.
  - Swift PBT: Swift Testing and XCTest (Swift 6.0+, macOS 15+, iOS 18+). Swift
    MBT: `tear test --host` driving a macOS SwiftPM executable using `TearHost`.
  - Native host threads are not scheduled by Tear unless the host exposes a
    scheduler (`EffectHostScheduler` or `tear_host::StepScheduler`); concurrent
    rounds (`round` / `parallel_round`) overlap calls on scoped threads or
    Promise batches.

### Open decisions for the maintainer

1. **Approve the phased rollout:** Start with TypeScript pilots in `stargate`
   and `subspace-api` before adding git-pinned Rust dependencies to
   `subspace-ios/core` and `subspace-desktop`.
2. **npm version timing:** Start immediately on exact `@anomaly/tear@0.3.0`
   (live on npm, `MIT OR Apache-2.0`) or wait for `@anomaly/tear@0.3.1` (which
   also tags `v0.3.1` and publishes GitHub Release CLI binaries with
   `SHA256SUMS` for Rust/Swift `mise.toml` pinning).
3. **API CI workflow:** `subspace-api` currently runs checks only in the
   pre-push hook (`scripts/check-push.py`), with no GitHub Actions workflow.
   Confirm whether task 02 should add `.github/workflows/api.yml` for PRs or
   keep `subspace-api` in pre-push plus the scheduled nightly workflow.
4. **Desktop PR CI vs pre-push:** `subspace-desktop` likewise has no PR CI
   workflow today. Confirm whether task 04 runs `mise run tear` via pre-push
   and nightly Ubuntu CI only, or also adds a lightweight Linux PR workflow for
   the UI-free Rust crates (`subspace-api-client`, `subspace-issues-core`,
   `subspace-irc-core`).
5. **Agent skill placement in `subspace`:** Confirm whether Tear's `SKILL.md`
   lives per adopting project (`subspace-api/.agents/skills/tear/SKILL.md`,
   `subspace-desktop/.agents/skills/tear/SKILL.md`,
   `subspace-ios/.agents/skills/tear/SKILL.md`, matching `prek.toml`'s
   `(^|/)\.agents/skills/` exclusion) or in one root folder.
6. **Nightly failure reporting:** Confirm whether nightly Tear failures should
   only fail the scheduled workflow with an uploaded `--record` trace and job
   summary, or also open/update a tracking GitHub issue (like Stargate's
   `red-main` pattern).

## Approval

Approved by Jack on 2026-12-10 with all defaults.
