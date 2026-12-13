---
from: intent.md
status: approved
created: "2026-12-10"
approval:
  by: Jack
  date: "2026-12-10"
work-items: []
---

# Delivery: Adopt Tear across Subspace and Stargate

## Outcome and scope

Adopt Tear selectively where stateful concurrency bugs already happen and
dependency policies allow clean, dev-only isolation. Defer projects blocked by
crates.io publishing, unmerged target code, or toolchain mismatch. Skip shell,
container and Python tooling projects.

## Project recommendations

| Project | Repo | Decision | Rationale |
| --- | --- | --- | --- |
| `stargate` | `stargate` | **Adopt** | Highest ROI and lowest friction. Bun 1.4.4 + Effect 4.1.0 + `bun:sqlite` matches `@anomaly/tear` (zero runtime deps, no Zod, optional `effect: ^4.0.0` peer). Directly tests core durability, no-tool-replay and session-isolation invariants. |
| `subspace-api` | `subspace` | **Adopt** | Same Bun 1.4.4 + Effect 4.1.4 stack. Tests device pairing, `jti` replay, cascading revocation and issue stores over real SQLite (every PR) and PostgreSQL (nightly). |
| `subspace-ios/core` | `subspace` | **Adopt** | Standalone `publish = false` Rust workspace; dev-dependencies never enter `SubspaceCore.xcframework`. Multiple real pump, lock-ordering and IRC login bugs already occurred here. Audited by `cargo deny` and checked by `ios.yml` on every PR. |
| `subspace-desktop` | `subspace` | **Adopt** | `publish = false` Rust workspace. Hosting models as `[[example]]` targets in UI-free crates (`subspace-api-client`, `subspace-issues-core`, `subspace-irc-core`) with `tear-host` in `[dev-dependencies]` passes `check-architecture.py`, `cargo-about` (`ignore-dev-dependencies = true`), `cargo-shear` and `cargo deny`. Directly targets PR #265 hub/paging races and shared `ServerLogin` cache. |
| `subspace-ios` (Swift) | `subspace` | **Adopt later** | Two concrete blockers: `PairingModel` (task 09 of `subspace-ios`) is not merged to `main` yet, and `anomalyco/tear` has zero git tags today. Also `subspace-ios` uses Tuist (`Project.swift`) with no `Tuist/Package.swift`. Once task 09 lands and Tear tags a release, host pure-Swift models in a standalone macOS SwiftPM package depending only on `TearHost` (avoiding Tuist changes and `TearPBTCore.xcframework`). |
| `subspace-framework` | `subspace` | **Adopt later** | Published to crates.io (`0.18.0`); `make check` runs `scripts/package-workspace.sh` (`cargo package --workspace --locked`) and rebuilds every crate from its tarball. Tear's Rust crates are not on crates.io (`tear-host` sets `publish = false`), and crates.io refuses git dependencies. Revisit if Tear publishes to crates.io or if a Framework runtime develops persistent concurrency regressions that justify an excluded test workspace. |
| `subspace-web` | `subspace` | **Adopt later** | Pins Node 26.5.0 + pnpm 11.29.0 + Vitest 5 + Playwright with no Bun. Tear TypeScript model tests require Bun on `PATH` even in Node projects, and `@anomaly/tear-browser` would duplicate Playwright. Existing Vitest + MSW + Playwright + axe coverage is strong; revisit for `src/app/services.ts` multi-tab auth/live-update races or pure `@anomaly/tear/pbt/vitest` properties later. |
| `subspace-installer` | `subspace` | **Do not adopt** | Bash and Python for Ubuntu LTS VMs. Tear does not support Bash or Python (Python is only an unimplemented design plan in Tear PR #4). Covered by `shellcheck` and Python `unittest`. |
| `subspace-irc` | `subspace` | **Do not adopt** | Docker packaging for Ergo IRCd plus small Bash/Python glue scripts. No supported language or in-process state machine to model. |
| `tools` (`tools/capn`) | `subspace` | **Do not adopt** | Small standalone Python image-annotation script (~500 lines) with deterministic unit tests (`test_capn.py`). Unsupported language and no concurrency risk. |

## Pinning and installation strategy

Because Tear is at `0.x` with an explicit no-compatibility-shims policy
(`PRINCIPLES.md` rule 17), never use floating semver ranges (`^`), branches
(`dev`) or mutable tags alone.

### TypeScript (`stargate`, `subspace-api`)

- **Package:** Exact version in `devDependencies`:
  ```json
  "devDependencies": {
    "@anomaly/tear": "0.3.0"
  }
  ```
  Switch to `"0.3.1"` if Anomaly publishes `0.3.1` before task 01 starts (`0.3.0`
  is live on npm under `MIT OR Apache-2.0`; `0.3.1` is staged on `dev` under
  `MIT`).
- **Install and lock:** `bun add -d --exact @anomaly/tear@0.3.0` (commits
  `bun.lock`; CI and `mise run deps` enforce `bun install --frozen-lockfile`).
- **CLI binary:** Bundled automatically via platform `optionalDependencies`
  (`@anomaly/tear-cli-{linux,darwin,win32}-{x64,arm64}`). Invoke through
  `bunx --no-install tear` so CI never fetches from the network.
- **Agent skill:** Write verbatim with `bunx --no-install tear skill > .agents/skills/tear/SKILL.md`
  (or copy `node_modules/@anomaly/tear/skills/tear/SKILL.md`). Both repos keep
  `.agents/skills/` intact (`subspace` excludes it in `prek.toml`; Stargate
  checks tracked files with `gitleaks` and `end-of-file-fixer`, so verify the
  copied file passes `prek`).
- **Runners:** `@anomaly/tear/pbt/bun` and `tear export --pins --runner bun`
  run inside `bun test`. Model tests (`*.tear.ts`) run via `tear test`.

### Rust (`subspace-ios/core`, `subspace-desktop`)

- **Crates:** Neither `tear-host` (`publish = false`) nor `tear-pbt` is on
  crates.io, and `anomalyco/tear` has zero git tags today. Pin to a full
  40-character commit SHA in `[dev-dependencies]` only:
  ```toml
  [dev-dependencies]
  tear-host = { git = "https://github.com/anomalyco/tear", rev = "0ec1fd441f5b0ab795ccaf195c20804da3d31a1a" }
  tear-pbt = { git = "https://github.com/anomalyco/tear", rev = "0ec1fd441f5b0ab795ccaf195c20804da3d31a1a" }
  ```
  Commit `Cargo.lock` and always run Cargo with `--locked`.
- **Host layout:** Put each model host in an `[[example]]` target inside the
  owning crate (for example `core/examples/tear_channels.rs`,
  `spaces/irc/crates/core/examples/tear_server_login.rs`). This keeps
  `tear-host` strictly in `[dev-dependencies]`, never links it into shipping
  libraries or XCFrameworks, satisfies `subspace-desktop/scripts/check-architecture.py`
  without adding a new workspace member, and satisfies `cargo-shear` and
  `cargo-about`.
- **CLI binary:** Two pinned options depending on whether Anomaly has cut a
  GitHub Release with `SHA256SUMS` by task 03:
  1. **Preferred (once `v0.3.1+` GitHub Release exists):** Pin the prebuilt
     `tear` release archive with per-platform SHA-256 checksums in
     `subspace-desktop/mise.toml` and `subspace-ios/mise.toml`, matching the
     existing `cargo-about` platform-checksum block in
     `subspace-desktop/mise.toml`. Zero Node/Bun requirement, fast CI install.
  2. **Fallback (before a GitHub Release exists):** Pin `"npm:@anomaly/tear" = "0.3.0"`
     in `mise.toml` (fast prebuilt binary via npm) or build from the pinned
     `rev` with `cargo install --locked --git https://github.com/anomalyco/tear --rev <sha> tear-cli`
     (cached in CI; slower cold build).
- **Runners:** `tear-pbt` tests run inside `cargo test --locked`. Model hosts
  compile with `cargo build --locked -p <pkg> --example <name>` and run via
  `tear test --host target/debug/examples/<name>`.

### Swift (`subspace-ios`, deferred to task 06)

- **Package:** Tear's README shows `.package(url: "https://github.com/anomalyco/tear", from: "0.3.1")`,
  which fails today because no `v*` git tag exists. Once tagged, pin exact
  version (or `revision: "<40-char-sha>"`) with a committed `Package.resolved`.
- **Host layout:** Use a standalone macOS SwiftPM package
  (`subspace-ios/TearModels/Package.swift`, `.macOS(.v15)`, Swift 6 mode) that
  depends **only** on the `TearHost` product. `TearHost` compiles from pure
  Swift plus `CTearHostStdio` and avoids pulling `TearPBTCore.xcframework` or
  Tuist SPM resolution into the iOS app target. It also stays outside
  `subspace-ios/Subspace/`, so `scripts/check-layout.py` needs no exemptions.

## Policy and CI gates every adoption PR must pass

### Stargate

- `mise run deps` (`bun install --frozen-lockfile`, clean `bun.lock`).
- `mise run typecheck` (`tsrs --noEmit`, strict types, bracket access for index
  signatures, no `any`).
- `mise run lint` (`check-lint-lists.ts`, `oxlint --type-aware --deny-warnings`
  including `no-zod` and `anti-slop/require-readable-spacing`, `oxfmt --check`).
  Model files under `tests/tear/` must pass these same lint and format gates.
- `tests/architecture.test.ts` and `scripts/check-architecture-baseline.ts` in
  CI. Keeping model files under `tests/tear/` leaves `src/` counts, `largeFiles`
  and `crewPlugin` closure untouched.
- `scripts/hooks/affected-tests.ts`: only files matching `/\.test\.ts$/` are
  auto-selected. Map `tests/tear/*.tear.ts` in `readers` or run `mise run
  test-tear` in CI while keeping exported pins in `tests/*.test.ts`.
- `mise run test-release-env` (isolated `HOME` and `TMPDIR` for `bun test`).
  Exported regression pins and `@anomaly/tear/pbt/bun` tests must pass here
  with no network access.
- `prek`: `gitleaks` over full index, `jactionlint` on `.github/workflows/*.yml`,
  `check-added-large-files` (`--maxkb=1024`).

### Subspace monorepo

- Root `prek`: `check-private-terms.py`, `check-push.py`, `release-check`,
  `sync-lockfiles.py --check` (all 5 Cargo workspaces), `actionlint`.
- Root GitHub Actions: `lockfiles.yml`, `private-terms.yml`, plus `ios.yml`
  (macOS-26, Xcode 26.6) and `web.yml` (Ubuntu 24.04).
- `subspace-api`: `bun install --frozen-lockfile`, `bun run typecheck`,
  `bun run lint` (`oxlint --deny-warnings . && oxfmt --check .`), `bun test`.
- `subspace-ios/core`: `make check` (`lint-checks`, `core-test` running
  `cargo test --locked`, `cargo clippy --locked -- -D warnings`,
  `cargo fmt --check`, then `tuist generate` and `xcodebuild`), `make test`,
  `make smoke`, and `subspace-desktop`'s `mise run audit` (`cargo deny` on
  `../subspace-ios/core/Cargo.toml`).
