---
from: intent.md
status: approved
created: "2026-12-04"
approval:
  by: Jack
  date: "2026-12-04"
---

# Specification: One web server on fleet VMs: Caddy

## Scope, terms, and notation

Behaviour of a fleet VM's web serving after any installer run, and of the
AICD deployment after migration. Requirements use REQ IDs; acceptance
examples cite them.

- **Web server:** any process that terminates HTTP or HTTPS for clients in
  front of the fleet's services. On a fleet VM that is only the one Caddy
  process the installer runs. The fleet's application services (Stargate,
  AgentsView, CLIProxyAPI, OpenCode, the Subspace API) listen on loopback and
  are not web servers in this sense. A TCP pass-through that does not
  terminate HTTP, such as the private-network haproxy, is not one either.
- **Operator site:** a private HTTPS name the operator declares in
  `fleet.json`, served by the web server in front of a fleet service.
- **Allowed sources:** the client addresses (CIDRs) a site accepts, such as
  the private-network routers.
- **Read gateway:** a site option that gives named sources read-only access
  using a stored service credential instead of their own.

## Requirements

### REQ-01: One web server process

After an install or rerun, the VM runs exactly one web-server process, the
installer's Caddy. It serves mockup previews, the officer code view, every
operator site and, on a local demo VM, the demo's API endpoint. The
installer, the Desktop network helper and the Subspace docs install,
configure, build or recommend no other HTTP server for a fleet: the Go
`cmd/fleet-gateway` is removed, and `docs/teams.md` names only
`cloudflared` or a site on the fleet's Caddy for the Teams endpoint. Previews and the officer code view keep their current addresses,
headers, authentication and responses.

### REQ-02: Operator sites from `fleet.json`

An operator declares each site in `fleet.json` with: one or more hostnames;
a private listen address and port, or a loopback address for a site that
Headscale overlay forwarding publishes; an upstream (a named fleet service:
`stargate` for Stargate's Fleet API, `dashboard` for its read-only dashboard,
`agentsview`, `cliproxy`, `previews`, `api` for a Subspace API on the VM
(development sign-in routes always refused), or a loopback port);
certificate and key file names in the secrets directory; a non-empty list of
allowed sources; and optional allowed path prefixes and methods. Every run
renders the declared sites. A rerun keeps them. A site removed from
`fleet.json` stops being served on the next run.

### REQ-03: Validation before anything changes

The dry run and the install refuse, naming the site and the reason, and apply
nothing, when a site: listens on a non-private or unspecified address
(`0.0.0.0`, `::`, a public address) or one the VM does not own (loopback is
allowed only as stated in REQ-02); has a missing
or unreadable certificate or key, a key not owner-only, or a certificate that
is expired or does not cover every hostname; repeats a hostname on the same
address and port; names an unknown upstream; has an empty allow list; or uses
an address and port another process already listens on (the refusal names
that process).

### REQ-04: Access and TLS behaviour

- From an allowed source, a request to a site's hostname reaches its upstream.
- From any other source, the site answers 403 and does not contact the
  upstream.
- A TLS connection to a site listener for a hostname no site declares is
  refused during the handshake.
- A path outside the site's allowed prefixes answers 404; a method outside
  its allowed methods answers 403.
- Sites accept TLS 1.2 and 1.3 only, over HTTP/1.1 or HTTP/2. HTTP/3 is not
  offered.

### REQ-05: Read gateway

A site may name read-gateway sources, which must also be in its allowed
sources, and an owner-only service credential file per upstream. For a
request from a read-gateway source:

- GET, HEAD and OPTIONS reach the upstream with `Authorization` set to the
  stored credential, and the request's cookies and `X-API-Key` removed.
- Any other method answers 403. (403 everywhere a method is refused: the
  refusal depends on who asks, not on what the resource supports.)

Requests from the site's other allowed sources pass with their own
credentials. Replacing the credential file and rerunning setup sends the new
credential and never the old one.

### REQ-06: CLIProxyAPI management panel

The paired-management panel works at its HTTPS origin as it does with the
current nginx include, served by the web server. The management key is the
installer's own `proxy-management-key`; it is never printed or logged, and
never sent to the browser.

### REQ-07: Firewall and audit

The web server's account may reach the loopback fleet services its sites
name, and no other fleet service. `./install.sh audit` reports every site
listener with its address and passes only when each is private.

### REQ-08: Documentation

`INSTALL.md`, `docs/private-access.md`, `docs/headscale.md` and the installer
README describe private HTTPS names as operator sites in `fleet.json`. No
Subspace page or installer file tells an operator to install or configure
nginx on a fleet VM.

