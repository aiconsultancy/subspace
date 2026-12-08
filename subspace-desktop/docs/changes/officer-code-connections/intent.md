---
status: accepted
author: GPT-6.2 Sol, drafting for the requester
created: "2026-12-07"
approval:
  by: requester
  date: "2026-12-07"
work-items: []
---

# Intent: OpenCode Web and client connections

## Problem and reason to act

Fleet operators should be able to open an officer's existing OpenCode sessions
in Subspace without setting up a second web app or finding the engine's port.
They should also be able to connect the OpenCode CLI or desktop app to that same
engine using information copied from Subspace Settings.

## Affected users and systems

The draft covers operators of Subspace fleets that run OpenCode through
Stargate. The fleet installer configures Caddy, Subspace Desktop opens the
officer's web UI, and OpenCode owns the sessions and client authentication.

## Desired outcome and success measures

- On a fleet with the required private HTTPS and access configuration, setup
  enables OpenCode Web behind Caddy by default. An operator can turn it off.
- An authorised operator can open the selected officer's OpenCode Web UI in
  Subspace and see that officer's sessions. Reuse OfficerCode where it already
  provides this experience.
- In Subspace Settings, an authorised operator can copy the selected officer's
  connection details or pairing information in a form the intended client
  accepts. The CLI and desktop app must each be able to connect from a device
  that can reach the private endpoint. Copying an address that only works in
  Subspace's WebView does not count.

## Constraints and exclusions

- Keep fleet access private and operator-only. Default-on must not publish an
  OpenCode listener, grant new roles or enable a public tunnel. Without the
  prerequisites for private, authenticated access, no route becomes reachable.
- Do not copy an officer's reusable server password or export Subspace's WebView
  grant. Keep any one-time pairing material out of logs and persistent Settings.
  Make clear if an external connection grants full access to the officer's server.
- Do not duplicate the OpenCode service or build a new web UI. Standalone
  Stargate setup is out of scope; reuse the fleet installer and OfficerCode.

## Evidence and scope decision

Current fleet setup, when OfficerCode is configured:

```text
┌──────────────────────┐                ┌───────┐                ┌─────────────────────────┐
│                      │ Private HTTPS  │       │ Loopback HTTP  │                         │
│ Subspace OfficerCode │───────────────▶│ Caddy │───────────────▶│ Officer OpenCode server │
│                      │                │       │                │                         │
└──────────────────────┘                └───────┘                └─────────────────────────┘
```

- [OfficerCode](../officer-code/README.md) already opens the selected officer's
  Web UI in Subspace on macOS. The [fleet setup guide](../../../../docs/headscale.md#officercode)
  describes the private route. It requires explicit configuration today.
- The [OfficerCode Caddy route](../../../../subspace-installer/lib/officer_code.py)
  uses a scoped Subspace cookie, keeps the engine password on the host and blocks
  OpenCode's native pairing endpoints. Copying its current URL alone will not
  connect an external client.
- [OpenCode V2 documents](https://opencode.ai/docs/cli/web/) a single-use link
  for the browser or desktop app, and `opencode --server <url>` with
  authentication for the CLI. [Standalone Stargate pairing](https://github.com/aiconsultancy/stargate/blob/96ef78dd4642bf355cb8fa8877566344ffc33456/docs/pairing.md)
  assumes a reachable OpenCode origin; it does not provision one.

The requester chose "the shortest path to working" when offered the choice
between Subspace-managed fleet setup and also changing standalone `stargate
init`. The change stays in the existing Subspace fleet path.