- `subspace-desktop`: `make check` (`architecture`, `board-docs`, `docs-index`,
  `fmt-check`, `licence-check` via `cargo-about`, `lint` via `cargo-shear` and
  `cargo clippy --all-targets -- -D warnings`, `ios-check`, `test` with
  `--locked`), `make quality` (`rustqual-baseline.json`: every host function
  must obey IOSP, stay under 60 lines, complexity under 15, max 5 parameters),
  and `make audit` (`cargo deny check advisories` with `unsound = "all"`).
- Review gates (both repos): thermo-nuclear review before model reviews; in
  Subspace, two independent read-only model reviews (GPT-6.2 Sol and Claude
  Opus 5.5 at medium effort or higher); in Stargate, independent thermo-nuclear
  review attestation before squash merge.

## Candidate models ranked by value and effort

| Rank | Project | Target and code paths | Real risk / history | Value | Effort |
| --- | --- | --- | --- | --- | --- |
| 1 | `stargate` | **Gateway intake durability before ACK and no-tool-rerun delivery retries** (`src/transports/slack/slack.ts`, `src/gateway/gateway.ts`, `src/gateway/store.ts`, `src/gateway/queue-admission.ts`) | Core safety contract: Slack redelivery, intake close mid-`accept`, delivery failure in `responding`, Stop during `queued`/`running`, restart `recover`. | Very high | Low-Med |
| 2 | `subspace-api` | **Device pairing redemption, `jti` token replay and cascading revocation** (`src/pairing.ts`, `src/stores/pairing-redemption/policy.ts`, `src/agent-keys.ts`, `src/stores/token-replay/claim.ts`, `src/device-revocation.ts`) | Security boundary across SQLite and PostgreSQL: concurrent invite redemption, concurrent `jti` reuse, transitive revocation cascade while child devices sign tokens or redeem invites. | Very high | Low-Med |
| 3 | `subspace-ios/core` | **Channels delivery thread, pump, `load_history`/`mark_read` lock ordering, pending-send retirement and paging anchors** (`subspace-ios/core/src/channels.rs`, `subspace-irc-core/src/state.rs`) | Commits `a60b95b18`, `1d52dad49`, `a7c87c79d`; live race window between `model` unlock and `send_command` in `mark_read`/`load_history`; pending sends across disconnect/reconfigure/shutdown. | Very high | Medium |
| 4 | `subspace-desktop` | **Hub list and `load_more` paging across reloads, scope changes and live catch-up** (`clients/subspace-api/src/hub.rs`, `hub/state.rs`, `spaces/issues/crates/core/src/listing.rs`) | PR #265 (`387bc66c8`, `a4516b82b`, `94dc76958`) just fixed declined `Show more` and replaced-list paging races across `deferred_more`, `paged_for` and `request_revision`. | High | Medium |
| 5 | `stargate` | **Session isolation, follow-up steering (`writing`/`uncertain`) and compaction holds** (`src/gateway/queue-admission.ts`, `src/gateway/store.ts`, `src/gateway/gateway.ts`) | Cross-conversation leakage, concurrent turns on a pinned session, follow-up reconciliation without replay, compaction hold precedence. Reuses Stargate's model host from Rank 1. | High | Low-Med |
| 6 | `subspace-desktop` + `subspace-ios/core` | **Managed IRC `ServerLogin` cache and device revocation handling** (`spaces/irc/crates/core/src/managed/login.rs`, `subspace-ios/core/src/services.rs`) | Commits `540cfda11`, `48898d94f`, `2aceaeb4f`. Account switch during in-flight fetch, `DeviceRevoked` clearing kept login, backoff and `asking` flag liveness. Shared crate covers both Desktop and iOS. | High | Low |
| 7 | `subspace-api` | **Issue stores: create idempotency, optimistic version 409s, tracker child propagation and parent cycle prevention** (`src/stores/issue-create/`, `src/stores/issue-edits/`) | Multi-row transactional invariants and SQLite/PostgreSQL parity under concurrent edits and idempotent retries. Reuses API host from Rank 2. | Med-High | Medium |
| 8 | `subspace-ios` (Swift, later) | **`PairingModel` state machine, clock/sleep expiry budget and `CancellableCall` cleanup races** (`subspace-ios/Subspace/Pairing/`) | Task 09 REQ-04/REQ-09 rules: retain pending identity on uncertain cancel, never wipe on generic 401/transport error, sleep-safe + wall-clock expiry. Waiting on task 09 merge. | High | Med-High |
| 9 | `subspace-ios` (Swift, later) | **`ChannelsViewModel` snapshot, scroll-bottom and mark-read races** (`subspace-ios/Subspace/Channels/ChannelsViewModel.swift`) | Interleaving `observe()` snapshots, `followsLatest`/`transcriptAtBottom`, `send()`, `loadOlder()` and `pendingConversation` selection. | Medium | Medium |

