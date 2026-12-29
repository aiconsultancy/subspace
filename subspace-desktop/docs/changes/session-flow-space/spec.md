---
from: intent.md
status: approved
created: "2026-12-17"
approval:
  by: owner
  date: "2026-12-17"
---

# Specification: Session Flow Space and Stargate Session Flow API

## Scope, terms, and notation

This specification defines the observable behaviour of the read-only **Session
Flow** Space in `subspace-desktop`, its Channels (IRC) thread hand-off, and the
backing operator-only **Session Flow** endpoints and live event streams in
`stargate`.

Domain terms follow [docs/glossary.md](../../glossary.md): *Session Flow*,
*Conversation thread*, *Agent session*, *Turn*, *Sub-agent*, and *Sub-session*.
Requirements use EARS-style functional clauses (`REQ-01`..`REQ-12`) paired with
acceptance examples covering normal, boundary, and failure cases.

### Navigation and drill-down overview

```text
                                ┌────────────────────────────┐        ┌──────────────────────────┐
┌──────────────────────┐        │     Session Flow graph     │ click  │    Sidebar transcript    │
│    Channels (IRC)    │  open  │   All sessions or Thread   │───────▶│     4 detail levels      │
│ Thread header action │───────▶│   Admiral, Captain, Crew   │        │  Syncs with keys 1 to 4  │
└──────────────────────┘        │  Subagent and subsession   │        └──────────────────────────┘
           ▲                    └────────────────────────────┘
           │                                   │
           │                                   │Enter / Full
           │Return                             │
           │                                   ▼
           │              ┌──────────────────────────────────────────┐
           │  Esc back    │         Full reading transcript          │
           ◀──────────────│  Summary, Compact, Detailed, Everything  │
                          │  Thinking, tool payloads, unified diffs  │
                          └──────────────────────────────────────────┘
```

- Start in **Session Flow** directly or arrive from a fleet thread in
  **Channels (IRC)**.
- Click any node on the graph to read its transcript directly in the **Sidebar
  transcript** (with inline detail controls), or drill into the **Full reading
  transcript** tab.
- Press `Esc` to step back along the navigation history stack, including
  returning to Channels when opened from a Channels thread.

## Requirements

### REQ-01: Strictly read-only observation boundary
The Session Flow Space and Stargate Session Flow API SHALL expose read-only
observation (`GET` and `HEAD` HTTP methods only). No UI control, keyboard
shortcut, or API route in Session Flow SHALL send prompts, steer turns, cancel
tasks, dispatch work, or mutate fleet state.

### REQ-02: Operator-only Stargate Session Flow API and isolation
When `api.sessionFlow` is enabled in Stargate configuration:
- Stargate SHALL advertise `api.sessionFlow` in `V1Fleet.gateway.features`.
- Stargate SHALL serve operator-only Session Flow endpoints over the operator
  listener with bearer authentication, `Cache-Control: no-store`, and
  `X-Content-Type-Options: nosniff`.
- When `api.sessionFlow` is disabled (the default), Stargate SHALL omit
  `api.sessionFlow` from `gateway.features` and return `404` on Session Flow
  routes.
- Officer Unix sockets (`fleet-api.sock`) SHALL always return `404` on all
  Session Flow routes and on `/api/v1/events` requests subscribing to Session
  Flow or agent/crew activity streams, regardless of `api.sessionFlow`.
- Requests for a session ID that does not belong to the fleet (verified via
  owned roots or `parentID` ancestry up to depth 8) SHALL return `404`.

### REQ-03: Conversation graph and canonical thread correlation
Stargate SHALL assemble a fleet's conversation flow graph from durable fleet
stores (`jobs`, `FleetLedger`, `CrewState` including `originInputID`) and
connected session histories:
- **Hierarchy:** Rear Admiral → Captains → Crew, plus recursive child
  **Sub-agent** (`depth = 1`) and **Sub-session** (`depth >= 2`, bounded to
  depth 4 on canvas / depth 8 for scope verification) records linked by
  `parentID`.
- **Canonical threads:** Extract unique thread roots for IRC (`+draft/reply`
  root `;r=` falling back to `t=`), Slack (`t=<thread_ts>`), and Teams
  (`replyToId` via `;r=` falling back to `activity.id`), without regressing
  Teams reply delivery or presence tracking.
