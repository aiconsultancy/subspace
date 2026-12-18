---
from: delivery.md
status: done
created: "2026-12-17"
approval:
  by: owner
  date: "2026-12-17"
depends-on:
  - task-03-desktop-fleet-client-and-nav-contract.md
work-items: []
---

# Task 04: Wire Session Flow Space to live Stargate fleets and sample fallback

## Objective and coverage

Connect `spaces/session-flow` to live Stargate fleets via `subspace-client-fleet`
(flow graph, durable transcripts, file diffs, live SSE streaming), demote
Aurora Demo Fleet to a sample-only fallback when zero fleets are configured,
and implement the `OpenSessionFlowThread` responder + `Esc` return to Channels
(`REQ-01`, `REQ-05`, `REQ-06`, `REQ-07`, `REQ-08`, `REQ-09`, `REQ-10`).

## Scope and prerequisites

- **Repository & worktree:** `subspace-desktop` worktree `feat/session-flow-space`.
- **Bounded files:**
  - `spaces/session-flow/src/live.rs` (translate `V1SessionFlowSnapshot`,
    `V1SessionTranscript`, `V1SessionDiff`, and live `AgentActivity` / child
    turns into Session Flow records, keeping graceful fallback to `FleetSnapshot`
    topology on older Stargate gateways without `api.sessionFlow`).
  - `spaces/session-flow/src/lib.rs`, `state.rs`, `navigator.rs`, `view.rs`:
    - Auto-select the first ready configured live fleet; show Aurora Demo Fleet
      only when `live.fleets.is_empty()`, badged `sample` with a quiet setup
      hint and zero network calls.
    - Background-fetch flow graph on fleet/age change and lazy-fetch durable
      transcripts + diffs on node selection/open with generation guards.
    - Attach `FleetApi::watch_activity` + `ActivityJoin` for active sessions.
    - Surface actionable `FleetState` status banners (`NoToken`, `TokenRefused`,
      `Forbidden`, `AddressChanged`, `StoreUnavailable`, `Unreachable`).
    - Implement `Dashboard::contracts()` (`Declaration::responds::<OpenSessionFlowThread>()`),
      `Dashboard::arrived_from(origin)`, full percent-decoding on `open_link`,
      and `DashboardEvent::Return(origin)` when `Esc` pops past local history.
  - `spaces/session-flow/src/tests.rs` (unit + headless GPUI tests).

## Work

- [x] Replace topology-only `live.rs` projection with full `V1SessionFlowSnapshot`,
      `V1SessionTranscript`, `V1SessionDiff`, and `ActivityJoin` live merge,
      keeping graceful fallback when `supports_session_flow` is false.
- [x] Auto-select configured live fleets and restrict Aurora Demo Fleet to
      zero-fleet sample mode (with zero HTTP requests when in sample mode).
- [x] Wire `Declaration::responds::<OpenSessionFlowThread>()`, `arrived_from`,
      target fleet switching in `open_link`, and `DashboardEvent::Return` on `Esc`.
- [x] Add tests covering live fleet auto-selection, zero-fleet sample fallback,
      older-gateway topology fallback, `FleetState` banners, live transcript/diff
      loading, and `OpenSessionFlowThread` + `Esc` return emission.

## Acceptance and verification

- [x] `mise exec -- cargo test -p subspace-session-flow-board --locked`,
      `cargo clippy -p subspace-session-flow-board --all-targets -- -D warnings`,
      `mise run architecture`, and `mise run quality` all exit 0 (0 findings).

## Evidence

- Split live wiring cleanly across `live.rs`, `live_snapshot.rs`, `live_transcript.rs`, `live_activity.rs`, `live_state.rs`, `live_sync.rs`, `live_fetch.rs`, `live_details.rs`, and `live_watch.rs` with zero new dependencies or lockfile churn.
- `mise exec -- cargo test -p subspace-session-flow-board --locked` — 16 passed, 0 failed (covering sample fallback, live fleet auto-selection, durable transcripts + diffs, recursive sub-agent & nested sub-session SSE merge, topology fallback, `FleetState` banners, `OpenSessionFlowThread` responder, and `Esc` return emission).
- `mise exec -- cargo clippy -p subspace-session-flow-board --all-targets -- -D warnings` — 0 warnings, 0 errors.
- `mise run architecture` — 43 architecture tests, 4 icon button tests, and 25-package architecture check passed.
- `mise run quality` — 100.0% Quality Score, 0 violations, 0 findings, 0 TQ warnings.
