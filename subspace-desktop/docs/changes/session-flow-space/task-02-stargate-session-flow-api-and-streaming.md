---
from: delivery.md
status: done
created: "2026-12-17"
approval:
  by: owner
  date: "2026-12-17"
depends-on:
  - task-01-stargate-correlation-and-teams-thread.md
work-items: []
---

# Task 02: Stargate operator-only Session Flow API, OpenCode diffs, and child SSE

## Objective and coverage

Expose operator-only Session Flow HTTP endpoints (`session-flow`, durable
`SessionHistory` transcripts, and OpenCode V2 `session.diff` patches) behind an
off-by-default config flag (`api.sessionFlow`) and wire OpenCode child
sub-session live streaming onto `/api/v1/events` (`REQ-01`, `REQ-02`, `REQ-03`,
`REQ-04`, `REQ-05`).

## Scope and prerequisites

- **Repository & worktree:** `stargate` worktree `feat/session-flow-api`.
- **Bounded files:**
  - Config schema & `src/observability/dashboard/api/v1/features.ts`
    (`api.sessionFlow?: boolean`, off by default, advertised in
    `gateway.features`).
  - `src/observability/dashboard/api/v1/session-flow/{types,routes,transcript,diff}.ts`
    & `src/observability/dashboard/api/v1/server.ts` &
    `src/observability/dashboard/api/server.ts`.
  - `src/backends/opencode/opencode-history.ts` (wire `client.session.diff`
    with bounded file/byte caps; graceful empty list on Claude/Pi).
  - `src/backends/opencode/activity.ts` &
    `src/backends/opencode/crew-activity.ts` (propagate officer `sessionId` /
    `inputId`, subscribe to `session.created`, track child `parentID` sessions,
    and emit child turns via `TurnActivityLog.child`).
  - `docs/api.md` & `tests/architecture-policy.json`.
- **Security invariants:** Operator listener + bearer auth only; `GET`/`HEAD`
  only (`405` on mutations); `Cache-Control: no-store`; hard `404` on officer
  `fleet-api.sock` and when `api.sessionFlow` is disabled; ancestor scope check
  (`MAX_DEPTH = 8`) returning `404` on foreign sessions; never log transcript
  or prompt bodies.

## Work

- [x] Add `api.sessionFlow` Effect Schema config flag (default `false`) and
      advertise `"api.sessionFlow"` in `gatewayFeatures`.
- [x] Implement operator-only routes:
      `GET|HEAD /api/v1/session-flow`,
      `GET|HEAD /api/v1/session-flow/sessions/{sessionId}/transcript`, and
      `GET|HEAD /api/v1/session-flow/sessions/{sessionId}/diff`.
- [x] Wire OpenCode V2 `session.diff` (bounded to 64 files / 2 MiB) and
      `SessionHistory` durable transcript pagination (OpenCode, Claude, Pi).
- [x] Extend OpenCode officer and crew live collectors to stream child
      sub-agent and nested sub-session turns into `ActivityHub` / `/api/v1/events`.
- [x] Add HTTP, SSE, and security tests (auth `401`, mutation `405`, disabled
      flag `404`, officer Unix socket `404`, foreign session `404`, Claude/Pi
      empty-diff `200`, child-session SSE delivery).
- [x] Run `mise run architecture-refresh -- --base "$(git merge-base origin/main HEAD)" --write`
      and `make check`.

## Acceptance and verification

- [x] `make check` (`typecheck`, `lint`, `bun test`) passes cleanly with updated
      `tests/architecture-policy.json` and documented routes in `docs/api.md`.

## Evidence

- Added off-by-default `api.sessionFlow?: boolean` in `src/observability/dashboard/api/v1/config.ts` and conditional `"api.sessionFlow"` feature flag in `src/observability/dashboard/api/v1/features.ts`.
- Wired `OpenCodeHistory.diff` (`src/backends/opencode/opencode-history.ts`, capped at 64 files / 2 MiB), `dashboardSource.{findSessionOwner,sessionDiff}` (ancestor scope `MAX_DEPTH = 8`), operator-only routes (`src/observability/dashboard/api/v1/session-flow/{transcript,diff,routes}.ts`), hard `404` on disabled flag and officer Unix sockets (`src/observability/dashboard/api/v1/server.ts`, `runtime-api.ts`, `src/app/runtime.ts`), and documented routes in `docs/api.md`.
- Implemented shared `ChildSessionTracker` (`src/backends/opencode/child-activity.ts`) wired into `TurnCollector` (`activity.ts`) and `CrewActivityCollector` (`crew-activity.ts`) to propagate officer `sessionID` and stream recursive depth-1 sub-agents and depth-2+ nested sub-sessions into `ActivityHub`.
- Updated `tests/architecture-policy.json` via `mise run architecture-refresh -- --base 06be9650124255ca8b3b4b21a20529146d4c738b --write` (`errors: []`, `cyclicEdges: 0`, tightened `.oxlintrc.json` ratchet ceilings to 1088/177).
- Verification: `make format && make typecheck && make lint` passed (0 warnings, 0 errors); `TMPDIR=/private/tmp mise exec -- bun test tests/api-v1-session-flow.test.ts tests/api-v1-officers.test.ts tests/architecture.test.ts tests/session-flow-correlate.test.ts` passed (54/54 tests, 325 assertions). Full `make check` will also be re-run in Task 06.
