---
status: in-progress
author: Jack (owner), drafted by Claude Opus 5.5 (agent)
created: "2026-12-04"
approval:
  by: Jack
  date: "2026-12-04"
work-items: []
---

# Intent: One web server on fleet VMs: Caddy

## Problem and reason to act

Fleet VMs run two web servers. The installer pins and runs Caddy for mockup
previews and the officer code view. Operators who want private HTTPS names
(Stargate, AgentsView, the CLIProxyAPI panel, previews) are told to add
nginx in front of those loopback services, and AICD did. Each web server is
its own attack surface, patch stream and configuration language. The owner
wants one web server: "I don't really like the idea of using multiple web
servers, it's just increasing the attack vector."

The nginx2root disclosure (18 November 2026: five remotely triggerable
memory-corruption bugs in nginx, plus a kernel bug that turns a worker
foothold into root) shows the cost. AICD's VM was patched and its
configuration avoided the vulnerable features, but each new nginx advisory
needs the same triage for a server the fleet would not need if Caddy, which
the installer already ships, served these names.

## Affected users and systems

- **Operators following the Subspace docs.** `INSTALL.md`,
  `docs/private-access.md` ("nginx with internal host names") and
  `docs/headscale.md` recommend nginx for private HTTPS names.
- **The installer.** `subspace-installer/lib/cliproxy-management/install.py`
  generates an nginx include for the CLIProxyAPI management panel.
  `vm/fleet_setup.py` and `vm/audit.sh` mention nginx listeners. Caddy already
  runs from `lib/runtime.py` for previews (`127.0.0.1:8090`) and the officer
  code view, as separate processes.
- **AICD's fleet** (`aiconsultancy/subspace-aicd` and `aicd-fleet-vm`). nginx
  1.24 serves eight sites on 10.50.60.5 and 10.50.60.10: Stargate,
  CLIProxyAPI, AgentsView, previews on `previews.platform.nett.works` and
  `aicd.previews.aicd.io`, the officer code view and the Headscale read
  gateway. Each site restricts clients by source IP to the Tailscale routers
  and the Cloudflare connector. The repository holds `fleet/previews.nginx.conf`,
  `fleet/headscale-read-gateway.conf` and their runbooks, which have drifted
  from the live configuration.
- **The new `saturn` fleet** on `aicd-fleet-vm-2`, not yet installed.

```text
Today                                       Wanted
client ─▶ nginx :443 ─▶ Caddy :8090          client ─▶ Caddy :443 ─▶ loopback service
               │      ─▶ Stargate :8070                (one process, installer-managed)
               └─────▶ AgentsView, CPA …
```

## Desired outcome and success measures

- A fleet VM runs one web server, Caddy, as a single installer-managed
  process. Operators add private HTTPS names through a supported installer
  setting, not by hand-editing a second server.
- The Subspace docs and installer helpers describe and generate only Caddy.
  No guidance or generated file refers to nginx on a fleet VM.
- `aicd-fleet-vm` serves every current hostname with the same certificates,
  source restrictions and behaviour, through Caddy, and nginx is removed
  from it.
- `saturn` never gets nginx.

Success: `nginx` appears in neither the Subspace installer nor its docs for
fleet VMs; on both AICD VMs `dpkg -l nginx\*` lists nothing, one Caddy
process listens on the private addresses, and each hostname answers as
before for allowed sources and refuses others.

## Constraints and exclusions

- Listeners stay on private addresses only, never `0.0.0.0`; the VM lockdown
  and the Azure NSG rules stay as they are (INSTALL.md rule 4).
- Certificates for private names keep coming from the operator (DNS-01,
  stored in Key Vault for AICD). No public ACME challenge on fleet VMs.
- Per-site source-IP allow lists must carry over exactly.
- An installer rerun must not drop operator-added sites.
- No compatibility layer: remove the nginx guidance and helpers rather than
  keeping them as an alternative (repository engineering principles).
- Excluded: the nginx `tls-proxy` container in the Subspace API pod on AKS
  (`subspace-aicd/deploy/api`). It runs on a different host and is out of
  scope for this change.

## Evidence and open questions

Evidence: Cloudflare's [nginx2root write-up](https://blog.cloudflare.com/nginx2root/);
Ubuntu USN-9159-1 and USN-9182-1; `nginx -T` and package state on
`aicd-fleet-vm` (4 December 2026: `1.24.0-2ubuntu7.21`, no HTTP/2, HTTP/3,
resolver, mirror, SSI or mail; TLS 1.0 and 1.1 still enabled); the
`subspace-aicd` commits `8e27ebe` and `7ff9030` that added nginx.

Decisions recorded at acceptance (Jack, 4 December 2026):

1. **One Caddy per VM.** The previews and officer code view processes merge
   into the same instance as the private HTTPS names.
2. **The Headscale read gateway keeps all of its behaviour:** clients
   arriving through the VM's own Headscale router get read-only (GET, HEAD,
   OPTIONS) access with a stored service token in place of their own
   credentials and their cookies and API keys removed; other methods from that
   route are refused; other clients keep their own credentials. (Corrected
   after reading `fleet/headscale-read-gateway.conf`: an earlier draft
   described it as per-client token checks.)
3. **Site definitions live in `fleet.json`** and the installer renders them
   into its one Caddy configuration. The deployment repository holds the
   definition without secrets; certificates and keys stay in the secrets
   directory (from Key Vault for AICD). Owner asked the agent to choose; this
   keeps one config owner and survives reruns.
4. **AICD moves to `fleets.aicd.io` names** during the migration, leaving
   `*.platform.nett.works` for fleet services.
