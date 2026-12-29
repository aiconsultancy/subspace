---
from: spec.md
status: approved
created: "2026-12-17"
approval:
  by: owner
  date: "2026-12-17"
work-items: []
---

# Delivery: End-to-End Session Flow (Stargate + Subspace Desktop)

## Outcome and scope

Ship the real, production-backed **Session Flow** Space across `stargate` and
`subspace-desktop`, covering `REQ-01` through `REQ-12`:

1. **Stargate backend (`stargate`, new worktree `feat/session-flow-api`):**
   - Operator-only Session Flow Fleet API v1 endpoints behind off-by-default
     `api.sessionFlow` config flag (advertised via `gateway.features`), hard
     `404` on officer Unix sockets.
   - Cross-agent conversation & thread correlation across `jobs`, `FleetLedger`,
     `CrewState` (exposing `originInputID` on `crewTurns`), Teams `replyParent`
     / `;r=`, and `SessionHistory` (OpenCode V2 HTTP, Claude, Pi Durable).
   - Durable paginated transcripts + OpenCode V2 `session.diff` file diffs.
   - Live OpenCode child sub-agent / nested sub-session SSE streaming on the
     existing `/api/v1/events` stream.
2. **Subspace Desktop (`subspace-desktop`, worktree `feat/session-flow-space`):**
   - `clients/fleet`: forward-compatible `session_flow` HTTP client, single-`Feed`
     SSE multiplexing, capability detection (`api.sessionFlow`), and
     `OpenSessionFlowThread` navigation contract in `navigation.rs`.
   - `spaces/session-flow`: live Stargate data wiring, live SSE streaming into
     graph + sidebar + full transcript, Aurora Demo Fleet demoted to sample-only
     fallback when zero fleets are configured, `arrived_from` / `Esc` return.
   - `spaces/irc`: **View in Session Flow** action in `view/inspector/thread.rs`.
   - Graduation out of `unreleased-spaces` into default release builds
     (`default_enabled: false` in Settings) + `docs/spaces-audit.md` update.

**Exclusions:** No mutation controls, no AgentsView runtime coupling, no direct
cross-user `opencode.db` reads, no automatic release tagging or push without
explicit owner authorization.

## Implementation approach

### Bounded contexts and data flow

```text
┌──────────────────────────┐
│  OpenCode V2 HTTP & SSE  │ read  ┌──────────────────────────┐       ┌──────────────────────────┐
│  session, message, diff  │──────▶│                          │ HTTP  │   Desktop fleet client   │
└──────────────────────────┘       │                          │──────▶│  Single Feed per fleet   │
                                   │  Stargate Fleet API v1   │  SSE  │   Navigation contract    │
┌──────────────────────────┐       │   Operator bearer auth   │──────▶│                          │
│     Stargate stores      │ join  │    Officer socket 404    │       └──────────────────────────┘
│ jobs, FleetLedger, Crew  │──────▶│  session flow endpoints  │                     │
└──────────────────────────┘       │   Multiplexed SSE feed   │                     │events
                                   │                          │                     ▼
┌──────────────────────────┐ read  │                          │       ┌──────────────────────────┐
│  Claude & Pi histories   │──────▶│                          │       │ Session Flow & Channels  │
│ SessionHistory adapters  │       └──────────────────────────┘       │gpui flow and transcripts │
└──────────────────────────┘                                          │  Read only, sample mode  │
                                                                      └──────────────────────────┘
```

- **Context ownership (explicit translation boundaries):**
  - **Stargate** owns session ownership/scope enforcement (`MAX_DEPTH = 8`),
    thread-root extraction across transports, cross-agent lineage correlation,
    transcript normalisation across `SessionHistory` adapters, and diff bounds.
  - **`subspace-client-fleet`** owns HTTP/TLS/bearer/proxy transport, byte caps,
    redacted error & model types (no `Debug` on content), the single per-fleet
    SSE `Feed`, and the `session-flow@1/open-thread` cross-Space contract.
  - **`spaces/session-flow`** owns layout, interactive `gpui-flow` rendering,
    4-level detail presentation, sidebar transcript toggle, local history stack,
    and sample-mode fallback — translating `clients/fleet` DTOs at its adapter
    boundary (`live.rs`).
  - **`spaces/irc`** depends only on `clients/fleet`'s `OpenSessionFlowThread`
    contract (never on `spaces/session-flow`).

