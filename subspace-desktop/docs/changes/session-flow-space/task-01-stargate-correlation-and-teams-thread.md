---
from: delivery.md
status: done
created: "2026-12-17"
approval:
  by: owner
  date: "2026-12-17"
depends-on: []
work-items: []
---

# Task 01: Stargate conversation correlation, `originInputID`, and Teams thread roots

## Objective and coverage

Expose complete cross-agent lineage and canonical thread roots in `stargate` so
the Session Flow API can assemble Rear Admiral → Captain → Crew → recursive
sub-agent/sub-session graphs across IRC, Slack, and Teams (`REQ-03`).

## Scope and prerequisites

- **Repository & worktree:** New isolated worktree from `stargate/main` on
  branch `feat/session-flow-api` (keep `stargate/main` untouched).
- **Bounded files:**
  - `src/coordination/crew/reporting/member-activity.ts` &
    `src/coordination/crew/reporting/fleet-status.ts` (project `originInputID`
    from `CrewState.tasks` onto `crewTurns` and Effect Schema).
  - `src/transports/teams/registration.ts` & `src/backends/backend.ts` (set
    `replyParent = activity.replyToId` on Teams incoming messages and emit
    `;r=<replyParent>` in `sourceLine` for `irc` and `teams` without modifying
    `job.thread` delivery/presence semantics).
  - `src/observability/dashboard/api/v1/session-flow/correlate.ts` (read-only
    graph & thread correlator over `jobs`, `FleetLedger.fleet_results`,
    `crewTurns`, and `SessionHistory` recursive children up to depth 4).
- **Conventions & principles:** Effect Schema only (Zod banned), no `any`, max
  1,000 lines/file, vertical-slice direction preserved. Load
  `principle-make-model-boundaries-explicit` and `principle-test-observable-behavior`.

## Work

- [x] Project `originInputID` from `CrewState.tasks` onto `CrewTurnStore` and
      `crewTurnsSchema`.
- [x] Populate `replyParent` on Teams channel replies and emit `;r=` in
      `sourceLine` for Teams while preserving existing Teams reply delivery.
- [x] Implement the read-only conversation/thread correlator combining `jobs`,
      `FleetLedger`, `crewTurns`, and recursive `SessionHistory.children`
      (sub-agent depth 1 vs nested sub-session depth 2+, age window filtering).
- [x] Add unit tests covering IRC `+draft/reply`, Slack `thread_ts`, Teams
      `replyToId`, multi-thread long-running officer sessions, Crew
      `originInputID` linking, and nested sub-session recursion.

## Acceptance and verification

- [x] `bun test` passes all existing Teams/crew/backend tests plus new
      correlator tests; `make typecheck && make lint` pass with zero warnings.

## Evidence

- Projected `originInputID` on `CrewTurnStore` (`src/coordination/crew/reporting/member-activity.ts`) and `crewTurnsSchema` (`src/coordination/crew/reporting/fleet-status.ts`), plus `AgentBackend.crewTurns` in `src/backends/backend.ts` and `src/backends/opencode/{crew-status,opencode}.ts`.
- Populated `replyParent` from `activity.replyToId` in `src/transports/teams/registration.ts` and emitted `;r=` in `sourceLine` (`src/backends/backend.ts`) for `teams` and `irc` while keeping `job.thread = activity.id`.
- Added read-only correlation queries (`TranscriptRecords.recentFlowJobs`, `FleetLedger.recentDispatches`, `FleetControl.recentDispatches`) and correlator (`src/observability/dashboard/api/v1/session-flow/{types,correlate}.ts`).
- Verification: `make format && make typecheck && make lint` passed (0 warnings, 0 errors); `bun test tests/crew-turns.test.ts tests/teams-registration.test.ts tests/teams-intake.test.ts tests/irc-threads.test.ts tests/irc-routing.test.ts tests/session-flow-correlate.test.ts` passed (110/110 tests, 910 assertions).
