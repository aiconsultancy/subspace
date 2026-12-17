---
status: done
author: Coding agent for the owner
created: "2026-12-17"
approval:
  by: owner
  date: "2026-12-17"
work-items: []
---

# Intent: Session Flow Space

Back to [change records](../README.md).

## Problem and reason to act

The owner's validated request (16–17 December 2026, refined through an interactive
GPUI prototype):

> Create a read-only Space for Subspace Desktop using `gpui-flow` to show fleet
> sessions as a hierarchical tree flow diagram: Rear Admiral linked to two or
> more Captains, linked to Crew, with Captain and Crew sub-agents and nested
> sub-sessions represented inline as distinct slim single-line mini nodes.
> Support both viewing All sessions (filtered by age) and following individual
> IRC/Slack/Teams conversation threads, clicking through to durable full
> transcripts with four detail levels (including file diffs, tool call details,
> and thinking), reading transcripts directly in the Inspector sidebar or full
> reading pane with `Esc` back-navigation, watching active sessions stream live,
> and jumping straight from a Channels (IRC) thread into Session Flow.

Today a fleet operator has separate views that do not connect the full picture:

- **Fleet Console** shows fleet topology, live status, and recent task outcomes,
  not full multi-agent conversation trees or complete transcripts.
- **Channels** shows IRC messages between humans and officers, not how work
  fans out from Rear Admiral through Captains into Crew, sub-agents, and nested
  sub-sessions.
- **AgentsView** and paired **OpenCode** views list sessions flatly rather than
  showing the causal conversation graph across the fleet hierarchy.

**Reason to act now.** The interactive desktop prototype has been validated live
by the owner across graph layout, recursive sub-agent/sub-session nodes, thread
slicing, four-level transcripts with unified diffs, sidebar transcript controls,
and `Esc` history navigation. Stargate already holds the underlying correlation
tables (`jobs`, `FleetLedger`, `CrewState`) and OpenCode V2 HTTP/SSE primitives
(`session.list`, `message.list`, `session.diff`, `ActivityProjector`), enabling
an end-to-end production build without cross-user SQLite hacks or external
AgentsView coupling.

## Affected users and systems

- **Fleet operators** using `subspace-desktop` to inspect, trace, and monitor
  autonomous fleet conversations across Rear Admiral, Captains, Crew,
  sub-agents, and nested sub-sessions.
- **`stargate`** (fleet backend): operator-only Fleet API v1 endpoints for
  conversation/session flow graphs, durable `SessionHistory`-backed transcripts,
  OpenCode V2 `session.diff` file diffs, OpenCode child sub-session live SSE
  streaming, `crewTurns.originInputID`, and Teams `replyParent` thread roots.
- **`subspace-desktop`**:
  - `clients/fleet` (`subspace-client-fleet`): Session Flow HTTP/SSE client
    multiplexed onto the single per-fleet `Feed` stream plus the cross-Space
    `OpenSessionFlowThread` navigation contract.
  - `spaces/session-flow`: live fleet wiring, sample-only fallback when zero
    fleets are configured, `arrived_from` return to Channels, and graduation to
    default release builds (`default_enabled: false` in Settings).
  - `spaces/irc` (Channels): **View in Session Flow** thread header action with
    `Esc` returning back to the originating IRC thread.

## Desired outcome and success measures

Tracing and walking multi-agent conversations across the fleet command hierarchy
is a differentiating core capability of Subspace's fleet observability. The
change invests bespoke effort in the cross-agent correlation engine and flow
graph while reusing `gpui-flow` for canvas rendering and Stargate's existing
`SessionHistory`, `FleetLedger`, `CrewState`, and `ActivityProjector` layers.

**Desired outcome:**

- A strictly read-only native Space (**Session Flow**) shipped in default
  `subspace-desktop` release builds (disabled by default in Settings) backed by
  live Stargate fleets.
- Renders both **All sessions** (age-filtered `1h`, `6h`, `24h`, `7d`, `All`)
  and **Conversation threads** extracted from IRC (`+draft/reply` / `msgid`),
  Slack (`thread_ts`), and Teams (`replyToId` / `activity.id`), slicing
  long-running officer sessions down to one thread on demand.
- Represents **sub-agents** (`inset` rail) and nested **sub-sessions** (`flush`
  accent + `↳`) inline as distinct slim single-line mini nodes laid out
  recursively (no leaf assumption at depth 1) and also inspectable in a focused
  sub-view.
- Provides four transcript detail levels (**Summary**, **Compact**, **Detailed**,
  **Everything** — covering thinking blocks, full tool call inputs/outputs, and
  inline unified file diffs) both inside the optional **Sidebar transcript**
  panel and in the full reading-width tab, with quick `s` / `Enter` / `1`–`4` /
  `Esc` history navigation and live streaming for active OpenCode sessions.
- Uses Stargate's `SessionHistory` abstraction so OpenCode agents deliver full
  transcripts, diffs, recursive child sessions, and live streams while Claude
  and Pi Durable agents gracefully surface transcripts without failing when
  diffs or live child streams are unavailable.
- Shows the **Aurora Demo Fleet** only as a clearly labelled sample fallback
  when zero fleets are configured (matching Fleet Console), automatically
  preferring configured live fleets whenever present.
- Provides a **View in Session Flow** action on fleet-backed **Channels (IRC)**
  threads that navigates straight to the matching thread and returns via `Esc`.

**Success measures:**

