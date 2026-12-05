---
from: spec.md
status: approved
created: "2026-12-04"
approval:
  by: Jack (delegated to the agent, "make the best choices")
  date: "2026-12-04"
work-items: []
---

# Delivery: One web server on fleet VMs: Caddy

## Outcome and scope

The installer runs one Caddy process, `subspace-fleet-web.service` as the
`ss-fleet-web` account, from one rendered `/etc/subspace-fleet/web/Caddyfile`.
It serves mockup previews, the officer code view, operator sites declared
in `fleet.json` and, on a local demo VM, the demo API's name. The installer's
nginx helper (`./install.sh cliproxy-management`), every nginx instruction in
the installer and its fleet-VM docs, the Desktop network helper's Go
`cmd/fleet-gateway`, the local demo's own Caddy and the Teams page's "another
HTTPS reverse proxy" are removed (approved spec: every web server is in scope).
The private-network haproxy stays: it is a TCP pass-through and does not
terminate HTTP.

In scope: REQ-01 to REQ-08. Out of scope: REQ-09 (AICD migration) and REQ-10
(`saturn` install), which use this delivery once it ships.

PR #190 was squash-merged into main at head 9c994f132 (merge commit
9f650e089), before the second round of model reviews finished. The fixes for
that round's findings (task-10, "Follow-up: model reviews of 9c994f132") land
in a follow-up PR from `fix/web-sites-review-findings`, on top of #194
(94247f937). #194 had partly fixed the guided Fleet API planning for fleets
with `fleetCheckout`; the follow-up replaces that with one decision
(`fleet_api_choice()`) for the plan, its check, the install and the rename.

## Implementation approach

**Operator sites in `fleet.json`.** A new top-level `sites` array:

```json
"sites": [
  {
    "name": "fleet-api",
    "hosts": ["stargate.fleet.example.com"],
    "address": "10.20.0.6",
    "port": 443,
    "upstream": "stargate",
    "certificate": "fleet.crt",
    "key": "fleet.key",
    "allow": ["10.20.1.5/32", "10.20.1.6/32"],
    "paths": ["/api/"],
    "methods": ["GET", "OPTIONS"],
    "readGateway": {"sources": ["10.20.0.6/32"], "credential": "stargate-read-token"},
    "management": {"fleetId": "00000000-0000-4000-8000-000000000001", "apiOrigin": "https://api.example.com"}
  }
]
```

- `name`: unique label used in messages and file names (`[a-z0-9-]`, up to 32).
- `hosts`: one or more lowercase DNS names.
- `address`, `port` (default 443): a private IPv4 address (10/8, 172.16/12,
  192.168/16, 100.64/10) or IPv6 ULA (fc00::/7), or a loopback address for a
  site with `overlayUser`. The port may not be a fleet service port.
- `overlayUser` (optional): the Linux account of the overlay node whose TCP
  forwarding publishes the site (amended REQ-02). Only such a site listens on
  loopback; the fleet firewall lets only that account, root and the operators
  reach that listener (address and port), and one listener has one overlay
  account. The account must exist when the installer checks the host; on a
  fresh local demo VM, `subspace-setup --dry-run` reports it missing, and the
  real run creates it before its preflight.