- **Age filtering:** Support querying/filtering threads and sessions by age
  window (`1h`, `6h`, `24h`, `7d`, `All`), returning both the full long-running
  sessions and thread-scoped edge/participant subsets.

### REQ-04: Durable multi-backend transcripts and OpenCode file diffs
When an operator requests a session's transcript via Stargate's Session Flow API:
- Stargate SHALL read durable history via `SessionHistory` (OpenCode V2 HTTP
  `message.list`, Claude JSONL history, and Pi Durable `CrewReporting` history)
  beyond the 16-turn RAM `ActivityHub` window, with cursor pagination and
  bounded per-item payload caps.
- Transcript turns SHALL include user prompt text (with transport/thread
  identity), thinking/reasoning items, structured tool calls (`name`, concise
  `summary`, `status`, `input`, `output`, optional child `sessionID`), file
  edit diffs where available, and assistant replies.
- For OpenCode sessions, Stargate SHALL expose unified file diffs (path,
  summary/status, `additions`, `deletions`, unified `patch`) via OpenCode V2's
  `GET /api/session/:sessionID/diff` endpoint, bounded by byte and file limits.
- For backends that do not expose per-session diffs (such as Claude or Pi),
  Stargate SHALL return the durable transcript normally with empty diff lists
  rather than failing the request.

### REQ-05: Live streaming over the fleet's single multiplexed SSE feed
When a fleet has active sessions:
- Stargate SHALL stream live OpenCode root officer, Crew, and child sub-agent /
  nested sub-session updates (thinking, tool call lifecycle/payloads, text, and
  turn boundaries) over the existing `/api/v1/events` SSE stream without
  requiring additional per-session SSE connections.
- `subspace-client-fleet` SHALL multiplex Session Flow live subscriptions onto
  the single per-fleet `Feed` connection (respecting Stargate's 8-stream
  gateway limit), handle gap-free cursor join / reconnect refetch, and degrade
  cleanly to polling when SSE is unavailable or busy (`503`).

### REQ-06: Hierarchical graph and distinct sub-agent vs sub-session nodes
In Session Flow's `gpui-flow` canvas:
- Rear Admiral, Captain, and Crew sessions SHALL render as full session cards
  in vertical tiers (`Rear Admiral` → `Captains` → `Crew`).
- Direct **Sub-agents** (`depth = 1`) SHALL render inline to the right of their
  parent as slim single-line mini nodes (`32 px` tall, inset accent rail) and
  attach an outgoing right handle whenever they spawn children.
- Nested **Sub-sessions** (`depth >= 2`) SHALL render further right as a
  distinct slim mini-node type (`32 px` tall, flush accent rail, `↳` indicator,
  distinct edge colour) without overlapping adjacent Captain or Crew groups.
- Operators SHALL be able to toggle inline sub-agent/sub-session visibility on
  the main graph, open a focused sub-view for any parent with children, switch
  between **All sessions** and any **Thread**, and walk hops (`←`/`→`, `[`/`]`).

### REQ-07: Four progressive transcript detail levels
In both the **Full reading transcript** tab and the **Sidebar transcript**
panel, operators SHALL be able to select from four detail levels (mouse click
or keys `1`–`4`), kept synchronised across both surfaces:
1. **Summary (`1`)**: Prompts, assistant replies, and a compact per-turn rollup
   of hidden tool calls, file edits (`+N -M`), and thinking blocks. No code.
2. **Compact (`2`)**: Prompts, replies, single-line summarised tool calls, and
   single-line file edit badges (`path`, summary, `+N -M`). No code or thinking.
3. **Detailed (`3`)**: Full tool call `INPUT`/`OUTPUT` payloads and inline
   colour-coded unified file diffs. Hides thinking blocks.
4. **Everything (`4`)**: All thinking blocks, full tool call inputs/outputs,
   and inline colour-coded unified file diffs.
- When following a thread on a long-running session, operators SHALL be able to
  toggle between **Thread turns** and **Full session** in both the full
  transcript toolbar and the sidebar transcript header.

### REQ-08: Optional sidebar transcript and Escape back-navigation
- Operators SHALL have a persisted **Sidebar transcript** toggle (in the
  toolbar and Inspector header) that displays the selected node's scrollable
  transcript and single-row four-level detail controls directly inside the right
  Inspector sidebar.