1. Connected to a live Stargate fleet with `api.sessionFlow` enabled, an
   operator sees the real Rear Admiral → Captains → Crew → sub-agent →
   sub-session graph, filters by age or thread, and walks hops end-to-end.
2. Selecting any historical session (beyond Stargate's 16-turn RAM buffer) loads
   its durable transcript across all four detail levels, including unified file
   diffs for OpenCode edits, both in the sidebar and full reading pane.
3. Active OpenCode root, Crew, and child sub-agent sessions stream new thinking,
   tool calls, and text live over the fleet's single multiplexed SSE connection.
4. Clicking **View in Session Flow** on a fleet thread in Channels opens that
   thread directly in Session Flow, and pressing `Esc` returns to Channels.
5. No interactive mutation controls exist anywhere in Session Flow, officer
   Unix sockets return `404` on all Session Flow endpoints, and `api_backend:
   "none"` builds remain cleanly isolated.

## Constraints and exclusions

- **Read-only boundary.** Session Flow only observes and inspects; it never
  sends prompts, steers turns, cancels work, or mutates fleet state.
- **Shared domain language.** Defined in [docs/glossary.md](../../glossary.md):
  *Session Flow*, *Conversation thread*, *Agent session*, *Turn*, *Sub-agent*,
  and *Sub-session*.
- **No direct cross-user SQLite scraping.** Stargate serves OpenCode history,
  child sessions, and diffs over OpenCode V2's HTTP/SSE API (`SessionHistory` +
  `session.diff`), never by reading foreign OS users' `opencode.db` files.
- **Security and isolation.** All Stargate Session Flow endpoints are
  operator-only (bearer auth, private networks or private Unix socket,
  `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`), return hard
  `404` on officer Unix sockets, respect the 8-stream gateway SSE cap, and omit
  prompt/transcript bodies from logs and `Debug` representations.
- **Stargate config guardrail.** Per `stargate/AGENTS.md`, the new Session Flow
  API capability starts behind an off-by-default Stargate config flag
  (`api.sessionFlow`) advertised via `gateway.features`.
- **Desktop architecture and release rules.** Graduated into default release
  builds (`default_enabled: false` in Settings), passes `check-architecture.py`,
  `rustqual` (0 new findings/violations), `docs/spaces-audit.md` contract
  inventory checks, and `api_backend: "none"` tests.
- **Exclusions:**
  - Interactive session control (chatting, steering, stopping, or dispatching).
  - Replacing Fleet Console, Channels, or AgentsView.
  - Requiring AgentsView as a runtime dependency of Stargate or Session Flow.
  - Duplicating durable transcript storage on the desktop.

## Evidence and resolved decisions

### Observed repository evidence

- **Stargate OpenCode V2 integration (`stargate/main`):**
  - `src/backends/opencode/opencode-history.ts` (`OpenCodeHistory`) already
    implements `SessionHistory` via `@opencode/client@2.3.2` (`session.get`,
    `session.list({ parentID })`, `message.list`), with `dashboard-source.ts`
    enforcing ancestor scope up to `MAX_DEPTH = 8`.
  - `@opencode/protocol@2.3.2` (`dist/groups/session.js:377-396`) already
    exposes `GET /api/session/:sessionID/diff` (`FileDiff.Info[]`), unused in
    Stargate today.
  - `src/backends/claude/history.ts` and `src/backends/pi/pi-history.ts`
    already implement `SessionHistory` for Claude and Pi Durable.
  - `src/coordination/fleet/ledger.ts` (`FleetLedger.fleet_results`),
    `src/gateway/store-schema.ts` (`jobs`), and
    `src/coordination/crew/execution/state.ts` (`tasks.originInputID`) already
    persist cross-agent dispatch and thread lineage; `crewTurns` in
    `member-activity.ts` only needs `originInputID` projected.
  - `src/transports/teams/registration.ts:545` still sets `incoming.thread =
    activity.id` without `replyParent`, whereas `backend.ts:39` emits `;r=` for
    IRC only — adding `replyParent = activity.replyToId` and emitting `;r=` for
    Teams preserves delivery/presence while giving Teams canonical thread roots.
  - `src/backends/opencode/activity-projector.ts` already projects all 18
    granular OpenCode V2 live events; `TurnCollector` and
    `CrewActivityCollector` currently drop child `sessionID` events and omit
    officer `sessionId`/`inputId`.
- **Desktop integration (`subspace-desktop`):**
  - `clients/fleet/src/navigation.rs` (`OpenCrewDiff`) provides the exact
    cross-Space contract pattern between `spaces/irc` and another Space via
    `DashboardEvent::Navigate` and `ReturnPoint`.
  - `spaces/irc/src/view/inspector/thread.rs:143-174` (`origin`) renders the
    Thread inspector header reused by both Channels and Comms with `channel`,
    `fleet_id`, `thread.root_id`, and `back::place(buffer)` already in scope.

### Decisions resolved by the owner (17 December 2026)

1. **Release gating (`a2`):** Graduate Session Flow into default release builds,
   disabled by default in Settings (`default_enabled: false`).
2. **Sample / offline fallback (`b1`):** Show Aurora Demo Fleet only as a
   sample fallback when zero fleets are configured (matching Fleet Console).
3. **Channels (IRC) integration (`c1`):** Include the **View in Session Flow**
   thread header button and `Esc` return to Channels in this delivery.
4. **Backend harness coverage (`d1`):** Route durable transcripts through
   Stargate's `SessionHistory` abstraction (full diffs, recursive sub-agents,
   and live streaming for OpenCode; graceful transcript display for Claude and
   Pi Durable).
