# Self-hosted Headscale access

Subspace Desktop builds with embedded Headscale support can reach the
organisation's private HTTPS API and TLS IRC and the selected fleet's
services. One organisation can share the API, IRC and a coordinator across
several fleet VMs. Each workstation enrols with each coordinator it uses.
The API and IRC still authenticate people normally. Keep emergency SSH
reachable only over an administrator's private network.

Choose a coordinator the workstation and the fleet router can already
reach. A reachable local or organisation network can carry the connection
to a private coordinator. For remote users without that access, use the
dedicated public coordinator below. Tailscale or Cloudflare Zero Trust
are alternatives when the operator prefers a managed private network.
[Cloudflare's free plan](https://www.cloudflare.com/plans/zero-trust-services/)
serves small teams of up to 50 users.

## Prepare the coordinator

Use a dedicated Ubuntu 24.04 LTS VM with a static public IPv4 address and a
provider management channel that you have tested, such as Azure Run
Command, AWS Systems Manager or the cloud console. If the user asks you to
create the VM, use their confirmed account and size via the provider's
tools. Enable Secure Boot and a virtual TPM if the image and provider support
them. Put the coordinator on its own subnet or network and allow only
inbound TCP 443 in the provider firewall. Keep the fleet VM private.

Create a public DNS A record for the coordinator. When using Cloudflare DNS,
set the record to **DNS only**. Let's Encrypt uses TLS-ALPN-01 and Headscale
uses a custom protocol upgrade on the same TCP 443 listener, so use direct
TLS to the coordinator. The built-in relay is for enrolled nodes and the
configuration needs no public STUN port.
[Headscale reverse proxy requirements](https://headscale.net/stable/ref/integration/reverse-proxy/)
and [Headscale TLS](https://headscale.net/stable/ref/tls/).

From the Subspace checkout, review the plan. Then send
`subspace-installer/vm/headscale.sh` with the same four arguments through the
provider's management channel and run it as root on the coordinator. A
checkout on the coordinator can use the same `install.sh` command without
`--dry-run`. The script closes SSH, so execute it through the tested
management channel.

```sh
./install.sh headscale --dry-run headscale.example.com 203.0.113.42 10.20.0.4 10.20.0.5
```

The script updates Ubuntu from its configured repositories, enables
unattended Ubuntu security updates and installs a checksum-pinned stable
Headscale release. It runs Headscale under a dedicated system account and
systemd sandbox, limits local administration to its UNIX socket and loads a
default-drop host firewall. Reboot through the management channel if setup
reports that Ubuntu requires it. Check that the firewall and Headscale units
are active afterwards. Verify trusted TLS from another machine.

```sh
curl --fail https://headscale.example.com/health
```

## Private coordinator on an existing network

Reuse a reachable Headscale coordinator when the organisation already runs
one. Otherwise the same coordinator installer can bind only to a private
IPv4 address and accept TCP 443 only from the specified private source
CIDR. Use a dedicated Ubuntu host or guest the clients and fleet router can
reach over the existing network. With a ZTNA connector, use the source
addresses the coordinator sees. Keep its provider firewall private as well.

Supply a certificate for the coordinator DNS name and its private key on
that host. Both Desktop and the fleet router need to trust the issuing
CA. This mode uses the supplied certificate, including on reruns. Manage
certificate renewal through the same organisation's certificate process.

```sh
sudo ./install.sh headscale --dry-run --private-cidr 10.30.0.0/24 \
    --tls-cert /run/coordinator.crt --tls-key /run/coordinator.key \
    headscale.example.com 10.20.0.2 10.20.0.4 10.20.0.5
```

Use the same settings without `--dry-run` through the coordinator's
tested management channel. The coordinator installer closes SSH on that
host. The desktop still uses Headscale for service traffic, including
when its route to the coordinator runs over ZTNA.

The [one-VM local demo](../INSTALL.md#install-on-a-local-vm) installs a
loopback-only coordinator in the fleet VM. The installer creates the demo
certificate, seeds the workspace and supplies the owner pairing profile.
This setup needs no public DNS record or second VM.

## Enrol the private router

The API and IRC must have private IPv4 addresses that the router itself can
reach and valid certificates for the names Desktop uses. The two services
can share an address. Use a production sign-in provider for the API. For an
installer-managed API, see
[direct private access](private-access.md#an-existing-private-network) for
its production sign-in and listener requirements. Verify from the intended
router that TCP 443 and 6697 reach the correct listeners before enrolling it.

On the coordinator, use the local CLI from a private administrator session.
Create the two Headscale roles once. Create a short-lived, single-use key
with the router tag and transfer it via your approved secret delivery
channel. Keep both the source and destination files private. With a
provider-run command that keeps its output, use an approved secret store or
encrypt the key before it leaves the coordinator.

```sh
umask 077
hs() {
    sudo -u subspace-headscale /usr/local/bin/subspace-headscale \
        --config /etc/subspace-headscale/config.yaml "$@"
}
hs users create router
hs users create workstation
hs users list
hs preauthkeys create --user ROUTER_ID --tags tag:router --expiration 20m --output json \
    | jq -er .key >router.key
```

On the fleet VM or an existing private host with the required path, install
the router. The key file must be root-owned with mode 0600. Remove your
copies of the key after the device joins. The router uses an unprivileged
userspace Tailscale service, advertises the specified host routes and does
not change the host's firewall or SSH policy.

```sh
sudo ./install.sh headscale-router headscale.example.com 10.20.0.4 10.20.0.5 /run/router.key
```

## Optional operator HTTPS gateway

A fleet with an existing private HTTPS gateway can offer its operator
services over the same private network. Use a private address distinct
from the API and IRC addresses. Give it only virtual hosts intended for the
operators and keep their existing application authentication. Access is
to the gateway's HTTPS listener, including the names it serves on that
address and port.

On a new coordinator, pass the gateway address as the fifth argument.
On the private router, pass the same address with `--operator-gateway`.
The operator and workstation roles both get the API and IRC. Only the
operator role gets TCP 443 on the gateway. Create the `operator` user on the
coordinator and issue its one-use keys only to authorised administrators.
Leave the extra address out for ordinary API and IRC access.

```sh
./install.sh headscale --dry-run headscale.example.com 203.0.113.42 10.20.0.4 10.20.0.5 10.20.0.6
sudo ./install.sh headscale-router --operator-gateway 10.20.0.6 \
    headscale.example.com 10.20.0.4 10.20.0.5 /run/router.key
```

Verify the gateway's trusted HTTPS origins from an operator device. Verify
that an ordinary workstation cannot reach the gateway.

### OfficerCode

**OpenCode** is an optional macOS Space for paired admirals and fleet admins. It
opens one officer's OpenCode Web UI at a time without requiring an initiative.
If the profile includes more than one fleet with OfficerCode routes, choose
the fleet in the Space. Each officer's existing OpenCode service keeps its own
Linux user, workspace and sessions.

Register OfficerCode in the fleet's [service metadata](#register-services-and-migrate-a-fleet),
enable the `pairing` sign-in provider and configure
`FLEET_MANAGEMENT_SESSION_SECRET_FILE` (or its environment-value equivalent).
The API issues five-minute sessions and checks both the paired device and the
person's current grant. CLIProxyAPI and OfficerCode sessions have separate scopes.

On the fleet VM, add this block to the installer's `fleet.json`. Use the
private operator gateway address advertised by the Headscale router. Arrange
trusted certificates for the exact officer names or a wildcard for the
configured suffix and set `apiOrigin` to an address the VM can reach. The
fleet's web server binds the private address on HTTPS port 443, beside any
[operator sites](../subspace-installer/README.md#operator-sites) there.
Reapply the installer when the certificate is renewed so the web server
receives the updated files.
Use a distinct `domain` suffix for each fleet so their officer addresses can
coexist in one Desktop profile.

```json
"officerCode": {
  "address": "10.20.0.6",
  "domain": "code.fleet.example.com",
  "fleetId": "00000000-0000-4000-8000-000000000001",
  "apiOrigin": "https://api.example.com",
  "tlsCertificate": "/etc/private-tls/officer-code.crt",
  "tlsPrivateKey": "/etc/private-tls/officer-code.key"
}
```

Keep port 443 private to operator devices. The browser sends the scoped
Subspace session cookie, and only the web server sends the engine password to the
officer's loopback service.
If the VM uses the guided installer's default inbound firewall, retain its
private TCP 443 allowance or use the existing private ingress policy.

Review the installer dry run before applying. Merge the generated
`/etc/subspace-fleet/officer-code-sites.json` into each operator's
`fleet_sites` map in `embedded-network.json`, keeping the other service
addresses in that map. Merge the entries from
`/etc/subspace-fleet/officer-code-network.json` into the matching coordinator's
`operator_https` map.
Restart Subspace, open **OpenCode**, and select the fleet if prompted. Check
that switching officers shows their separate OpenCode sessions. Verify that
the addresses are inaccessible to an ordinary workstation and that the
gateway rejects new requests using an expired or revoked operator session.
The gateway checks a streaming connection when it opens. The Desktop closes
its WebView if it loses the session or cannot renew it.

### Pair OpenCode Desktop with a fleet

Use a device that can reach the fleet's private operator HTTPS network.
The [OpenCode setup guide](../integrations/opencode-fleet-pairing/README.md)
covers the bundled installer in Subspace, package installation and terminal sessions.

1. Deploy the API version that implements fleet grants and apply its database
   migrations. Give the relevant operator a fleet grant that includes the
   pairing option.
2. Set `openCodePairing: true` in the installer's `officerCode` object and
   apply the private gateway configuration. Each route checks the paired
   credential against the API for its own officer before sending a request
   to the loopback engine. The installer configures the gateway to accept
   the OpenCode Desktop renderer origin and the request headers used by
   version 2.5.1 to load session messages. Desktop requests use the paired
   credential. Embedded browser requests use their existing session cookie.
   This opt-in caps HTTP responses on that private
   listener at five minutes and sets the same limit on paired WebSockets.
   Use a separate bind address for sites that need longer responses.
3. Confirm that the gateway refuses an unpaired client, then publish the
   [service metadata](#register-services-and-migrate-a-fleet). The generated
   `openCodeRoster` includes the officer IDs, names, HTTPS origins and crew names.
4. In Subspace, open **OpenCode**, choose **Pair OpenCode Desktop…** and copy the fleet link.
   In OpenCode Desktop, choose **Pair a Subspace fleet…** from **Add server**
   and paste it once. Open an existing officer session on each server and
   confirm that its messages load. Open an existing crew session on each server
   that has crew.

The link lasts up to five minutes. Its code stays in the URL fragment until
the extension sends it in the redemption request body. Each officer receives
a different device password, valid for up to 30 days. Removing the paired
operator's device or pairing grant invalidates future gateway
requests. The issuing operator may also revoke the whole pairing. An open
stream can continue until its five-minute limit. Reconnecting checks access again.

To stop issuing links and refuse existing paired credentials, set
`openCodePairing` to `false`, apply and publish the updated service metadata.

## Enrol Subspace Desktop

For each workstation, create a fresh key for the `workstation` user. The
network policy grants its enrolled devices API TCP 443 and IRC TCP 6697.

```sh
hs preauthkeys create --user WORKSTATION_ID --expiration 20m --output json \
    | jq -er .key >workstation.key
```

With a Desktop build that supports embedded networking, write this
`embedded-network.json` alongside its `connection.json` in the Subspace
application data directory. Configure the HTTPS API origin and identity
provider as usual in `connection.json`.

```json
{
  "control_url": "https://headscale.example.com",
  "api_address": "10.20.0.4",
  "irc_host": "irc.example.com",
  "irc_port": 6697,
  "irc_address": "10.20.0.5"
}
```

Place the device key next to it as `embedded-network.key`, restricted to
that workstation's user. Desktop consumes the key after enrolment. Start
Desktop with the previous VPN or SSH tunnel disconnected and verify
authenticated API and IRC access. Remove a retired device through the
coordinator's local Headscale CLI.

For fleets across several networks, see the Desktop
[connection file](../subspace-desktop/docs/subspace/connection-file.md).
Use distinct TLS names for destinations reached through different
coordinators. Configure a shared API and IRC once on the network that
reaches them.

### Invite and remove devices from Desktop

Open **Settings › Headscale** on a paired device. You can see and revoke
your own devices and invite another one. Fleet administrators can also
issue recovery invites for existing members who have lost access. Choose
**Invite new member** when the server offers it, enter their display name
and optional email, and save the invite file. The recipient joins as a
member. If a request times out, retry from the same form. If the member
was already added, choose them from the member list to issue a recovery
invite. Administrators can also use the
[pairing invite endpoint](../subspace-api/README.md#invites).

To let Desktop issue a single enrolment file for a new device, enable
managed Headscale on the Subspace API. Configure the following on the API
host for the organisation that owns the coordinator.

| Setting | Value |
| --- | --- |
| `HEADSCALE_COORDINATOR_URL` | The coordinator's HTTPS origin, also used by the Desktop profile |
| `HEADSCALE_ORGANISATION_ID` | The Subspace organisation's UUID |
| `HEADSCALE_WORKSTATION_USER` | The existing Headscale user for ordinary workstations |
| `HEADSCALE_OPERATOR_USER` | Optional Headscale user for administrator devices when the private gateway requires an operator route |
| `HEADSCALE_API_KEY_FILE` | A private server-side file containing a Headscale API key |

Use [Headscale's API key tooling](https://headscale.net/stable/ref/api/) on
the coordinator. Keep the key off workstations. This API configuration
manages one coordinator for one organisation. Desktop learns the managed
coordinator after signing in to that organisation. The API must be able to reach
the coordinator over HTTPS. Enrol a first owner with the deployment's
bootstrap procedure. Use its paired profile to issue enrolment files.

Send each enrolment file privately to its intended recipient. It contains
two single-use credentials and the network profile. On the recipient's
machine, with Desktop closed, import it into a fresh profile. For example,
on macOS Beta, run:

```sh
"/Applications/Subspace (Beta).app/Contents/MacOS/subspace" \
  --import-enrolment ~/Downloads/subspace-enrolment.json
```

Use the executable for your installed channel. Open Desktop and verify
that it reaches the API and IRC. Delete the enrolment file once it has
been used.

Revoking one of these devices ends its API access immediately. The API
then removes the enrolled node from Headscale and Desktop reports the
result. For a device enrolled through a separate Headscale key, remove
its node in Headscale as well. Configure the existing operator user when
administrators need an operator-only route as described in
[Optional operator HTTPS gateway](#optional-operator-https-gateway).
The Headscale role is assigned when the invite is created. Losing the
administrator role withdraws pending operator invites. Revoke an already
paired device to remove its enrolled operator route after the role changes.

### Coordinator QR code

With `qrencode` installed, print or export the connection address locally:

```sh
./install.sh headscale-qr https://headscale.example.com
./install.sh headscale-qr --png https://headscale.example.com > coordinator.png
```

The QR contains the coordinator's HTTPS URL. It can supply the address
during phone setup. Keep device enrolment and the person's Subspace
pairing invite in the authorised device-pairing flow. The one place a
pairing invite travels in a URL is the fragment of a `subspace://pair#`
link, which no server receives. A pairing link's QR code carries the invite
and any pre-auth key. Print it only locally, for the person it is for. The
link is single use and valid for 5 minutes, so discard it after use.

## Maintain the coordinator

Ubuntu security updates run unattended. Schedule reboots when required.
Before updating Headscale, read its release and upgrade notes and back up
`/etc/subspace-headscale` and `/var/lib/subspace-headscale` while the service
is stopped. Keep the backups private because the state includes device
registrations and private keys. Update to a Subspace installer revision
with the desired stable Headscale release, then rerun setup with the same
endpoint and routes. It preserves the installed access policy and validates
the release checksum and configuration before restarting the service. Check the TLS endpoint, enrolment and one
existing workstation after the upgrade.
[Headscale upgrade documentation](https://headscale.net/stable/setup/upgrade/).

### Fleet service access

Serve Stargate and AgentsView through the fleet's enrolled overlay node. Use
the Headscale ACL to admit enrolled workstations to the private HTTPS port.
The upstream APIs bind to loopback. Keep their keys in owner-only files on
the server.

The fleet's web server serves this as
[operator sites](../subspace-installer/README.md#operator-sites) on a loopback
listener that the overlay node publishes with its TCP forwarding, for example
`tailscale serve --tcp=443 tcp://127.0.0.1:18444`. Every request then
arrives from loopback. A `fleetRead` site checks the signed-in person's fleet
grant with the Subspace API before it sends the service credential. Name the
overlay node's Linux account in
`overlayUser`: the installer lets only that account, root and the operators
reach the loopback port. Configure a TLS certificate that covers the names the
Desktop profile uses, even when those names only route through Headscale, and
put it with the service tokens in the secrets directory's `sites/` folder.
Set `apiOrigin` to an HTTPS name that resolves from the fleet VM and uses a
certificate the VM trusts. Set `origin` to the HTTPS origin the client uses
through the overlay.

```json
"sites": [
  {
    "name": "fleet-api",
    "hosts": ["fleet.example.com"],
    "address": "127.0.0.1",
    "port": 18444,
    "overlayUser": "subspace-headscale-router",
    "upstream": "stargate",
    "certificate": "fleet.crt",
    "key": "fleet.key",
    "allow": ["127.0.0.1/32"],
    "paths": ["/api/v1/"],
    "fleetRead": {
      "fleetId": "00000000-0000-4000-8000-000000000001",
      "apiOrigin": "https://api.example.com",
      "origin": "https://fleet.example.com",
      "credential": "stargate-token"
    }
  },
  {
    "name": "sessions",
    "hosts": ["sessions.example.com"],
    "address": "127.0.0.1",
    "port": 18444,
    "overlayUser": "subspace-headscale-router",
    "upstream": "agentsview",
    "certificate": "fleet.crt",
    "key": "fleet.key",
    "allow": ["127.0.0.1/32"],
    "fleetRead": {
      "fleetId": "00000000-0000-4000-8000-000000000001",
      "apiOrigin": "https://api.example.com",
      "origin": "https://sessions.example.com",
      "credential": "agentsview-key"
    }
  }
]
```

Each site admits GET, HEAD and OPTIONS and refuses connection upgrades. The
gateway validates a bearer session against the API for this fleet, service
and client-facing HTTPS origin. It checks every request, so an unavailable
API, missing service registration, or expired or revoked grant stops new
requests. It then replaces the session with the stored upstream bearer token
and strips cookies and `X-API-Key`. Stargate serves paths under `/api/v1/`.
A response or stream already open can continue until it ends or disconnects.
List private origins in Desktop's `operator_https` when the overlay needs
explicit routing.

#### Stargate web reads

For a new hosted fleet, use a private Stargate HTTPS site with `fleetRead`
as above. When provisioning the fleet, set `fleet.fleetApiUrl` and
`fleetAccess.services.stargate` to the site's canonical HTTPS origin. Use
the same origin for the installer's `--fleet-api-url`. The fleet's
certificate and key must cover that name.

On upgrade the installer migrates Stargate `readGateway` sites to
`fleetRead`, using the existing listener and credential. The fleet UUID
and hosted API origin must agree across the configured fleet services.
An overlay listener also needs its published HTTPS origin in
`api.fleetApiUrl` (set by `--fleet-api-url` in setup). If the installer
cannot determine these settings, configure `fleetRead` on a single
Stargate site and remove its `readGateway` block. Use a client that
supports fleet grants before switching the site.

The hosted API needs private DNS, TLS trust and a route to the site's HTTPS
origin. Include the API's actual source addresses in the site's `allow`
and keep the route private. For an existing fleet, use the [Stargate
registration on the API host](../subspace-api/docs/fleet-access.md#upgrade-and-register-services)
with the same fleet UUID and exact HTTPS origin the installer reports.
After installing, use an account with the fleet grant to open a live crew
diff in the web app. Confirm that an account without a fleet grant is
refused before handing over the fleet.

#### Register services and migrate a fleet

Before changing a read site, confirm that every client using it can call
`POST /api/v1/fleets/{fleetId}/service-read-session` with a `service` of
`stargate` or `agentsview` and send the returned session as a bearer token.
Desktop profiles that rely on `headscale_service_auth` cannot do this by
changing the profile alone. Keep those sites on the existing configuration
until the clients support the exchange.

1. Upgrade the Subspace API and apply its migrations. Configure
   `FLEET_MANAGEMENT_SESSION_SECRET_FILE` for signed sessions. Enable
   `pairing` for workstation access. On
   first provisioning of a new fleet, a root operator can include
   `"fleetAccess": { "bootstrapOwner": { "role": "fleetAdmin" } }` in the
   [`auth:provision-fleet` specification](../subspace-api/README.md#provisioning-a-fleet-for-setup).
   This gives the pairing organisation's owner the initial fleet grant.
   Add `"officerCode": true` inside `bootstrapOwner` only if that person
   also needs OfficerCode.
   For an existing fleet, establish grants before cutover. A sole owner can
   use the [one-time host import](../subspace-api/docs/fleet-access.md#upgrade-and-register-services)
   before the first grant. Provisioning reruns cannot restore revoked grants.
2. Prepare a configuration that replaces each migrating `readGateway`
   with `fleetRead`. Remove any second operator site for each of those
   upstreams. Update clients that send a Stargate token directly to use a
   signed fleet read session before the switch. Confirm that there is no
   separate proxy or tunnel reachable by the managed users that serves the
   same data with a shared key. Keep the Headscale ACL, loopback isolation
   and the service tokens in place.
3. Review the installer dry run. Leave the current sites serving traffic.
   When adding only Stargate, follow the
   [Stargate registration instructions](../subspace-api/docs/fleet-access.md#upgrade-and-register-services)
   for `--stargate-for` and skip the replacement below. This preserves current
   sessions and OpenCode pairings. For a full replacement, prepare the [complete service catalogue](../subspace-api/docs/fleet-access.md#upgrade-and-register-services)
   on the API host. Use the planned `fleetRead.origin` values for `stargate`
   and `agentsview`. Preserve the other services, including the OpenCode
   roster. For example, a fleet with only the two read services uses this file.

   ```json
   {
     "stargate": "https://fleet.example.com",
     "agentsview": "https://sessions.example.com"
   }
   ```

   On an API host managed by the installer, run this command as root.

   ```sh
   sudo subspace-setup register-fleet-services "$fleet_uuid" - < services.json
   ```

   On an independently hosted API, run
   `bun run --silent auth:provision-fleet --services-for "$fleet_uuid" < services.json`
   as root with the API's database settings. The command replaces the fleet's
   service registration and preserves its grants. A full replacement that changes the catalogue
   invalidates existing OpenCode pairings. Plan for users to pair again.
4. As an observer, request a session for each planned origin and verify
   the [gateway check](../subspace-api/docs/fleet-access.md#api-behaviour)
   returns 204 with that origin. Verify refusal for a user without a grant.
   If either check fails, leave the current sites in place.
5. Apply the reviewed installer configuration. Export the installed catalogue
   with `sudo subspace-fleetctl service-metadata "$fleet_uuid"` and compare
   its `stargate` field with the HTTPS origin submitted to `--stargate-for`.
   For a full replacement, compare only the services on this VM with their
   entries in the file from step 3. The export covers only this VM. Keep
   the complete current API catalogue, including services managed elsewhere.
   To withdraw a route, remove it from the fleet configuration, reapply,
   then remove only that route from the saved complete API catalogue and
   publish the result.
   A changed replacement invalidates OpenCode pairings.
6. Remove the migrated origins from `headscale_service_auth` in Desktop
   profiles. That setting selects legacy network-only access. Open the fleet
   with a client that supports fleet grants. Check each migrated service with an
   observer, with an enrolled member who has no grant, and again after
   revoking the observer's grant.

An `observer` can read Stargate and AgentsView. A `fleetAdmin` can manage
fleet grants. For an `admiral` or `fleetAdmin`, OfficerCode,
OpenCode Desktop pairing and provider administration each require an
explicit grant option as well as an enabled service. The fleet VM stores
service metadata only. The API stores people and their permissions.

Other upstreams with `readGateway` keep their network-only access. A
Headscale TCP forward presents one network source to Caddy. Anyone who can
reach that source under the ACL can read through such a site using its
shared upstream credential.

### CLIProxyAPI management

CLIProxyAPI is optional. To enable paired administration in Desktop,
serve the fleet's CLIProxyAPI on a private HTTPS name and register the
fleet's provider service in the [service metadata](#register-services-and-migrate-a-fleet).
Give each operator a fleet grant with the providers option. Provide the API
a private random signing secret of at least 32 bytes through
`FLEET_MANAGEMENT_SESSION_SECRET_FILE`.

On the fleet VM, declare a `cliproxy`
[operator site](../subspace-installer/README.md#operator-sites) with a
`management` block in `fleet.json`:

```json
{
  "name": "cliproxy",
  "hosts": ["proxy.fleet.example.com"],
  "address": "10.20.0.6",
  "upstream": "cliproxy",
  "certificate": "fleet.crt",
  "key": "fleet.key",
  "allow": ["10.20.1.5/32"],
  "management": {
    "fleetId": "00000000-0000-4000-8000-000000000001",
    "apiOrigin": "https://api.example.com",
    "pairedOnly": true
  }
}
```

The installer turns on CLIProxyAPI's control panel, which CLIProxyAPI keeps in
its own home, and gives the web server the fleet's CLIProxyAPI management key,
the secrets directory's `proxy-management-key` or one it generates. The key
stays in a root-owned file the web server reads; CLIProxyAPI's own config holds
only its bcrypt hash, the raw config file is not served through the site, and
the key is never printed, logged or sent to the browser.
The web server checks each paired session with the Subspace API, supplies the
key to CLIProxyAPI on loopback, and refuses changes from other origins.

Review the dry run, apply, and check that
`https://proxy.fleet.example.com/subspace-management/bootstrap.js` returns
HTTP 200 and that an unauthenticated request to `/paired-management.html`
redirects to sign-in.

In the Desktop network profile for this fleet, set `cli_proxy_api` to
`https://proxy.fleet.example.com/paired-management.html` and set
`cli_proxy_session` to `true`. Include the origin in the operator HTTPS
allowlist. A paired operator with provider access can then open the Space.
With `pairedOnly: true` the site serves only the paired panel and its
management requests. Agents on the fleet retain their loopback model API.
Legacy sites that omit `pairedOnly` also accept the upstream management key
directly. Plan to replace the old `FLEET_MANAGEMENT_FLEETS`,
`FLEET_OFFICER_CODE_FLEETS` and `FLEET_OPENCODE_PAIRING_ROSTERS` environment
configuration with registered services and explicit grants when migrating.