### REQ-09: AICD fleet migrated

`aicd-fleet-vm` serves Stargate, AgentsView, the CLIProxyAPI panel, previews
and the read gateway through operator sites under `fleets.aicd.io` names
(`aicd.previews.aicd.io` for previews), with the current certificates' Key
Vault handling and the current allowed sources: the Tailscale routers
`10.40.3.5` and `10.40.3.6`, the Cloudflare connector `10.40.3.4`, and the
VM itself for the read gateway. Private DNS resolves each name, AICD's
Desktop profile and the deployment repository use the new names, the
`*.platform.nett.works` fleet names stop being served, and no `nginx*`
package remains on the VM.

### REQ-10: `saturn` without nginx

`aicd-fleet-vm-2` is installed with operator sites from the start and never
has an `nginx*` package.

## Acceptance examples

| # | REQ | Case | Pass when |
|---|---|---|---|
| A1 | 01 | Fresh install with previews, officer code and two sites | `pgrep -c caddy` is 1; no process other than Caddy and the private-network haproxy listens on 80/443, and none terminates HTTP; preview and officer code checks from the installer's smoke test pass unchanged |
| A1b | 01 | Local demo VM | One Caddy process serves the demo API endpoint; no second Caddy unit |
| A1c | 01 | `git grep -n cmd/fleet-gateway` in the repository | No matches outside `docs/changes` |
| A2 | 02 | Rerun after adding a site | The new hostname answers; earlier sites still answer |
| A3 | 02 | Site deleted from `fleet.json`, rerun | Its hostname's handshake is refused |
| A4 | 03 | Site with `"address": "0.0.0.0"` | Dry run exits non-zero naming the site; served config unchanged |
| A5 | 03 | Certificate missing a declared hostname | Same as A4, naming the hostname |
| A6 | 03 | nginx still listening on the site's address | Same as A4, naming `nginx` |
| A7 | 04 | Request from `10.40.3.6` (allowed) | 200 from upstream |
| A8 | 04 | Request from an unlisted source | 403; upstream log shows no request |
| A9 | 04 | SNI `unknown.example`, and an undeclared name the loaded certificate covers, client verification off | Handshake refused by the server in both cases |
| A10 | 04 | `curl --tlsv1.1 --tls-max 1.1` | Handshake refused |
| A11 | 04 | POST to previews site (GET only) | 403 |
| A12 | 05 | GET via read-gateway source with a cookie | Upstream sees the stored token, no cookie |
| A13 | 05 | POST via read-gateway source | 403 |
| A14 | 05 | Credential file replaced, rerun | Upstream sees only the new token |
| A15 | 06, 09 | Open the CLIProxyAPI panel from an allowed device on AICD (needs the live API), through each declared hostname | Panel loads and manages accounts; key absent from page source, logs and setup output |
| A16 | 07 | `./install.sh audit` with sites | Lists each site listener, passes |
| A17 | 08 | `git grep -i nginx` in installer and fleet-VM docs | No matches outside changelogs and this change folder |
| A18 | 09 | From a Tailscale device: each `fleets.aicd.io` name | Same responses as the old names; `dpkg -l 'nginx*'` on the VM lists none installed |
| A19 | 10 | On `aicd-fleet-vm-2` after install | `dpkg -l 'nginx*'` lists none installed; sites behave as A7–A16 |

## Exclusions and unresolved decisions

Excluded: the nginx `tls-proxy` in the Subspace API pod on AKS; automatic
certificate issuance (ACME) on fleet VMs; HTTP/3; any public listener.

Amended at approval (Jack, 4 December 2026): `dashboard` upstream; read-gateway
sources inside `allow`; the installer's own management key; haproxy
exempt as a TCP pass-through; A15 moved to the AICD migration; every web
server in scope, including the local demo's Caddy and `cmd/fleet-gateway`;
403 for refused methods.

Decided by the agent under the owner's delegation ("make the best choices",
4 December 2026): an `api` upstream so the local demo's API endpoint is served
by the one Caddy instead of a second server; loopback sites require an
`overlayUser` naming the overlay node's account.

Unresolved, owner Jack, to settle before delivery approval:

- The exact `fleets.aicd.io` hostnames (proposed
  `stargate.aicd.fleets.aicd.io`, `agentsview.aicd.fleets.aicd.io`,
  `cpa.aicd.fleets.aicd.io`, and the officer code origins under the same
  zone) and whether new certificates can be issued for them by DNS-01.