- Navigation jumps (graph → sub-agents, graph → transcript/summary, thread
  scope switch, transcript → hop transcript) SHALL push onto a bounded
  navigation history stack so pressing `Esc` (or clicking **Back**) returns to
  the exact prior tab, scope, selection, and detail preference without resetting
  graph pan/zoom.
- Double-clicking a node opens its full transcript when **Sidebar transcript**
  is enabled, or opens its quick **Summary** tab when disabled; `s` jumps to
  Summary and `Enter` opens the full transcript.

### REQ-09: Live fleet selection, graceful degradation, and sample fallback
- When one or more fleets are configured in Subspace (**Settings › Fleets**),
  Session Flow SHALL list those live fleets, default to the first ready live
  fleet, and NOT show the Aurora Demo Fleet.
- When a configured fleet is unreachable, missing a token, refused (`401`/`403`),
  or running an older Stargate without `api.sessionFlow`, Session Flow SHALL
  show a clear status explanation (and fall back to live topology overview when
  connected to an older Stargate lacking `api.sessionFlow`).
- When zero fleets are configured (including `api_backend: "none"` builds with
  no manually configured fleet), Session Flow SHALL display the **Aurora Demo
  Fleet** clearly badged as `sample` with a quiet banner explaining how to
  connect a live fleet, issuing zero network requests.

### REQ-10: Channels (IRC) "View in Session Flow" hand-off and return
- In **Channels (IRC)**, when viewing a Thread inspector for a channel bound to
  a fleet AND the `session-flow@1/open-thread` contract has an active responder
  (Session Flow enabled), Channels SHALL show a **View in Session Flow** action
  in the Thread inspector header (`origin` bar).
- Clicking the action SHALL emit `DashboardEvent::Navigate` with the fleet ID,
  IRC channel, canonical wire thread root (`thread.root_id`), and a
  `ReturnLocation` (`back::place(buffer)`).
- Session Flow SHALL switch to the target fleet, isolate that IRC thread, and
  when the user presses `Esc` at the top of Session Flow's local history stack,
  emit `DashboardEvent::Return` back to the originating Channels thread.
- When Session Flow is disabled in Settings or the IRC channel is not bound to
  a fleet, the action SHALL be hidden.

### REQ-11: Default release build graduation and privacy invariants
- Session Flow SHALL be compiled into default `subspace-desktop` release builds
  (no longer gated behind `unreleased-spaces`) with `default_enabled: false` in
  `products/descriptor`.
- Transcript text, prompts, tool inputs/outputs, file diffs, and bearer tokens
  SHALL never appear in URLs, logs, error values, or `Debug` implementations in
  `clients/fleet` or `spaces/session-flow`.

### REQ-12: Cross-context contract compatibility
- The `session-flow@1/open-thread` contract SHALL live in `clients/fleet`
  (`navigation.rs`), keeping `spaces/irc` and `spaces/session-flow` strictly
  decoupled (`check-architecture.py`), and be documented in
  `docs/spaces-audit.md`.
- All Stargate Session Flow JSON models in `clients/fleet` SHALL use
  forward-compatible serde (`default`, `rename_all = "camelCase"`,
  `#[non_exhaustive]`, `#[serde(other)]`) so future Stargate fields never break
  existing desktop builds.

## Acceptance examples

