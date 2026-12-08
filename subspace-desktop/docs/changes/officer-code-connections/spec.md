---
from: intent.md
status: draft
created: "2026-12-07"
approval:
  by: null
  date: null
---

# Specification: OpenCode Web and client connections

## Scope, terms, and notation

This covers Subspace-managed fleets and the existing macOS OfficerCode Space.
An operator is a paired fleet administrator who can access the private operator
network. OfficerCode uses its own fleet selection. The active initiative and its
fleet assignments do not determine which fleet OfficerCode opens. OpenCode client
pairing, if used, signs an external client in to an officer's engine. It is
separate from pairing a device with Subspace or granting the embedded WebView
access.

The requirements use plain prose and a table of observable acceptance examples.
The selected fleet and officer determine which existing engine opens.

```text
┌─────────────────────────┐    Open OfficerCode    ┌────────────────┐
│                         │───────────────────────▶│ Officer Web UI │
│                         │                        └────────────────┘
│                         │
│                         │    Copy CLI details    ┌──────────────┐
│ Subspace fleet operator │───────────────────────▶│ OpenCode CLI │
│                         │                        └──────────────┘
│                         │
│                         │  Copy desktop details  ┌──────────────────┐
│                         │───────────────────────▶│ OpenCode Desktop │
└─────────────────────────┘                        └──────────────────┘
```

## Requirements

### REQ-01: Default-on private setup with an opt-out

When an operator runs fleet setup with the private operator HTTPS listener,
trusted TLS and fleet access settings in place, Caddy serves the fleet's
existing OpenCode engines unless the operator turns OfficerCode off. Officers
using other backends have no OpenCode route. Setup without those prerequisites
must not expose OpenCode. An explicit opt-out keeps the routes unavailable,
including after setup is reapplied, and leaves the engines and unrelated sites
alone. Reapplying the same settings does not create duplicate routes.

### REQ-02: Open an officer from the chosen fleet independently of other Spaces

A paired administrator on macOS can open OfficerCode and choose a fleet whose
private OfficerCode routes are configured in their profile. OfficerCode works
when it is the only enabled Space and when no initiative is selected. It uses
the shared profile and paired sign-in but does not read or change another
Space's selection. Switching an initiative elsewhere does not change the fleet
in OfficerCode, and choosing a fleet in OfficerCode does not change the active
initiative.

If more than one fleet in the profile has OfficerCode routes, show a **Fleet**
dropdown beside the officer picker. The dropdown shows the selected fleet and
lists only fleets with OfficerCode routes. Choosing another fleet updates the
officer picker to that fleet's roster. If only one fleet has routes, omit the
dropdown and go straight to its officers.

Selecting an officer loads that officer's OpenCode Web UI and sessions.
Changing officer or fleet must not show the previous officer's content as if
it belonged to the new selection. The existing operator access checks still
apply.

### REQ-03: Copy usable details for OpenCode clients

For a configured officer, Subspace Settings shows the fleet and officer the
copy action applies to. An authorised operator can copy the details needed for
both the OpenCode V2 CLI and OpenCode Desktop and see where to paste or use them.
Each client can connect to the selected officer's existing engine from a device
that can reach the private endpoint. An address that only works inside
Subspace's embedded WebView is not sufficient.

### REQ-04: Keep client access private

Copying connection details does not change network access or permissions.
Settings does not export the officer's server password or the embedded WebView
grant. If a client needs a one-time link, issuing it requires an explicit
operator action. Explain its expiry, single-use behaviour and access scope.
Do not put it in logs or persist it in Settings. If the route is disabled,
access is denied or issuance fails, do not report a successful copy of usable
credentials.

## Acceptance examples

| Requirements | Check |
| --- | --- |
| REQ-01 | Apply operator-ready setup without an enable flag and confirm the existing engines are reachable through private Caddy HTTPS. Reapply and confirm each officer still has one route. Opt out, reapply and confirm the routes no longer work while unrelated sites and the engines still do. |
| REQ-01, REQ-04 | Without private HTTPS prerequisites, no route becomes reachable. Requests from devices outside the operator network cannot reach the clients' endpoints. Non-administrators cannot obtain connection credentials in Settings. |
| REQ-02 | Start with OfficerCode as the only enabled Space, no initiative selected and one fleet with routes. Load a known session without a Fleet dropdown. Keep all other Spaces off and repeat with two fleets with routes and a third without. Confirm the dropdown lists only the two fleets with routes. Choose a different fleet and confirm the officer picker and page follow it without showing any previous session. Enable another Space and switch initiatives there. Confirm the OfficerCode selection stays put. |
| REQ-03, REQ-04 | Copy the details for a fictional officer and use them in the actual OpenCode V2 CLI and desktop app. Both open the same known officer session. Repeat with a different officer. If a one-time link is used, check that a redeemed or expired link cannot connect another client. |

## Desktop verification for REQ-02

See the [delivery record](delivery.md) for the desktop-only scope.

The macOS interaction tests exercise switching fleet and officer, discarding
the previous page title, and keeping the OfficerCode and initiative selections
independent.

The isolated macOS app captures show OfficerCode as the only enabled Space, with
[one fleet and no Fleet dropdown](evidence/single-fleet.png) and
[two eligible fleets in the dropdown](evidence/fleet-menu.png). The profile also
contains a fleet without OfficerCode routes. The capture is not paired and
does not open a live OpenCode session.

The [before capture](evidence/before.png) shows the same multi-fleet fixture
on `main`, where OfficerCode could not open without an initiative.

## Exclusions and unresolved decisions

No standalone `stargate init` changes, second Space, public listener or public
tunnel. This change removes the initiative dependency from OfficerCode; it does
not change how initiatives assign fleets in other Spaces.

The requester authorised the desktop-only REQ-02 on 8 December 2026. The
installer default and external connection details remain separate draft work.
The client authentication mechanism, URL layout and exact installer
settings belong in delivery planning. OpenCode documents different connection
flows for the [CLI and desktop app](https://opencode.ai/docs/cli/web/); the
checks above require both clients to work without assuming they accept the same
credential.