## CI cost and execution cadence

Split Tear execution into two tiers so PR feedback stays fast and deterministic
while deep concurrency exploration still runs every night.

### Per-PR tier (deterministic, fixed seeds, fast)

| Target | Command | Where it runs | Expected time |
| --- | --- | --- | --- |
| Pinned replays (`stargate`, Rust) | `tear test … --replay <token> --twice` | `mise run test-tear` and pre-push | 1 to 3 s |
| Stargate models (2 files) | `tear test tests/tear --fixed --seed 1 --runs 50 --max-steps 20` | Pre-push via `mise run check`; not in hosted `Quality checks` | 10 to 20 s |
| `subspace-api` model (1 file, SQLite) | `tear test tests/tear --fixed --seed 1 --runs 50 --max-steps 20` | `scripts/check-push.py` (pre-push); no PR workflow | 10 to 25 s |
| `subspace-ios/core` models (2 hosts) | `make core-tear` (`--fixed --seed 1 --runs 50 --max-steps 20`) | Pre-push for `subspace-ios/core`; nightly in `ios-tear-nightly.yml` | 15 to 30 s warm (plus 30 to 45 s cold compile of example binaries) |
| `subspace-desktop` models (2 hosts) | `mise run tear` (`--fixed --seed 1 --runs 50 --max-steps 20`) | Pre-push when touched; nightly `desktop` job | 15 to 30 s warm (plus 30 to 60 s cold compile without GPUI) |

