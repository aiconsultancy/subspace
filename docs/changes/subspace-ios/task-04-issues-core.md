---
from: delivery.md
status: ready
created: "2026-12-08"
approval:
  by: Jack
  date: "2026-12-08"
depends-on:
  - task-01-api-client-split.md
work-items: []
---

# Task 04: Shared issue logic

## Objective and coverage

Shared issue logic. Covers REQ-06, REQ-11.

## Scope and prerequisites

A new crate `subspace-desktop/spaces/issues/crates/core` (`subspace-issues-core`) and `subspace-desktop/spaces/issues`.

## Work

- [ ] Move the GPUI-free modules of `spaces/issues` into the new crate: `model.rs`, `listing.rs`, `filters.rs`, `scope.rs`, `sync.rs`, `markdown/rewrite.rs` and the GPUI-free parts of `editing/properties*.rs`, with their tests.
- [ ] Change `spaces/issues` to use the new crate. Leave GPUI code where it is.
- [ ] The new crate depends only on `subspace-api-client` without its `gpui` feature, once task 01 has landed; until then, on its model types only.

## Acceptance and verification

- [ ] `cargo check -p subspace-issues-core --target aarch64-apple-ios` succeeds once task 01 has landed.
- [ ] `make check` and `make test` pass in `subspace-desktop/`.

## Evidence

None yet.
