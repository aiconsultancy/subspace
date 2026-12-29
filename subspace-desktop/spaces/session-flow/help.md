# Session Flow guide

## Overview

Session Flow is a strictly read-only Space that visualises fleet sessions and
thread-rooted conversations as an interactive hierarchy built with `gpui-flow`.
It maps Rear Admiral, Captains, Crew, direct sub-agents, and nested
sub-sessions across IRC, Slack, and Teams threads, with four-level transcripts,
inline file diffs, and live streaming for active OpenCode sessions.

Enable **Session Flow** under **Settings > Spaces**, then choose **Session
Flow** in the Space switcher. Open **Help** in **Commands**, or press `?` while
the Space has focus.

## Before you start

Configure a Stargate fleet and operator API token under **Settings > Fleets**
(or sign in to an initiative with an assigned fleet). On Stargate, enable
`api.sessionFlow: true` in the Fleet API configuration to expose correlated
session graphs, durable transcripts, and file diffs.

- When one or more live fleets are configured, Session Flow selects the first
  ready fleet automatically.
- When no fleets are configured, Session Flow falls back to **Aurora Demo
  Fleet** (`sample` badge) with zero network requests so you can explore the
  interface offline.
- When connected to an older Stargate gateway without `api.sessionFlow`,
  Session Flow falls back gracefully to live fleet topology from the Fleet API.

## Main view

The left **Session Flow** navigator lists configured **Fleets**, the **All
sessions** view, and correlated **Threads** (`IRC`, `Slack`, and `Teams`) within
the active age window.

The central canvas renders the fleet command hierarchy:

- **Rear Admiral**, **Captains**, and **Crew** appear as full cards linked by
  dispatch and task edges.
- Direct **sub-agents** branch to the right as slim single-line mini nodes with
  an inset accent rail; nested **sub-sessions** spawned by sub-agents branch
  further right with a distinct flush accent and `↳` marker.
- Selecting a **Thread** isolates the participating agents, hand-off edges, and
  sub-agents for that thread while keeping the option to inspect the full
  long-running session.
- Pan by dragging the canvas, zoom with `Cmd+Scroll` or pinch, and click **Fit**
  to re-centre the graph.

## Toolbar and filters

| Control | What it does |
| --- | --- |
| **1h / 6h / 24h / 7d / All** | Filter sessions and threads by conversation age window. |
| **Previous hop / Next hop** | Step along the conversation graph in deterministic order (`[` / `]`). |
| **Sidebar transcript** | Toggle the scrollable four-level transcript directly inside the right Inspector dock. |
| **Sub-agents** | Show or hide inline sub-agent and nested sub-session mini nodes on the main canvas. |
| **Fit** | Fit the active graph to the viewport. |
| **Back** | Return to the previous tab, thread scope, or originating Space (`Esc`), such as Channels. |
| **Summary / Compact / Detailed / Everything** | Choose transcript detail level (`1`–`4`) in the transcript toolbar or Inspector sidebar. |
| **Thread turns / Full session** | When following a thread, slice a long-running session down to that thread's turns or view all turns. |

## Details

Selecting any node populates the right-hand Inspector with session metadata
(session ID, backend, model, data source, transcript counts, thread badge, and
ship), clickable **Conversation hops**, **Sub-agents / Sub-sessions**, and
either a compact **Latest activity** preview or the full **Sidebar transcript**
with inline detail controls:

1. **Summary (`1`)**: Prompts and replies with a per-turn rollup of hidden tool
   calls, edits, and thinking blocks (no code).
2. **Compact (`2`)**: Prompts, replies, single-line tool summaries, and edited
   file pills (no diffs or thinking).
3. **Detailed (`3`)**: Full tool call inputs/outputs and inline unified file
   diffs without thinking blocks.
4. **Everything (`4`)**: Thinking blocks, full tool call inputs/outputs, and
   inline unified file diffs.

Open the full reading-width **Transcript** tab via `Enter` or **Full
transcript**, or jump straight into **Summary** with `s`. In Channels, fleet
channel threads also offer **View in Session Flow** in the Thread tab header,
which isolates the matching thread and returns to Channels on `Esc`.

## Actions

Session Flow is strictly read-only. It provides navigation and inspection
actions only — no prompts, approvals, cancellations, or mutations can be
dispatched from this Space. Active OpenCode sessions stream updates live over
the fleet's shared event stream without opening a second connection.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Double-click` / `s` | Open quick summary of the selected node |
| `Enter` | Open full reading transcript of the selected node |
| `Esc` | Return to previous tab, thread scope, or originating Space |
| `1` – `4` | Switch transcript detail: Summary, Compact, Detailed, Everything |
| `[` / `]` | Step to previous or next conversation hop |
| `Scroll` / `Drag` | Pan the session graph |
| `Cmd+Scroll` / `Pinch` | Zoom towards cursor |
| `Hold T` | Trace connected conversation links |

## Settings

Session Flow ships in default builds disabled by default. Turn it on or off
under **Settings > Spaces**. Fleet endpoints and operator tokens are managed
under **Settings > Fleets**; Session Flow never stores transcripts, diffs, or
tokens in its own settings or on disk.

## Troubleshooting

- **Sample mode banner**: No Stargate fleets are configured yet. Configure a
  fleet and operator token in **Settings > Fleets**.
- **No token / Token refused / Forbidden**: Save or refresh an operator Fleet
  API token for the fleet in **Settings > Fleets**. Officer tokens are refused
  on Session Flow endpoints.
- **Topology fallback banner**: The connected Stargate gateway does not enable
  `api.sessionFlow`. Enable `api.sessionFlow: true` on Stargate to load
  correlated threads, durable transcripts, and file diffs.
- **Unreachable**: Confirm the Stargate Fleet API is running and reachable from
  this computer, then reload the Space.

## Limits

- Strictly read-only: no write controls or agent tools are exposed.
- Unified file diffs and live child sub-session streams require an OpenCode
  backend; other backends show durable transcripts cleanly without diffs.
- Durable transcript pages and session diffs are bounded server-side (`64` files
  / `2 MiB` per session diff; paginated transcripts) and kept in memory only.
- Nested sub-sessions are traversed up to depth `4` to guard against cycles.