### Phase 1 — Stargate backend (`stargate`, branch `feat/session-flow-api`)

1. **Lineage & transport fixes (`task-01`):**
   - Project `originInputID` from `CrewState.tasks` through `CrewTurnStore`
     (`src/coordination/crew/reporting/member-activity.ts`) and
     `crewTurnsSchema` (`fleet-status.ts`).
   - Record `replyParent = activity.replyToId` on Teams incoming messages
     (`src/transports/teams/registration.ts`) and emit `;r=<replyParent>` in
     `sourceLine()` (`src/backends/backend.ts`) for both `irc` and `teams`,
     leaving `job.thread` untouched so Teams delivery/presence stay intact.
   - Add a read-only correlation builder (`src/observability/dashboard/api/v1/session-flow/`)
     joining:
     - `jobs` (`stargate.sqlite`) for channel/thread/`replyParent`/`input`/`pinned_session`
     - `FleetLedger.fleet_results` for Rear Admiral → Captain dispatch edges
     - `CrewReporting.crewTurns` (with `originInputID`) for Captain → Crew edges
     - `SessionHistory.children` (recursive up to depth 4) for Sub-agent &
       Sub-session trees.
2. **Operator-only Fleet API v1 routes & child SSE (`task-02`):**
   - Add off-by-default `api.sessionFlow?: boolean` to Stargate config schema
     (Effect Schema only — no Zod) and advertise `"api.sessionFlow"` in
     `gatewayFeatures` (`features.ts`) when enabled.
   - Add operator-only routes in `v1/server.ts` (all returning hard `404` on
     officer sockets and when `api.sessionFlow !== true`):
     - `GET|HEAD /api/v1/session-flow?age=1h|6h|24h|7d|all` →
       `V1SessionFlowSnapshot` (`fleetName`, `sessions[]` with recursive
       `subagents[]`, `threads[]` with canonical `threadRef`, `participantIds`,
       `edges[]`, `cursor`).
     - `GET|HEAD /api/v1/session-flow/sessions/{sessionId}/transcript?cursor=&limit=&detail=` →
       `V1SessionTranscript` (durable `SessionHistory` turns with prompts,
       thinking, structured tool calls with concise summary + inputs/outputs,
       file edits/diffs, assistant replies, and pagination cursor).
     - `GET|HEAD /api/v1/session-flow/sessions/{sessionId}/diff` →
       `V1SessionDiff` backed by OpenCode V2 `client.session.diff({ sessionID })`
       (capped at 64 files / 2 MiB; empty list on Claude/Pi; `404` for
       unowned sessions).
   - Extend OpenCode live collectors (`opencode/activity.ts` `TurnCollector` and
     `opencode/crew-activity.ts` `CrewActivityCollector`) to pass `sessionId`
     and `inputId`, subscribe to `session.created`, track child `parentID`
     trees, and emit child turns via `TurnActivityLog.child(callId, childId)`
     onto `/api/v1/events` (`agent-activity`), keeping all existing 8-stream
     and 256 KiB per-client queue guards intact.
   - Run `mise run architecture-refresh -- --base "$(git merge-base origin/main HEAD)" --write`
     and `make check` (`typecheck`, `lint`, `bun test`).

### Phase 2 — Desktop Fleet Client & Contract (`subspace-desktop`, `task-03`)

- Add `clients/fleet/src/session_flow.rs` (+ `session_flow/read.rs`):
  - Forward-compatible serde types (`V1SessionFlowSnapshot`,
    `V1SessionTranscript`, `V1SessionDiff`, `V1FlowSession`, `V1FlowThread`,
    `V1TranscriptTurn`, `V1TranscriptItem`, `V1FileEdit`) omitting `Debug` on
    prompt/reply/thinking/tool/diff bodies.
  - Blocking `FleetClient` methods (`session_flow(age)`, `session_transcript(id, cursor)`,
    `session_diff(id)`) using `get_json` with explicit byte limits and
    `Cache-Control: no-store`.
  - `FleetApi::supports_session_flow(fleet_id)` checking `gateway.features` for
    `"api.sessionFlow"` (mirroring `supports_crew_diffs`).
  - Reuse `FleetApi::watch_activity` + `ActivityJoin` on the fleet's single
    `Feed` stream for live turn/sub-session streaming (zero extra SSE streams).
