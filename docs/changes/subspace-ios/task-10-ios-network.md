---
from: delivery.md
status: draft
created: "2026-12-08"
approval:
  by: null
  date: null
depends-on:
  - task-08-client-proxies.md
  - task-09-ios-pairing.md
work-items: []
---

# Task 10: Network modes, TailscaleKit and embedded pairing

## Objective and coverage

Network modes, TailscaleKit and embedded pairing. Covers REQ-04 step 1, REQ-05 and leaving the tailnet on revocation (REQ-09). Starts once specification question 7 is answered.

## Scope and prerequisites

`subspace-ios/Subspace/Network`, a pinned libtailscale build, and the Rust
follow-ups below in `subspace-desktop/clients`.

## Work

- [ ] Automatic, Existing network and Embedded modes as REQ-05 describes, with TailscaleKit built from a pinned commit and its privacy manifest audited. Join Headscale with the link's key before redemption, and leave the tailnet on revocation.

## Rust follow-ups from task 08

Task 08 gave the clients SOCKS5 routes but left two pieces for this task,
which owns them. The agent implementing task 10 does both, in the shared
clients, before the Swift work depends on them.

- [ ] **A routed pairing agent.** `pairing_agent` uses only Desktop's
      CONNECT helper. Embedded pairing (REQ-04 step 1) needs the same
      exchange on a SOCKS5 route, built with the route's TLS.
- [ ] **One typed failure for Automatic.** REQ-05 falls back to the
      embedded node only on a DNS, connect or timeout failure, never on a
      certificate error, HTTP 401 or 403, or an IRC login failure. The API
      client reports all of the first group, and certificate errors, as
      `Error::Network`; only a refused SOCKS5 route has its own
      `Error::ProxyRefused`. Give the host a failure kind that tells
      unreachable (DNS, connect, timeout), certificate and proxy refusal
      apart, on reads and writes over both API transports and on the IRC
      connection.

## Acceptance and verification

- [ ] Enable `testA05…` in `subspace-ios/SubspaceUITests/NetworkAcceptanceTests.swift`, wiring fakes into `FixtureEnvironment` and removing its skip. The fake API returns 401 over the existing network, and the embedded node must not start.
- [ ] A-05 on the simulator with fakes and on a device (runbook §6).
- [ ] A-01 and A-02 on a device (runbook §1 and §2).
- [ ] A-19 scenario in `PairingAcceptanceTests`, which task 09 enables with this task's embedded node.
- [ ] Desktop's embedded network still works against a live libtailscale endpoint (moved from task 08).

## Evidence

None yet.