Because the pre-push runs fix `--seed 1` and `--runs 50`, they never flake on
random seed draws. Any real bug found locally or in nightly runs is kept as a
replay token in the deterministic suite (Stargate `scripts/tear-pins.ts`;
desktop `docs/changes/tear-desktop-models/README.md`).

### Scheduled nightly tier (deep exploration, rotating seeds)

- **Schedule:** Nightly at `03:00 UTC` plus `workflow_dispatch`, in a dedicated
  `tear-nightly.yml` workflow in each repository (`ubuntu-24.04`), with a
  separate `ios-tear-nightly.yml` for the mobile core.
- **Budget:** `--fixed --time 3m --schedule pct --concurrency 3 --max-steps 40`
  per model target. The Subspace `tear-nightly.yml` runs `subspace-api` on
  SQLite and `subspace-desktop`'s UI-free crates in parallel jobs; the
  `api-postgres` job and an in-workflow `ios-core` job are deferred. The iOS
  models run in `ios-tear-nightly.yml`.
- **Failure output:** On exit code `1` (counterexample), re-run the failing
  token with `--record ./rec --twice`, upload `./rec` as a workflow artifact,
  and print the exact `tpbt1_` replay command in `GITHUB_STEP_SUMMARY`. Exit
  code `2` (bounded/inconclusive) or `3` (infrastructure error) fails the
  nightly job with diagnostic logs.

