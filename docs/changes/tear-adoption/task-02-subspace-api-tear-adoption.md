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

# Task 02: Adopt Tear in Subspace API

## Objective and coverage

Adopt Tear in `subspace-api` with an exact dev-only npm pin, the Tear agent
skill, package scripts, push/CI wiring, and two model tests targeting device
auth/revocation and issue store concurrency over real SQLite (with PostgreSQL
support prepared for nightly runs).

## Scope and prerequisites

Repository: `aiconsultancy/subspace`, folder `subspace-api/` (plus
`scripts/check-push.py` and optionally `.github/workflows/api.yml` depending on
maintainer decision 3 in `intent.md`).
Requires task 01 to have validated `@anomaly/tear` under Bun 1.4.4, Effect 4
and Oxlint/Oxfmt.

## Work

- [x] Install `@anomaly/tear` with an exact pin in `subspace-api/package.json`
      (`bun add -d --exact @anomaly/tear@0.3.0`, or `0.3.1` if published) and
      commit `subspace-api/bun.lock`. Confirm `bun install --frozen-lockfile`
      succeeds and Effect 4.1.4 resolves cleanly.
- [x] Copy Tear's agent skill into `subspace-api/.agents/skills/tear/SKILL.md`
      (or the root skills path if maintainer decision 5 prefers one copy).
- [x] Add `"test:tear": "bunx --no-install tear test tests/tear --fixed --seed 1 --runs 50 --max-steps 20"`
      and `"test:tear:deep": "bunx --no-install tear test tests/tear --fixed --schedule pct --concurrency 3 --runs 500 --max-steps 30"`
      to `subspace-api/package.json`.
- [x] Wire `bun run test:tear` into `scripts/check-push.py` for `subspace-api`
      changes (and add `.github/workflows/api.yml` on `ubuntu-24.04` if
      maintainer decision 3 approves PR CI for `subspace-api`).
      Wired in `f4c3cfe8e`; decision 3 kept the API in pre-push plus the
      nightly workflow, so no `api.yml` was added.
- [x] Write **Model 1 (`subspace-api/tests/tear/device-auth-revocation.tear.ts`)**
      driving real SQLite stores and Effect policies (`redeemWith` in
      `src/stores/pairing-redemption/policy.ts`, `verifyKeyToken` in
      `src/agent-keys.ts`, `claimTokenWith` in `src/stores/token-replay/claim.ts`,
      `revokeDevicesWith` in `src/device-revocation.ts`):
      - Actions (with `concurrency: 2` rounds): issue pairing invite (by
        member or by an already-paired device), concurrent redemption attempts
        with the same invite or same certificate, sign and verify device JWT
        with fresh or repeated `jti`, revoke a parent device while child
        devices sign tokens or redeem invites, advance virtual clock across
        invite/token expiry.
      - Invariants: a single-use invite succeeds at most once across
        concurrent redemptions; a certificate never registers twice (409
        conflict); a `jti` is accepted at most once per credential; revoking a
        device cascades to every pending invite it issued and every descendant
        device paired through those invites; once revoked, neither the device
        nor any descendant passes `verifyKeyToken`.
      - Planted bug (`bug: "skip-revocation-cascade"` or `"allow-jti-replay"`):
        switchable via `ctx.bug`.
- [ ] Write **Model 2 (`subspace-api/tests/tear/issue-stores.tear.ts`)**
      driving `createIssueWith` (`src/stores/issue-create/policy.ts`) and
      `editIssueWith` (`src/stores/issue-edits/policy.ts`) against real SQLite
      transactions (and parameterised by `DATABASE_URL` so task 05 can run the
      same model against PostgreSQL):
      **Deferred.** Model 2 was not built and no `issue-stores.tear.ts` exists.
      PR #270 scoped itself to the device pairing model and left this model, its
      `DATABASE_URL` parameterisation and the PostgreSQL nightly matrix for a
      follow-up.
      - Actions (with `concurrency: 2` rounds): create issue with fresh or
        reused `idempotencyKey`, edit issue with current or stale `version`,
        set `parentId` (including attempts that form a cycle), toggle
        `readyForAgents` alongside assignee/terminal-state changes, and
        tracker edits with `assignUnassignedChildren` / `moveOpenChildren`.
      - Invariants: duplicate `idempotencyKey` returns the same issue ID
        without incrementing the project issue counter twice; stale `version`
        always fails with 409 without mutating the row; parent links remain
        acyclic; `readyForAgents` is never `true` on an assigned, terminal or
        tracker issue; tracker child versions advance monotonically with
        activity records.
      - Planted bug (`bug: "skip-version-check"` or `"keep-ready-on-assign"`):
        switchable via `ctx.bug`.
- [ ] Prove both models catch their planted bugs, shrink them, and replay
      identically with `--replay <token> --twice`.
      **Partly done:** Model 1 proves three planted bugs and replays each with
      `--replay --twice`; there is no Model 2 to prove.

## Acceptance and verification

- [ ] Both `*.tear.ts` models fail with exit code `1` under `--plant-bug`,
      replay identically under `--replay <token> --twice`, and pass with exit
      code `0` under `--fixed`.
      **Not met for both:** only the device pairing model exists.
- [x] Inside `subspace-api/`: `bun install --frozen-lockfile`, `bun run
      typecheck`, `bun run lint`, `bun test` and `bun run test:tear` all pass.
- [x] `prek` hooks pass on every commit and on the pre-push range (including
      `check-private-terms.py` and `check-push.py`).
- [x] Thermo-nuclear review and both independent model reviews (GPT-6.2 Sol and
      Claude Opus 5.5) recorded and clear before merge.

## Evidence

- PR: #270 (squash commit `ffff0a38821de3542600ada91b94d1651f2febfd`).
  Pin, skill, package scripts, pre-push wiring (`f4c3cfe8e`), nightly
  `a973ed579`/`fbd08b5d6`, and Model 1 (`06b8a04e3`, `2e4edc579`,
  `0077b677f`, `09188781c`).
- Deferred: Model 2 `issue-stores`, its PostgreSQL parameterisation and the
  PostgreSQL nightly job described in task 05. PR #270 records this scope
  split.
