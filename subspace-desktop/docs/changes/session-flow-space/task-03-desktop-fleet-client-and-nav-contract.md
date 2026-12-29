---
from: delivery.md
status: done
created: "2026-12-17"
approval:
  by: owner
  date: "2026-12-17"
depends-on:
  - task-02-stargate-session-flow-api-and-streaming.md
work-items: []
---

# Task 03: Desktop `clients/fleet` Session Flow client and navigation contract

## Objective and coverage

Add the forward-compatible Stargate Session Flow HTTP client, capability check,
single-`Feed` live activity integration, and cross-Space
`OpenSessionFlowThread` navigation contract to `subspace-client-fleet`
(`REQ-05`, `REQ-11`, `REQ-12`).

## Scope and prerequisites

- **Repository & worktree:** `subspace-desktop` worktree `feat/session-flow-space`.
- **Bounded files:**
  - `clients/fleet/src/session_flow.rs` & `clients/fleet/src/session_flow/read.rs`
    (models omitting `Debug` on content, `#[non_exhaustive]`, `#[serde(other)]`,
    blocking `FleetClient` reads using `get_json` with explicit byte caps).
  - `clients/fleet/src/feed.rs` & `clients/fleet/src/service.rs`
    (`supports_session_flow(fleet_id)` checking `gateway.features` for
    `"api.sessionFlow"`).
  - `clients/fleet/src/navigation.rs` (`SessionFlowNavigation` `"session-flow"@1`
    and `OpenSessionFlowThread` `"open-thread"` with percent-encoded route codec
    `subspace-session-flow://thread?fleet=...&transport=...&channel=...&root=...`).
  - `clients/fleet/src/lib.rs` (public re-exports) and unit/fixture tests.
- **Constraints:** Respect `check-architecture.py` (`clients` depends only on
  `clients` and `subspace-framework`), never open a second SSE stream per fleet,
  and pass `rustqual` (0 new findings/violations).

## Work

- [x] Define forward-compatible Session Flow DTOs in `clients/fleet/src/session_flow.rs`
      with no `Debug` on prompts, replies, thinking, tool payloads, or diffs.
- [x] Implement `FleetClient::session_flow`, `session_transcript`, and
      `session_diff` using `get_json` and `Cache-Control: no-store`.
- [x] Add `FleetApi::supports_session_flow` capability helper.
- [x] Add `SessionFlowNavigation` / `OpenSessionFlowThread` route builder and
      parser in `clients/fleet/src/navigation.rs` (matching `OpenCrewDiff`).
- [x] Add unit tests for serde forward-compatibility, redacted `Debug`, HTTP
      routes/404/401/byte-cap handling, and navigation URL round-trips.

## Acceptance and verification

- [x] `mise exec -- cargo test -p subspace-client-fleet --locked`,
      `cargo clippy -p subspace-client-fleet --all-targets -- -D warnings`,
      and `mise run architecture` all exit 0 (full `mise run quality` re-checked
      after Tasks 04–05 consume the new public client methods).

## Evidence

- `mise exec -- cargo test -p subspace-client-fleet --locked` — 146 passed, 0 failed (covers forward-compatible serde, redacted `Debug`, `no-store` + Bearer + `404`/`401` + traversal rejection, `supports_session_flow`, and `OpenSessionFlowThread` round-trips).
- `mise exec -- cargo clippy -p subspace-client-fleet --all-targets -- -D warnings` — 0 warnings, 0 errors.
- `mise run architecture` — 43 architecture tests, 4 icon button tests, and 25-package architecture check passed.