## Implementation approach

Deliver in six ordered, PR-sized tasks. Each task leaves `main` green and
introduces one isolated increment:

1. **Pilot in TypeScript first (`task-01` Stargate, `task-02` Subspace API).**
   These validate Tear's developer workflow, Oxlint/Oxfmt/tsrs compatibility,
   `tpbt1_` replay stability and CI timing using npm with zero git-dependency
   risk.
2. **Expand to Rust `publish = false` workspaces (`task-03` iOS Rust core,
   `task-04` Desktop UI-free crates).** Apply lessons from the TypeScript pilot,
   keep `tear-host` strictly in `[dev-dependencies]` via `[[example]]` hosts,
   and verify `cargo deny`, `rustqual` and `sync-lockfiles.py`.
3. **Add nightly deep exploration (`task-05`).** Enable `--schedule pct` and
   the SQLite and desktop nightly jobs without slowing PRs. The PostgreSQL
   parity job and an in-workflow `ios-core` job are deferred; the iOS models run
   in `ios-tear-nightly.yml`.
4. **Defer Swift (`task-06`).** Execute only after `subspace-ios` task 09
   (`PairingModel`) merges and Tear publishes a tagged release.

## Acceptance criteria

- [x] Maintainer approves project recommendations, pinning strategy, CI cadence
      and open decisions in `intent.md`.