- Add `SessionFlowNavigation` (`"session-flow"@1`) and `OpenSessionFlowThread`
  (`"open-thread"`) to `clients/fleet/src/navigation.rs` with route codec
  `subspace-session-flow://thread?fleet=...&transport=...&channel=...&root=...`
  (percent-encoding all components).

### Phase 3 — Session Flow Space Live Wiring (`subspace-desktop`, `task-04`)

- Wire `spaces/session-flow/src/live.rs` + `lib.rs` to:
  - Auto-select the first ready configured live fleet on startup; display
    **Aurora Demo Fleet** only when zero fleets are configured (badged `sample`
    with a quiet setup hint, issuing zero network calls).
  - Fetch `session_flow(age)` off-thread (`cx.background_spawn`), lazy-fetch
    durable `session_transcript` + `session_diff` on selection/open with
    in-memory per-session cache and generation guards against stale responses,
    and attach `FleetApi::watch_activity` + `ActivityJoin` for active sessions.
  - Fall back gracefully to `FleetSnapshot` live topology with a quiet status
    note when connected to an older Stargate without `api.sessionFlow`, and
    render actionable `FleetState` banners (`NoToken`, `TokenRefused`,
    `Forbidden`, `AddressChanged`, `StoreUnavailable`, `Unreachable`).
  - Implement `Dashboard::contracts()` (`Declaration::responds::<OpenSessionFlowThread>()`),
    `Dashboard::arrived_from(origin)`, and pop back via
    `DashboardEvent::Return(origin)` when pressing `Esc` with an empty local
    navigation stack.

### Phase 4 — Channels (IRC) Button & Release Graduation (`subspace-desktop`, `task-05`)

- `spaces/irc`:
  - Declare `Declaration::requests::<OpenSessionFlowThread>()` in `issues.rs`.
  - Add **View in Session Flow** action in `spaces/irc/src/view/inspector/thread.rs`
    (`origin` bar), shown only when `fleet_id.is_some()` and
    `contracts::navigation_target(crate::ID, MessageKey::request::<OpenSessionFlowThread>(), cx).is_some()`,
    passing `fleet_id`, `channel`, `thread.root_id`, and `back::place(buffer)`.
- Product graduation:
  - Move `subspace-session-flow-board` into default release builds in
    `products/subspace/Cargo.toml`, `products/subspace/src/main.rs`,
    `products/descriptor/Cargo.toml`, `products/descriptor/src/lib.rs`
    (`board("session-flow", false)` — default off in Settings), and remove
    `session-flow` from `unreleased-spaces` and `scripts/product.sh:UNRELEASED_FEATURES`.
  - Update `docs/spaces-audit.md` (`## Declared contracts`) with both
    `session-flow@1/open-thread` rows.
  - Verify `api_backend: "none"` builds keep Session Flow cleanly in sample
    mode with zero API calls (`tests/no_backend_build.rs`).

## Acceptance criteria

- [ ] `REQ-01`, `REQ-02`: Stargate Session Flow endpoints enforce operator-only
      bearer auth, `GET`/`HEAD` only, `Cache-Control: no-store`, off-by-default
      `api.sessionFlow` gating, `MAX_DEPTH = 8` scope enforcement, and hard
      `404` on officer Unix sockets.
- [ ] `REQ-03`, `REQ-04`: Stargate correlates IRC, Slack, and Teams threads
      across Rear Admiral → Captains → Crew (`originInputID`) → recursive
      sub-agents/sub-sessions, serves durable `SessionHistory` transcripts
      (OpenCode, Claude, Pi), and returns OpenCode V2 `session.diff` patches.
- [ ] `REQ-05`: Active OpenCode root, Crew, and child sub-agent sessions stream
      live updates over the single per-fleet `/api/v1/events` SSE connection
      with gap-free `ActivityJoin` and 8-stream compliance.
