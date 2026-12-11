---
from: delivery.md
status: completed
created: "2026-12-10"
approval:
  by: Jack
  date: "2026-12-10"
depends-on: []
work-items: []
---

# Task 01: Adopt Tear in Stargate

## Objective and coverage

Pilot Tear in `aiconsultancy/stargate` with an exact dev-only npm pin, the Tear
agent skill, `mise`/`Makefile` targets, PR CI wiring, and two model tests
covering Stargate's highest-risk durability, no-tool-rerun and session
isolation guarantees.

## Scope and prerequisites

Repository: `aiconsultancy/stargate` (branch from `origin/main`).
Files touched: `package.json`, `bun.lock`, `.agents/skills/tear/SKILL.md`,
`mise.toml`, `Makefile`, `.github/workflows/check.yml`,
`scripts/hooks/affected-tests.ts`, `tests/tear/gateway-delivery.tear.ts`,
`tests/tear/session-isolation.tear.ts`, `tear.pins.json` and one exported
regression test under `tests/`.

No code changes under `src/` except an injectable clock or deterministic ID
seam only if `--replay --twice` shows nondeterminism (prefer avoiding `src/`
edits so `tests/architecture-baseline.json` stays unchanged).

## Work

- [ ] Install `@anomaly/tear` with an exact pin in `devDependencies`
      (`bun add -d --exact @anomaly/tear@0.3.0`, or `0.3.1` if published) and
      commit `bun.lock`. Confirm zero `zod` imports and Effect 4.1.0
      compatibility.
- [ ] Save Tear's agent skill verbatim to `.agents/skills/tear/SKILL.md` via
      `bunx --no-install tear skill > .agents/skills/tear/SKILL.md` and confirm
      `prek` (`gitleaks`, line endings) passes.
- [ ] Add `test-tear` and `test-tear-deep` tasks in `mise.toml` (invoking
      `bunx --no-install tear test tests/tear --fixed --seed 1 --runs 50 --max-steps 20`
      for PRs) and forward `test-tear` in `Makefile`.
- [ ] Wire `mise run test-tear` into `.github/workflows/check.yml` (`Quality
      checks`) and verify `jactionlint` passes via `mise run workflow-check`.
- [ ] Update `scripts/hooks/affected-tests.ts` if needed so editing files under
      `tests/tear/` either selects an exported regression test or defers
      cleanly without errors.
- [ ] Write **Model 1 (`tests/tear/gateway-delivery.tear.ts`)** driving
      `handleSlackRequest` (`src/transports/slack/slack.ts`), `Gateway`
      (`src/gateway/gateway.ts`), `Store` (`src/gateway/store.ts`, real
      temporary `bun:sqlite` database) and fake `GatewayTransport` /
      `AgentBackend` ports:
      - Actions: Slack event arrival (with duplicate `eventId` redelivery),
        intake close/reopen mid-`accept`, backend completion or transient
        failure, Slack delivery failure during `responding`, Stop/cancel during
        `queued` or `running`, and simulated crash + `recover`.
      - Invariants: no Slack ACK occurs before the job row exists in SQLite;
        a redelivered `eventId` never creates a second job; a delivery retry in
        `responding` never invokes `backend` a second time; a cancelled queued
        job never starts backend execution; interrupted `running` jobs are
        never blindly replayed on `recover`.
      - Planted bug (`bug: "ack-before-persist"` or `"rerun-on-delivery-retry"`):
        switchable via `ctx.bug` in the host so `--plant-bug` fails and
        `--fixed` passes.
- [ ] Write **Model 2 (`tests/tear/session-isolation.tear.ts`)** driving
      `QueueAdmission` (`src/gateway/queue-admission.ts`), `Store`
      (`threadFollowUps`, `compaction_holds`) and `Gateway` (`admitChat`,
      `pollFollowUps`, `ready`):
      - Actions: concurrent requests across two conversations on one bot,
        concurrent requests from two bots sharing a pinned session, thread
        follow-ups arriving while a turn is `running`, steer outcomes
        (`accepted`, `refused`, `uncertain`) followed by `reconcileSteer`, and
        `holdCompaction` / release.
      - Invariants: at most one `running` job per conversation and per pinned
        session; replies never cross conversation boundaries; an `uncertain`
        follow-up is reconciled by read evidence only and never re-queued as a
        duplicate turn; a compaction hold blocks new `queued` admission without
        blocking `responding` delivery.
      - Planted bug (`bug: "allow-overlap-pinned-session"` or
        `"requeue-uncertain-followup"`): switchable via `ctx.bug`.
- [ ] Prove both models catch their planted bugs, shrink to minimal steps, and
      replay identically with `--replay <token> --twice`.
- [ ] Record one pinned regression token with `tear pin` and export it with
      `tear export --pins --runner bun` into `tests/`, confirming it passes
      under both `bun test` and `mise run test-release-env`.

## Acceptance and verification

- [ ] `bunx --no-install tear test tests/tear/gateway-delivery.tear.ts --plant-bug`
      exits `1` with a named assertion failure and shrunk step list; replaying
      the printed token with `--replay <token> --twice` exits `1` with zero
      divergence; `--fixed` exits `0`.
- [ ] Same planted-bug, `--replay --twice`, and `--fixed` proof for
      `tests/tear/session-isolation.tear.ts`.
- [ ] `mise run typecheck`, `mise run lint` (including `no-zod` and
      `anti-slop`), `mise run hooks`, `mise run test-release-env` and
      `scripts/check-architecture-baseline.ts` all pass with no new
      architecture exceptions.
- [ ] `Quality checks` in GitHub Actions completes well within its 15-minute
      timeout (target Tear step under 25 seconds).
- [ ] Independent thermo-nuclear code quality review recorded in the PR
      discussion before merge.

## Evidence

None yet.