| ID | Case | Scenario and observable pass condition |
| --- | --- | --- |
| EX-01 | REQ-02, REQ-01 | `GET /api/v1/session-flow` on operator listener with valid bearer returns `200` with `Cache-Control: no-store`; `POST` returns `405`; missing/bad bearer returns `401`; same path on officer `fleet-api.sock` returns `404`; with `api.sessionFlow` unset, operator listener returns `404`. |
| EX-02 | REQ-03, REQ-04 | An IRC `#bridge` thread dispatched from Rear Admiral → Captain → Crew → Sub-agent → Nested Sub-session appears as one correlated `ConversationThread` with all 5 nodes and 4 directed edges; requesting Crew's transcript returns historical turns (>16 turns ago), thinking, tool payloads, and unified file diffs from OpenCode `session.diff`. |
| EX-03 | REQ-03 | A Teams channel reply (`replyToId = root`) stamps `;r=<root>` in `sourceLine` while still delivering replies to the Teams thread cleanly, and groups the root and follow-up turns under one Teams conversation thread. |
| EX-04 | REQ-04 | Requesting a Claude or Pi Durable session's transcript returns its `SessionHistory` turns with empty `diffs: []` and `200 OK` (no error). Requesting a foreign session ID on a shared OpenCode server returns `404`. |
| EX-05 | REQ-05 | While an OpenCode sub-agent streams text and tool calls, the desktop `Feed` receives updates over the single fleet SSE connection and appends them live to the open transcript/sidebar without opening a second SSE connection. |
| EX-06 | REQ-06, REQ-07, REQ-08 | On the desktop graph, clicking a node displays its transcript in the Sidebar with single-row `Summary / Compact / Detailed / Everything` pills; pressing `1`–`4` updates detail immediately; pressing `Enter` opens full reading width; pressing `Esc` returns to the prior view without panning the graph. |
| EX-07 | REQ-09 | With 0 configured fleets (or `api_backend: "none"`), Session Flow loads Aurora Demo Fleet badged `sample` and makes 0 HTTP calls. With ≥1 configured fleet, live fleets are shown and Aurora Demo Fleet is absent. Against an older Stargate lacking `api.sessionFlow`, Session Flow falls back cleanly to live topology with an explanatory note. |
| EX-08 | REQ-10, REQ-12 | On a fleet IRC thread in Channels with Session Flow enabled, **View in Session Flow** opens that fleet and thread in Session Flow; pressing `Esc` returns focus to the same Channels thread. Disabling Session Flow in Settings hides the button. |

## Exclusions and unresolved decisions

- **Excluded:** Prompt/steer/stop controls; AgentsView backend coupling; direct
  cross-user `opencode.db` filesystem scraping; replacing Fleet Console or
  Channels; multi-fleet simultaneous canvases.
- **Unresolved decisions:** None blocking specification approval. Stargate's
  exact config key name (`api.sessionFlow: boolean`, defaulting to `false`) and
  default release flag (`default_enabled: false` in Settings) follow repository
  rules and owner answers (`a2`, `b1`, `c1`, `d1`).

### Board checklist: session-flow

Identity and registration
- [x] ID, title, description and icon are final (`session-flow`, `Session Flow`, `Fleet session graphs and transcripts`, `GitBranch` icon in `products/descriptor` and `spaces/session-flow`)
- [x] Product descriptor and `BoardRegistration` added in `products/descriptor/src/lib.rs` and `products/subspace/src/main.rs`; artwork uses `gpui_kit::IconName::GitBranch` (no custom SVG asset needed)
- [x] `RETAIN_WHEN_DISABLED`: omitted (false) because Session Flow owns no long-running local processes and stops all watches on drop

Layout and UI
- [x] Workspace layout (`workspace::Workspace`): fleet/view/thread list in navigator, graph and transcript tabs in tab strip, age/walk/sidebar/sub-agents/fit controls in toolbar, selected session details and inline transcript in inspector; no redundant Space heading
- [x] One text edge from `workspace::text_edge`; full-pane reading transcript bounded by `workspace::READING_WIDTH_PX`
- [x] Strips line up: main pane starts with tab strip, hairlines align with navigator and inspector dock headers, single 1px edges without doubled borders
- [x] Navigator at the top (Settings › Layout): delegates dock rendering to `workspace::Workspace` so top-strip navigator layout renders views as lozenges cleanly
- [x] Navigator and inspector visibility stored and reported through `Dashboard::docks` and `Dashboard::toggle_dock` with toolbar view toggle while navigator is hidden
- [x] Follows the design guide (`docs/design-guide.md`); verified via Twilight Two fixture captures and Capn review cards
- [x] Custom graph canvas layout using `gpui-flow` (`FlowCanvas` + `MiniMap` + `Controls`) instead of `ListDashboard` because Session Flow displays a hierarchical multi-agent DAG
- [x] Uses GPUI Kit components and `gpui-flow` canvas primitives; no new shared framework UI component added
- [x] Toolbar, status, badge and busy; fleet source, node/edge/streaming counts, zoom, and read-only indicator reported in `Dashboard::status`
- [x] Palette commands registered for view, detail-level, walk, and navigation actions
- [x] Own keys bound in `view_keys(ID)` (`1`–`4`, `s`, `Enter`, `Esc`, `[`, `]`, `f`); `keys` and `help_foot` match bindings
- [x] Menus and dialogs: not applicable because Session Flow is strictly read-only with no modal forms or popovers
- [x] Empty, loading, tokenless, unreachable, and older-gateway states show dedicated status banners and badges (`Topology fallback`, `Sample mode`, auth/token/connection notices)
- [x] `quit_warnings`: not applicable because Session Flow is read-only and starts no user-owned local processes

