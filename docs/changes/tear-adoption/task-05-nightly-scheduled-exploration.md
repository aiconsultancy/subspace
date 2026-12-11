---
from: delivery.md
status: completed
created: "2026-12-10"
approval:
  by: Jack
  date: "2026-12-10"
depends-on:
  - task-01-stargate-tear-adoption.md
  - task-02-subspace-api-tear-adoption.md
  - task-03-ios-core-channels-and-login-models.md
  - task-04-desktop-hub-paging-and-irc-login-models.md
work-items: []
---

# Task 05: Scheduled nightly Tear exploration

## Objective and coverage

Add scheduled nightly GitHub Actions workflows in both `aiconsultancy/subspace`
and `aiconsultancy/stargate` to run deeper, rotating-seed concurrent Tear
exploration (`--schedule pct`, higher `--runs` and `--max-steps`, plus
PostgreSQL parity for `subspace-api`) without adding latency or seed flakiness
to PR checks.

## Scope and prerequisites

Two small PRs, one per repository:
- `aiconsultancy/stargate`: `.github/workflows/tear-nightly.yml` plus doc note
  on nightly triage and pinning (`docs/development.md`).
- `aiconsultancy/subspace`: `.github/workflows/tear-nightly.yml` plus doc note
  on nightly triage and pinning.

Requires tasks 01 to 04 to be merged so all model targets exist and pass seeded
PR runs.

## Work

- [ ] **Stargate nightly workflow (`.github/workflows/tear-nightly.yml`):**
      - Trigger: `schedule` (`0 3 * * *`, 03:00 UTC) and `workflow_dispatch`
        (with optional `duration` input, default `3m`).
      - Runner: `ubuntu-24.04`, `timeout-minutes: 20`, least-privilege
        `permissions: { contents: read }` (add `issues: write` only if
        maintainer decision 6 chooses automatic issue creation).
      - Steps: install pinned tools via `jdx/mise-action` (SHA-pinned),
        `mise run deps`, run each `tests/tear/*.tear.ts` with
        `--fixed --time 3m --schedule pct --concurrency 3 --max-steps 40 --json --out report.json`.
      - On failure (exit code `1`): extract the failing `tpbt1_` token from
        `report.json`, replay with `--record ./rec --twice`, upload `./rec` and
        `report.json` as workflow artifacts (14-day retention), and print the
        exact `tear test ... --replay <token>` command in `GITHUB_STEP_SUMMARY`.
- [ ] **Subspace nightly workflow (`.github/workflows/tear-nightly.yml`):**
      - Trigger: `schedule` (`0 3 * * *`) and `workflow_dispatch`.
      - Parallel matrix on `ubuntu-24.04` (`timeout-minutes: 25` per job):
        1. `api-sqlite`: `subspace-api` models against SQLite.
        2. `api-postgres`: `subspace-api` models against a pinned PostgreSQL
           service container (exercising real row locks and PostgreSQL
           constraints alongside SQLite parity).
        3. `ios-core`: builds and runs `subspace-ios/core` examples
           (`tear_channels`, `tear_device_login`) natively on Linux (avoiding
           macOS runner cost).
        4. `desktop-core`: builds and runs `subspace-desktop` UI-free examples
           (`tear_hub_listing`, `tear_server_login`) on Linux without GPUI.
      - Same artifact upload (`--record ./rec`, `report.json`) and
        `GITHUB_STEP_SUMMARY` replay command on exit code `1`.
- [ ] Document the failure triage loop in both repositories: reproduce locally
      with the printed `--replay <token>`, pin TypeScript counterexamples with
      `tear pin` + `tear export --pins --runner bun` (or add a targeted Rust
      replay/unit test), then fix the bug.

## Acceptance and verification

- [ ] Both workflows pass `jactionlint` (Stargate: `mise run workflow-check`)
      and `actionlint` (Subspace: `make release-check`).
- [ ] Manual `workflow_dispatch` runs complete green in both repositories
      within their timeouts (target under 10 minutes in Stargate, under 15
      minutes wall time in Subspace).
- [ ] Verified failure-artifact path on a dry run or `--plant-bug` dispatch
      input: workflow uploads `./rec` and prints a working `tpbt1_` replay
      command in the job summary.
- [ ] Review gates satisfied in both repositories before merge.

## Evidence

None yet.
