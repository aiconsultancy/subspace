---
from: delivery.md
status: draft
created: "2026-12-08"
approval:
  by: null
  date: null
depends-on:
  - task-01-api-client-split.md
work-items: []
---

# Task 08: SOCKS5 and supplied connections

## Objective and coverage

SOCKS5 and supplied connections. Covers REQ-05.

## Scope and prerequisites

`subspace-desktop/clients/irc` and `subspace-desktop/clients/subspace-api` proxy code.

## Work

- [ ] Accept an authenticated SOCKS5 proxy in both clients, keeping TLS verification against the original host name.
- [ ] Tests against a local SOCKS5 fixture.

## Acceptance and verification

- [ ] Both clients' tests pass; Desktop's embedded network still works.

## Evidence

None yet.
