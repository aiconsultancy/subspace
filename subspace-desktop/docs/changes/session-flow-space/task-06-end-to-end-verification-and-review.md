---
from: delivery.md
status: done
created: "2026-12-17"
approval:
  by: owner
  date: "2026-12-17"
depends-on:
  - task-02-stargate-session-flow-api-and-streaming.md
  - task-05-desktop-channels-thread-link-and-graduation.md
work-items: []
---

# Task 06: End-to-end verification and visual captures

## Objective and coverage

Verify the integrated Stargate backend and Subspace Desktop client end-to-end
and capture and visually inspect Twilight Two fixture screenshots of Session
Flow (`REQ-01`..`REQ-12`).

## Scope and prerequisites

- **Repositories:** `stargate` (`feat/session-flow-api`) and `subspace-desktop`
  (`feat/session-flow-space`).

## Work

- [x] Run headless integration tests exercising `subspace-client-fleet` and
      `SessionFlow` against a local mock Stargate Session Flow server
      (graph load, thread slicing, 4 detail levels, unified diffs, live SSE
      streaming for officer, crew, sub-agent, and nested sub-session turns,
      older-gateway fallback, zero-fleet sample mode, and Channels → Session
      Flow → `Esc` return).
- [x] Run Stargate formatting, strict TypeScript, Oxlint, architecture checks,
      and domain test suites.
- [x] Run Subspace Desktop formatting, tests, `no_backend_build`,
      `--no-default-features`, Clippy (`-D warnings`), architecture, board docs,
      docs index, licence policy, dependency audit, packaging scripts, and
      `rustqual`.
- [x] Capture and visually inspect Twilight Two fixture screenshots and Capn
      review cards for sample mode (graph + sidebar transcript with detail
      controls, full reading transcript with unified diffs, isolated thread
      focus) and live-fleet topology fallback mode.

## Acceptance and verification

- [x] Requirements `REQ-01`..`REQ-12` and acceptance examples `EX-01`..`EX-08`
      pass all automated checks and visual fixture verification.

## Evidence

- Stargate: `make format`, `make typecheck`, `make lint`, `tests/architecture.test.ts`,
  `tests/api-v1-session-flow.test.ts`, `tests/session-flow-correlate.test.ts`,
  `tests/crew-turns.test.ts`, `tests/teams-registration.test.ts`, and affected
  domain suites pass.
- Subspace Desktop: `mise run fmt-check`, workspace/crate `cargo test --locked`,
  `no_backend_build`, `cargo clippy --workspace --all-targets -- -D warnings`,
  `mise run architecture`, `mise run board-docs`, `mise run docs-index`,
  `mise run licence-check`, `mise run audit`, `scripts/test-package-products.sh`,
  and `mise run quality` (`100.0%`, 0 findings) pass.
- Twilight Two fixture captures and Capn review cards are stored under
  `docs/changes/session-flow-space/evidence/`.
