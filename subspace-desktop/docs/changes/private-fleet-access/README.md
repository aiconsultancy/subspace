# Private fleet access

## Intent

Provide Desktop access to fleet services through its bundled Headscale
client, and make a fresh local demo usable within a single VM. Keep managed
service credentials at the fleet gateway and identify individual API callers
by their paired devices.

## Specification

- Install the network helper with release archives and as signed nested code
  in the macOS bundle. Resolve exact service addresses on the network assigned
  to the selected fleet.
- Allow an installation with private workstation networking to supply fleet
  service URLs independently of the embedded network.
- Read fleet service addresses from the profile or API. Keep explicit manual
  configuration for a service without a fleet-provided address.
- Use the Headscale route for managed Fleet Console and AgentsView access.
  The private gateway adds the upstream credential and restricts operator
  routes to read requests.
- Seed and pair the one-VM local demo. The coordinator listens on loopback
  and the installed certificate trust applies to the demo connections.
- Show the built-in Fleet Console’s own settings. Keep permission controls in
  separately installed Web Spaces.

## Delivery

- A fresh Ubuntu Lima VM ran the installer, then paired a locally signed
  Apple silicon Desktop app. The app read the seeded NAV project and signed
  into IRC. It repeated the checks after restarting without the spent
  enrolment key or owner invite.
- The IRC smoke fixture tests multiple seeded certificate accounts, channel
  membership updates and repeat provisioning. The installer keeps gateway
  access to its API loopback port scoped to the gateway account.
- The Go tests cover the scoped coordinator and private gateway. Desktop API,
  native Fleet clients and web Space tests cover retained behavior. The
  packaged helper builds for Apple silicon macOS, ARM64 and x64 Linux, and
  x64 Windows.
- The isolated Chrome test passed with an authenticated private tunnel and a
  separate direct connection for an unrelated fixture asset.

## Screenshots

Twilight Two fixture captures show
[Fleet Console before](evidence/fleet-console-before.png) and
[Fleet Console after](evidence/fleet-console-after.png) with a manually
configured endpoint. The built-in page keeps its enable switch and motion
setting. The settings fixture checks that the API address and token are
also hidden when the fleet supplies a Headscale-managed route.

## Tasks

- [x] Provision and seed a private local demo.
- [x] Bundle the Headscale helper automatically.
- [x] Pair owner and persist the device on Desktop.
- [x] Route fleet operator services and use fleet-supplied settings.
- [x] Verify local owner pairing, seeded data and IRC after restart.

## Paired management and device settings

Headscale settings show paired devices, export one-use enrolment files
and revoke access. Subspace denies a revoked device immediately. On a
deployment with managed Headscale, the API also removes its enrolled node.
Enrolment files combine an API pairing invite and a single-use network key.

The CLIProxyAPI Space requests a short-lived session for the selected fleet
with the paired administrator identity. Its gateway verifies the session,
then applies the management key locally. Existing Stargate and AgentsView
read access still follows the initiative and its fleet.

The Twilight Two [before capture](evidence/headscale-before.png) shows the
previous Settings navigation. The [Headscale settings capture](evidence/headscale-devices.png)
uses fixture devices and shows the administrator's account selector,
device status, revocation and invite controls.

- [x] Exercise paired administrator, member and device revocation checks
  against an isolated API database.
- [x] Verify the gateway with fixture TLS, a valid and invalid session, a
  same-origin management change and a rejected cross-origin change.
- [x] Open the deployed panel's web assets against the isolated gateway
  and confirm they reach the dashboard without asking for a management key.
- [x] Enrol and remove a userspace client against an isolated Headscale
  coordinator using the supported release.
- [x] Capture the Headscale settings page with an isolated paired fixture.
- [x] Verify separate workstation and operator invites against the coordinator.
- [ ] Verify the signed build and gateway on the target deployment.

### Board checklist

Fleet Console and AgentsView retain their existing identity, layout, artwork,
docks, search, tools, links, help and notification contracts. Their Settings
use existing shell fields. Normal loading, unavailable and retry states still
use shell feedback. The CLIProxyAPI and Previews entries use the existing
native Web Space registration, workspace and navigation policy. They do not
own processes, cache service data, add search records, request notifications,
publish contracts, or expose tools. Service selection follows the existing
initiative catalogue. See the
[connection profile guide](../../subspace/connection-file.md).

The [new member invite form](evidence/headscale-new-member-invite.png) shows
the administrator action before a display name is entered. It appears above
the device list so the action stays visible on a fleet with many devices.
During the same sign-in, reopening Settings after an invite finishes shows
the save result and loads the updated member list. If the main window is
reopened while the invite is still in progress, completion refreshes the
member list in the reopened window.
If the file could not be saved or a retry finds that the request already
committed, Settings selects the member created by that request for recovery.