Settings and configuration
- [x] `settings()` description configured in `products/descriptor` (`default_enabled: false`); no notifications or background-update opt-ins required
- [x] Service connections reuse the shared Settings › Fleets (`FleetApi`) configuration; no separate Space config file needed
- [x] Secret keys: not applicable because bearer tokens are managed solely by `FleetApi` / `TokenStore` and never stored in Space state
- [x] Feature flags: graduated into default release builds (`default_enabled: false` in Settings); Stargate server endpoints opt-in via `api.sessionFlow`

Data caching and refresh
- [x] Stored dock/detail/scope preferences use `prefs` where persisted across sessions
- [x] Framework board storage API: not applicable because Stargate owns durable session history and Session Flow keeps only an in-memory bounded transcript cache (`MAX_CACHED_SESSIONS = 32`)
- [x] Live data preserves the last rendered fleet graph during refreshes without flashing or resetting viewport when topology is unchanged
- [x] Automatic refresh uses `FleetApi` multiplexed SSE stream with background async reads and 5-second fallback polling; nothing blocks the UI thread

Search
- [x] Cmd/Ctrl+F: not applicable because the primary view is a `gpui-flow` node graph without a list search input
- [x] Item search (`/`) and `Opened`: not applicable for graph canvas MVP (thread and hop walking navigate sessions directly)
- [x] Full-text index (`SEARCHABLE`): not applicable because Session Flow does not duplicate Stargate's durable transcript store locally
- [x] Cross-board references (`index_metadata`): not applicable because Session Flow is not indexed in local full-text search

Agent tools, MCP and CLI
- [x] No tools because Session Flow is a read-only visual graph observer over Stargate's existing Fleet API
- [x] App-only tools: not applicable because no agent tools are registered
- [x] Cloud-task subject kinds: not applicable because Session Flow dispatches no cloud tasks
- [x] `docs/mcp.md`: not applicable because no MCP tools are added

Chat context
- [x] `agent_context`: not applicable for initial read-only release (transcripts stay private to operator inspection and are never echoed to chat models automatically)

Notifications and attention
- [x] `notifications::request`: not applicable because Session Flow is strictly passive and raises no desktop notifications
- [x] Process-owned notices: not applicable because Session Flow owns no local processes

Help and docs
- [x] `spaces/session-flow/help.md` follows the 10-section board guide template and passes `mise run board-docs`
- [x] Linked from `docs/README.md` and `docs/subspace/boards.md`, passing `mise run docs-index`

Communicating with other boards
- [x] Publishes/receives `session-flow@1/open-thread` (`OpenSessionFlowThread` in `clients/fleet/src/navigation.rs`), declared via `Declaration::responds::<OpenSessionFlowThread>()` in `SessionFlow::contracts()`, invoked from `spaces/irc`, and documented in `docs/spaces-audit.md`
- [x] Follows only `FleetApi` global state; zero direct crate or state dependency between `spaces/irc` and `spaces/session-flow` (`mise run architecture` verified)

Links, logging and diagnostics
- [x] External navigation uses `open_link` / `arrived_from` / `DashboardEvent::Return`
- [x] Transcript text, prompts, tool payloads, diffs, and bearer tokens are omitted from logs and `Debug` implementations; `diagnostic_config_path` is not applicable because Session Flow has no Space config file

Testing and evidence
- [x] Pure layout, thread parsing, live activity merging, and GPUI headless integration tests live in `spaces/session-flow/src/tests/` and `clients/fleet/src/session_flow/`
- [x] Twilight Two fixture captures and Capn review cards stored under `docs/changes/session-flow-space/evidence/`