- `upstream`: `stargate` (Stargate's Fleet API, needs `stargate.api`),
  `dashboard` (Stargate's read-only dashboard, amended REQ-02),
  `agentsview` (needs it on), `cliproxy`, `previews` (needs previews on),
  `api` (the Subspace API on this VM: `memory.localApi` or a loopback
  `api.url` on port 3000; `/api/v1/auth/dev` always gets 404 and the API sees
  the client's `Host`) or a loopback port number that is not a fleet
  service's. `api` and `overlayUser` are approved (spec REQ-02).
- `certificate`, `key`: file names in `<secrets-dir>/sites/`. Installed as
  root-only copies in `/etc/subspace-fleet/sites/`; a rerun without a secrets
  directory keeps the installed copies, like other secrets.
- `allow`: non-empty list of CIDRs. Requests from other sources get 403.
- `paths` (optional): allowed path prefixes; others get 404.
- `methods` (optional): allowed methods; others get 403. `GET` implies `HEAD`.
- `readGateway` (optional): `sources` (each must also be in `allow`, amended REQ-05) and
  `credential`, a bearer token file in `<secrets-dir>/sites/`. Not for
  `previews` or a `management` site.
- `management` (optional, `cliproxy` only): turns on the paired CLIProxyAPI
  panel (REQ-06).

**One process, one config.** `lib/web.py` owns the web server: `config()`
checks the sites and resolves each one's loopback target from one table,
`web.UPSTREAMS` (upstream name to fleet service key); `site_files()`,
`check_files()` (certificates through `openssl x509`/`pkey` on standard input)
and `check_host()` (the one overlay-account check) run in prepare and the dry
run; `render()` returns a `Plan` (files for the web server's group, the
Caddyfile, the adapted JSON, the TLS listeners and whether a privileged port is
needed) and does no I/O beyond `caddy adapt` on standard input; `migrate()` is
the upgrade from the replaced servers (their files, earlier previews' group,
shared once by `web.share_previews()`, which install.sh's activation runs
(`runtime.py share-previews`) after every fallible step and just before the
units start: it stops the old publisher, walks with `os.fwalk` changing each
entry through a descriptor opened with `O_NOFOLLOW`, writes the
`web-previews-shared` marker only after systemd confirmed the stop and the
walk completed, and starts the publisher again if the walk fails;
`install.sh --no-systemd` activates nothing, so it shares nothing,
and the local demo's old gateway unit, which it hands to the installer's
retired units). `runtime.render_web()` only writes the plan and the unit. The
Caddyfile is: one global
block (`admin off`, `persist_config off`, `auto_https disable_redirects`,
`servers { protocols h1 h2 }`), then the loopback preview block
(`http://:<port>` bound to `127.0.0.1`), the officer code blocks and one block
per operator site. `lib/mockups.py` and `lib/officer_code.py` return only
their site blocks. Caddy merges blocks on the same address and port into one
listener and picks the certificate by SNI. The Caddyfile adapter always adds
a catch-all TLS connection policy, which would complete the handshake for an
undeclared name that a loaded certificate covers (a wildcard or another SAN),
so the render adapts the Caddyfile with the pinned Caddy, drops that policy
and runs the resulting `caddy.json`; unknown SNI then fails in the
handshake. Each TLS site uses `tls <cert> <key> { protocols tls1.2 tls1.3 }`.
The unit gets `CAP_NET_BIND_SERVICE` when it has a TLS listener.

The old `preview` and `officer-code` units retire through the existing
retired-units path. The officer code proxy mode (`proxyPort`, `proxyUser`) and
`mockupPreviews.proxyUser` (`--preview-proxy-user`) only existed for a second
server in front of Caddy and are removed; the validator names the replacement.

Previews stay published by `preview-publisher` as `ss-fleet-preview`. Its
store becomes readable by the web server through the group: the preview home
is `2750 ss-fleet-preview:ss-fleet-web`, the publisher runs with `UMask=0027`,
and each run converges existing entries to that group and mode. A `previews`
site serves the same files directly (`/p/*` file server, everything else 404),
so there is no loopback hop.

**Site block order** (one `route`): source not in `allow` (or read-gateway
sources) → 403; path outside `paths` → 404; method outside `methods` → 403;
read-gateway source with a method other than GET, HEAD or OPTIONS → 403;
read-gateway source → upstream with `Authorization: Bearer <token>` and
`Cookie` and `X-API-Key` removed; otherwise → upstream with the client's own
headers. Proxied loopback upstreams get `Host` set to the upstream address,
as nginx's default `proxy_pass` did; the dashboard requires it.

**CLIProxyAPI panel (REQ-06).** A `cliproxy` site with `management` renders
the nginx include's routes in Caddy:

- `/paired-management.html`: the session check is a `reverse_proxy` to
  `<apiOrigin>/api/v1/fleets/<fleet>/management-session/check` with the
  `subspace_management_session` cookie as the bearer (as the officer code view
  does). Denied → 302 to `/subspace-management/sign-in-required`; allowed →
  CLIProxyAPI's `/management.html` with the bootstrap script inserted after
  the first `<head>`. Stock Caddy has no `sub_filter`, so a `templates` page
  fetches the panel with `httpInclude` (an internal request, matched by its
  `Caddy-Templates-Include` header and loopback source) and splits it at the
  first `<head>`. Unusual template delimiters and an empty template root keep
  the panel's own text inert.
- `/subspace-management/bootstrap.js`: the existing script, `private, no-store`.
- `/subspace-management/sign-in-required`: 401.
- `/v0/management*` and `/v8/management*` with `Authorization: Bearer
  subspace-managed-session`: same-origin check for non-GET/HEAD, session
  check, then CLIProxyAPI with the management key, `X-Management-Key`,
  `Cookie` and upstream `Set-Cookie` removed; other credentials pass through
  with `Cookie` removed.

The management key is the installer's existing `proxy-management-key`
(amended REQ-06). With a management site, proxy.json holds only its bcrypt form
(cost 10, from `caddy hash-password` through `web.management_hash()`, kept in
the root-only `web.MANAGEMENT_HASH` file while the key is unchanged and removed
when the panel is off), because the panel can read proxy.json back and CLIProxyAPI cannot
write its own hash under `ProtectSystem=strict`; Caddy refuses the raw
`config.yaml` routes; the plaintext key is a root:ss-fleet-web 0640 file Caddy
reads per request; and the unit sets `MANAGEMENT_STATIC_PATH` to
`/var/lib/subspace-fleet/proxy/static`, as CLIProxyAPI otherwise downloads its
panel beside its read-only config. It is generated when absent, embedded only
in the root-owned, `0640 root:ss-fleet-web` Caddyfile, never printed. With a
management site the installer turns CLIProxyAPI's control panel on.

**Fleet service ports.** `validate()` resolves every fleet service's loopback
port once, on or off and with its default, into one table keyed like
`web.UPSTREAMS` and the firewall (dashboard, proxy, agentsview,
agentsview-history, previews, stargate-api, subspace-api, subspace-agent-api,
postgres). The services a site may name are the enabled subset; the ports a raw
upstream may not use are all of them, plus `loopback_api_ports(api)` (url,
agentUrl, agentMcpUrl) and the engines' ports (`ENGINE_PORTS`, shared with
`allocate_ports`). `LOOPBACK_HOSTS` (localhost, 127.0.0.1, ::1) is the one
loopback host set in `runtime.py` and `fleet_setup.py`. The unit gets
`CAP_NET_BIND_SERVICE` only when a rendered listener is below 1024.

**Validation (REQ-03).** `validate()` refuses structural problems (non-private
or unspecified address, unknown upstream, empty `allow`, duplicate hostname on
an address and port, including the officer code names). Prepare and the dry
run then read each site's files and refuse a missing or non-owner-only file,
an unparsable or expired certificate, one that does not cover a host, a key
that does not match, an address the VM does not own (bind test) or a port
another process listens on (`ss -ltnpe`; the refusal names the process; fleet
accounts' own listeners are not conflicts). Both run before `install.sh`
changes anything.

**Firewall and audit (REQ-07).** `network.rules` admits `ss-fleet-web` only to
the loopback ports of the fleet services its sites name (`web.services()`), and
a chain of its own (`network.web_rules()`, output priority -110, before
Docker's DNAT rewrites a published loopback port) sends every new TCP or UDP
connection it opens to this host (`fib daddr type local`) or to Docker's
bridges (`docker0`, `br-*`) to a list of exact destinations: its sites'
targets and the officer code view's engines on 127.0.0.1, DNS over TCP and UDP
to the resolvers, and HTTPS only to the addresses the management sites' and
OfficerCode's `apiOrigin` resolve to at install time (`web.egress()`), so it
cannot reach an engine, local Ergo (on loopback or its container's address) or
any unnamed service. Its listeners' replies belong to connections others
opened and are never matched. The kernel test
(`tests/web_firewall_kernel_test.py`, in its own network namespace, only
where `SUBSPACE_KERNEL_TEST=1` marks a disposable host; smoke-container.sh
runs it when nftables works there) runs full requests through a loopback
Caddy listener and checks a bridged service and UDP.
It also writes `/etc/subspace-fleet/web-services`, those services one per line,
which `subspace-setup` reads to admit `ss-fleet-web` to the Subspace API's port
3000 in the lockdown's agent isolation. The installer's own firewall cannot own
that port: the isolation table rejects non-operators at priority -110, before
Docker's DNAT and before the fleet table, and a reject in one base chain is
final. The render writes
`/etc/subspace-fleet/web-listeners` (one `address port` per TLS listener);
`audit.sh` reports each Caddy listener found there as PASS when private and
FAIL otherwise, and FAILs a recorded listener that Caddy does not hold.

**Guided setup order.** `subspace-setup` decides once whether Stargate gets its
Fleet API (`fleet_api_choice()`: `--stargate-api`, a release from v0.40.0, or
a pinned commit's tree), and the plan, its check and the install all use that
decision, so a `stargate` site is checked as installed; `--stargate-api on`
with a source that lacks it is refused before anything is planned. The
installer's check (`preflight`) runs on every real run before private ingress
is removed or quiesced, before the isolation is applied and before the API
changes. Every guided run, dry runs included, holds a setup-wide lock
(root's `/run/subspace-setup.lock`, created 0600 and refused if another account owns it; a non-root dry run, which changes nothing, takes none) and works on a private copy of the inputs
(`Staging`): a real run publishes the files it changed into the live inputs,
each atomically, only once the check has passed, and refuses if the live
inputs changed meanwhile; Key Vault gets a new value only then, and the
officers' IRC certificate fingerprints are printed only then. A refused,
failed or killed run, before publishing begins, leaves the live inputs as
they were; one killed during the final replaces can leave a mix of new and old
files for those few renames, which the next real run (it clears the staging
area) publishes over. Setup refuses
symbolic links in the inputs (their root included); a publish first prepares
every file and every folder the run made in setup's own area beside the inputs
(`/root/.fleet.setup`, marked as setup's, cleared only by real runs), then
looks at the live inputs once more and replaces nothing if they changed, and
only then replaces and renames; setup writes new Key Vault values just before
publishing, and after publishing reads and
writes the installer's inputs (`fleet.json`, `fleet.secrets.json`,
`fleet.secrets/`) and the toolchain record only through a guard
(`setup_inputs.Guard`, from setup's own reader and writer), which refuses any
change setup did not make when setup uses that file and, for all of them, just
before the install, folder modes included: the installer installs exactly what
the check accepted or setup wrote since, from a root-only copy made right after
that last check and verified against the guard's record as it is made, and
the run's later steps get that installed configuration. `irc-tls/` and
`api-irc-auth/` stay the live paths `fleet.json` names (the installed fleet
keeps using them): setup made them, and the guard checks them at the copy;
the installer reads them live. Editors that ignore the lock
can still save in the instant between setup's last look and its replace; the
README gives `sudo subspace-setup edit [FILE]` (setup's own lock) as the way to
edit the inputs safely.
Accepted exception (owner's decision): a refused run can leave the local
demo's overlay account, created before the check only for an explicitly
requested local demo because the check needs it; it is idempotent and a
system account with no home or files, and setup says so when it creates it.
Until ingress is off the saved answers keep the old `privateNetwork`. A site cannot take private ingress's address and port
in the run that removes it (the installer's host check still sees haproxy):
remove ingress first, then add the site. Site ports and
raw upstreams are also checked against the engines' allocated ports
(`engine-ports.json`), naming the officer, even while an engine is stopped.

**Overlay sites replace `cmd/fleet-gateway` (REQ-01, REQ-02).** The Go gateway
served per-hostname services on a loopback TLS listener that an overlay node
publishes, read-only (GET, HEAD, OPTIONS), with its own bearer per service and
the client's `Authorization`, cookies and `X-API-Key` removed; Stargate only
under `/api/v1/`. The same is now a set of loopback operator sites with
`overlayUser`, `allow` and `readGateway.sources` both `127.0.0.1/32` (every
forwarded request arrives from loopback) and the service token as the
`credential`; the Stargate site adds `paths: ["/api/v1/"]`. Refused methods get
403 where the gateway sent 404 (approved: 403 everywhere a method is refused).
The gateway's undocumented `subspace-api` kind maps to the `api` upstream. The
gateway was never built or packaged: the helper's build script builds and
tests only the module root package's binary (`go build .`, `go test ./...`).

**Local demo (REQ-01, A1b).** `subspace-setup` adds a `local-demo-api` site
(`api.subspace.test` on `127.0.0.1:18444`, `overlayUser`
`subspace-local-network`, upstream `api`, `allow` `127.0.0.1/32`) and
generates its certificate (EC P-256, CA:FALSE, as the demo script did) in
`/root/fleet/fleet.secrets/sites/` and creates the overlay account, both on
the real run before its preflight (a dry run checks a planned certificate in a
scratch copy of the secrets directory). `ss-fleet-web` reaches the API's port
3000 through `lockdown.sh isolate --port-user` once the installer has recorded
`subspace-api` in `web-services` (the existing second isolation pass). The
old `subspace-local-gateway.service` is exempt from the port check as a
replaced server and retired by the installer (`web.migrate()`).
`vm/local-demo-network.sh` no longer installs Caddy or a gateway unit; it
checks the site exists, keeps `tailscale serve --tcp=443 tcp://127.0.0.1:18444`
and its `/health` check against the new certificate, and the host installer
fetches that certificate for the Desktop profile.

**Teams (REQ-01).** `docs/teams.md` names only `cloudflared` for the public
`/api/messages` path and says a site on the fleet's Caddy is not supported
for it, because public listeners are excluded.

**Docs (REQ-08).** `INSTALL.md`, `docs/private-access.md`, `docs/headscale.md`
and the installer README describe operator sites; `fleet_setup.py`'s port hint
and `audit.sh`'s comment drop nginx.

## Acceptance criteria

- [x] REQ-01: render produces one Caddy unit and one Caddyfile with the preview and officer code blocks; the old units retire (A1).
- [x] REQ-01: the local demo's API name is a site of the one Caddy; the demo script installs no Caddy (A1b; rendering and setup tested, not run on a Lima VM).
- [x] REQ-01: `cmd/fleet-gateway` is removed and `git grep -n cmd/fleet-gateway` finds nothing outside `docs/changes` (A1c); `docs/teams.md` names only `cloudflared`.
- [x] REQ-02: loopback sites only with `overlayUser`, reachable only by that account, root and the operators.
- [x] REQ-02: declared sites render; a removed site disappears from the Caddyfile; installed files survive a rerun without a secrets directory (A2, A3).
- [x] REQ-03: refusals for `0.0.0.0`, a public address, an unowned address, a missing or non-owner-only file, an expired certificate, an uncovered host, a duplicate host, an unknown upstream, an empty allow list and an occupied port naming its process (A4–A6).
- [x] REQ-04: Caddy refuses unknown SNI, a covered-but-undeclared name and TLS 1.1 server-side, answers 403 for other sources and methods and 404 for other paths (A7–A11).
- [x] REQ-05: read-gateway sources get the stored token without cookie or API key; other methods 403; a new token replaces the old (A12–A14).
- [x] REQ-06: the panel routes behave as the nginx include did, through every declared hostname; the key appears only in the web server's configuration. A15 itself moved to the AICD migration (REQ-09).
- [x] REQ-07: firewall rules admit the web account only to named services; the audit lists site listeners (A16).
- [x] REQ-08: `git grep -i nginx` finds nothing in the installer and fleet-VM docs outside `docs/changes/` (A17).

## Verification

- `shellcheck subspace-installer/*.sh subspace-installer/tests/*.sh subspace-installer/vm/*.sh`, `bash -n` on changed scripts.
- Network helper: `bash subspace-desktop/scripts/build-network-helper.sh --test` (Go from `go.mod`), `go vet`, and a build for the host target.
- Offline tests: `python3 -B subspace-installer/tests/<name>_test.py` for policy, headscale, private_network, sessions, setup, memory, medical, toolchains, officer_code_gateway, agentsview, crew_mapping, fleet_checkout, subspace_irc, subspace_token, deployment_repo, plus a new `web_test.py`, compared with origin/main in the same container.
- `caddy validate` of rendered Caddyfiles with the pinned Caddy 2.11.9, and a live run of a rendered site (SNI, TLS 1.1, allow list, paths, methods, read gateway, panel injection) in `web_test.py` when Caddy is on `PATH`.
- `subspace-installer/tests/smoke.sh` in Docker when available.

Results are recorded in each task's Evidence. `smoke.sh` passed every step up to the local IRC scenario (`fixture.py local`), which fails with `Update the custom [agents.opencode] dirs to match the fleet sources.` on origin/main 7a4889657 as well, so the steps after it were not exercised.

## Dependencies, risks, and release conditions

- AICD's current `fleet.json` uses officer code proxy mode and `mockupPreviews.proxyUser`; the installer refuses both after this change, so REQ-09 must switch them in the same rollout.
- The panel injection depends on Caddy's `templates` `httpInclude` behaviour (loopback remote address, `Caddy-Templates-Include` header), checked live in `web_test.py`.
- Previews published while an old publisher is still running (between render and restart) keep `0600` modes until the next run converges them.
- Release with the next installer release; operators must move nginx sites into `sites` before upgrading.
- The development sign-in block relies on no other API route starting with `/api/v1/auth/dev`; a future route there would be refused by every `api` site.
- Only `subspace-setup` reconciles the lockdown's exception for the API's port; the README says to run it after adding or removing an `api` site.
- The whole Caddy configuration is first adapted at render, after prepare. Port 80, the one site setting Caddy refuses that validate() did not, is now refused up front; adapting in prepare would need the pinned Caddy before install.sh has installed it.
- The previews file server follows symlinks. Stargate's publisher (`scripts/preview-store.ts`, `preview-bundle.ts`) writes regular files only (staged symlinks and hard links are refused) and its only symlinks point at its own bundles, so serving another file needs the publisher's account; Caddy has no option to refuse symlinks there.
- The local demo was not run end to end (it needs a Lima VM and downloads Headscale); its parts are tested offline.
- Follow-up (deferred from the code review, F4): render Caddy's JSON directly instead of a Caddyfile adapted by `caddy adapt` and patched to drop its catch-all TLS policy. That also replaces the site blocks' string splicing, such as the `header_up Host` line the `api` and other upstreams share (`web.site_block`).
- An existing local demo VM gets a new API certificate on its next setup run; the host installer refreshes the Desktop profile's `api_ca_pem` on the same run.

- Follow-up (owner, 5 December 2026): `lib/runtime.py` (~5,000 lines) and `vm/fleet_setup.py` (~4,800) are too large. Split them by concern in a separate behaviour-preserving PR after this one merges, with byte-identical rendering as the check.

## Tasks

- [task-01-site-config.md](task-01-site-config.md): `sites` schema and structural validation.
- [task-02-site-files-and-host-checks.md](task-02-site-files-and-host-checks.md): secrets files, certificate and host checks, staging.
- [task-03-single-caddy.md](task-03-single-caddy.md): one Caddy unit and Caddyfile, site blocks, read gateway.
- [task-04-cliproxy-panel.md](task-04-cliproxy-panel.md): CLIProxyAPI paired-management site.
- [task-05-firewall-audit.md](task-05-firewall-audit.md): firewall and audit.
- [task-06-docs.md](task-06-docs.md): documentation and nginx removal.
- [task-07-overlay-sites-and-fleet-gateway.md](task-07-overlay-sites-and-fleet-gateway.md): loopback overlay sites and removal of `cmd/fleet-gateway`.
- [task-08-local-demo-and-teams.md](task-08-local-demo-and-teams.md): the local demo's API on the one Caddy; Teams guidance.
- [task-10-model-review-fixes.md](task-10-model-review-fixes.md): the model reviews' findings on PR #190 (panel asset path, management key at rest, preflight before ingress, raw-port guard, and the P2/P3 list).
- [task-09-review-structure.md](task-09-review-structure.md): the code review's structural fixes (web rendering in `lib/web.py`, one upstream table, no cross-process planned accounts).