- [ ] Tasks 01 to 04 each land with working `make`/`mise` targets, installed
      agent skills, CI wiring, and model tests proven against planted bugs with
      reproducible `--replay <token> --twice` output.
      **Partly met:** task 04 is complete; task 01 has no `check.yml` wiring
      and replays pins without `tear export`; task 02 has only Model 1; task 03
      has no `ios.yml` job and its login model does not drive `IssuesClient`.
- [ ] Task 05 runs nightly in both repositories without breaking PR latency.
      **Partly met:** Stargate and the Subspace `api-sqlite`/`desktop` jobs run
      nightly; the Subspace `api-postgres` job and an in-workflow `ios-core`
      job are deferred (iOS runs in `ios-tear-nightly.yml`).
- [x] Zero shipping artifacts (Stargate runtime bundle, Subspace Desktop app,
      Subspace Framework crates, `SubspaceCore.xcframework`) include Tear code
      or dependencies.

## Approval

Approved by Jack on 2026-12-10 with all defaults.

## Risks and mitigations

- **Pre-1.0 upstream churn:** Tear is `0.3.x` with zero compatibility shims.
  *Mitigation:* Exact version and commit-SHA pinning in every manifest and
  lockfile; upgrades happen only in deliberate dependency PRs.
- **Missing git tags and crates.io packages:** Rust and Swift cannot use normal
  semver pins today. *Mitigation:* Start with TypeScript (npm), pin Rust by
  40-char git `rev` in `publish = false` crates only, defer `subspace-framework`
  and Swift until crates.io/git tags exist.
- **Nondeterminism in `--replay --twice`:** Real clocks (`Date.now()`,
  `Instant::now()`, `Utc::now()`), random UUIDs, or OS thread scheduling can
  cause replay divergence. *Mitigation:* Every task requires proving `--replay
  <token> --twice` succeeds with zero divergence; keep nondeterministic fields
  out of `observe` and replies or inject deterministic clocks/IDs.
- **Rust quality gate friction (`rustqual`):** Example host binaries in
  `subspace-desktop` are scanned by `rustqual`. *Mitigation:* Split each host
  into small, focused operations under 60 lines and cognitive complexity under
  15, and verify `mise run quality` passes without changing the baseline.
- **CI runner cost on macOS:** Running deep fuzzing on `macos-26` is expensive.
  *Mitigation:* Keep the fast 50-run seeded pass in pre-push on
  `subspace-ios/core`, and run nightly `subspace-ios/core` exploration on
  `ubuntu-24.04` (its Rust core compiles and runs natively on Linux).

## Tasks

| Task | Repository / Project | Depends on | Status |
| --- | --- | --- | --- |
| [01 Adopt Tear in Stargate](task-01-stargate-tear-adoption.md) | `stargate` | | partial |
| [02 Adopt Tear in Subspace API](task-02-subspace-api-tear-adoption.md) | `subspace` (`subspace-api`) | 01 | partial |
| [03 Adopt Tear in iOS Rust core](task-03-ios-core-channels-and-login-models.md) | `subspace` (`subspace-ios/core`) | 01 | partial |
| [04 Adopt Tear in Subspace Desktop](task-04-desktop-hub-paging-and-irc-login-models.md) | `subspace` (`subspace-desktop`) | 03 | done |
| [05 Scheduled nightly Tear exploration](task-05-nightly-scheduled-exploration.md) | `subspace` and `stargate` | 01, 02, 03, 04 | partial |
| [06 Adopt Tear in iOS Swift (deferred)](task-06-ios-swift-pairing-model.md) | `subspace` (`subspace-ios`) | 03, iOS task 09, Tear `v0.3.1+` tag | deferred |

Partial tasks carry their remaining scope in the task file: task 01 lacks the
`check.yml` wiring and an exported regression; task 02 lacks Model 2
(`issue-stores`); task 03 lacks the `ios.yml` job and does not drive
`IssuesClient`; task 05 lacks the `api-postgres` and in-workflow `ios-core`
jobs and the triage documentation.