- [ ] `REQ-06`, `REQ-07`, `REQ-08`: Desktop Session Flow renders real Stargate
      graphs, recursive slim sub-agent/sub-session nodes, four-level sidebar
      and full transcripts with diffs/thinking, and `Esc` history navigation.
- [ ] `REQ-09`, `REQ-11`: Live fleets take over automatically; zero configured
      fleets (and `api_backend: "none"`) fall back cleanly to `sample` mode
      with zero HTTP calls; Session Flow compiles into default release builds
      with `default_enabled: false`.
- [ ] `REQ-10`, `REQ-12`: Channels (IRC) shows **View in Session Flow** on
      fleet threads when Session Flow is enabled, navigates to the matching
      thread, returns to Channels on `Esc`, and passes `docs/spaces-audit.md`
      and `check-architecture.py`.

## Verification

- **Stargate (`stargate` worktree):**
  - `make check` (`typecheck`, `lint`, `bun test`, including new unit/HTTP/SSE
    tests for correlation, Teams `replyParent`, `session.diff`, child-turn SSE,
    and officer socket `404` isolation).
  - `mise run architecture-refresh -- --base "$(git merge-base origin/main HEAD)"`
- **Subspace Desktop (`subspace-desktop` worktree):**
  - `mise exec -- cargo test -p subspace-client-fleet -p subspace-session-flow-board -p subspace-irc-board -p subspace-descriptor -p subspace --locked`
  - `mise exec -- cargo test -p subspace --test no_backend_build --locked`
  - `mise exec -- cargo clippy --workspace --all-targets -- -D warnings`
  - `mise run architecture`, `mise run licence-check`, and `mise run quality`
    (`rustqual`: 100.0%, 0 new findings/violations).
  - Twilight Two visual captures (`make capture`) of live-fixture Session Flow
    + Channels thread header action + `Esc` return, visually inspected.
- **Cross-repo review:** Fresh read-only code review across both worktrees
  before any commit or PR.

## Dependencies, risks, and release conditions

- **Cross-repo coordination:** Desktop (`clients/fleet`) gracefully checks
  `gateway.features` (`api.sessionFlow`) and `404`, so desktop and Stargate can
  deploy independently in either order without breaking existing fleets.
- **Risk — OpenCode V2 `session.diff` payload size:** Mitigated by bounding
  files/bytes on the Stargate endpoint (`64` files / `2 MiB` max) and enforcing
  byte caps in `clients/fleet` (`get_json`).
- **Risk — Stargate 8-stream SSE cap:** Mitigated by multiplexing live activity
  onto `clients/fleet`'s single per-fleet `Feed` stream and never opening extra
  SSE sockets from `spaces/session-flow`.
- **Risk — Teams delivery regression:** Mitigated by keeping `job.thread`
  unchanged and carrying `replyParent = activity.replyToId` separately for
  `sourceLine` `;r=`, verified by existing + new Teams transport tests.

## Tasks

- [task-01-stargate-correlation-and-teams-thread.md](task-01-stargate-correlation-and-teams-thread.md) (`REQ-03`)
- [task-02-stargate-session-flow-api-and-streaming.md](task-02-stargate-session-flow-api-and-streaming.md) (`REQ-01`, `REQ-02`, `REQ-03`, `REQ-04`, `REQ-05`)
- [task-03-desktop-fleet-client-and-nav-contract.md](task-03-desktop-fleet-client-and-nav-contract.md) (`REQ-05`, `REQ-11`, `REQ-12`)
- [task-04-desktop-session-flow-live-wiring.md](task-04-desktop-session-flow-live-wiring.md) (`REQ-01`, `REQ-05`, `REQ-06`, `REQ-07`, `REQ-08`, `REQ-09`, `REQ-10`)
- [task-05-desktop-channels-thread-link-and-graduation.md](task-05-desktop-channels-thread-link-and-graduation.md) (`REQ-10`, `REQ-11`, `REQ-12`)
- [task-06-end-to-end-verification-and-review.md](task-06-end-to-end-verification-and-review.md) (`REQ-01`..`REQ-12`)
