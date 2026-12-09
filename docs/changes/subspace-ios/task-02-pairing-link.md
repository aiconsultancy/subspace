---
from: delivery.md
status: in-progress
created: "2026-12-08"
approval:
  by: Jack
  date: "2026-12-08"
depends-on: []
work-items: []
---

# Task 02: Pairing link and contract

## Objective and coverage

Pairing link and contract. Covers REQ-02 and the contract text of REQ-03.

## Scope and prerequisites

A new `pairing_link` module in `subspace-desktop/clients/subspace-api`, `subspace-api/README.md`, the invite comment in `subspace-api/src/pairing.ts`, and `docs/headscale.md`.

## Work

- [x] Encode and parse `subspace://pair#…` exactly as REQ-02 describes, with a typed result and typed errors for each rejection.
- [x] Unit tests for every field, a past expiry, an unknown version, non-HTTPS URLs and URL encoding of the invite.
- [x] Update the API contract text and `docs/headscale.md` to allow the link's fragment as the one place an invite travels in a URL.

## Acceptance and verification

- [x] The module's tests pass with `cargo test -p subspace-api-client pairing_link`.
- [ ] The API's `bun test` and the documentation checks pass.

## Evidence

Merged in #221. `cargo test -p subspace-api-client pairing_link` passed with
39 tests, including the shared vectors and the redaction tests. The API README
and `docs/headscale.md` describe the link, and the API's lint and type check
passed. The API's `bun test` is not recorded for this change.
