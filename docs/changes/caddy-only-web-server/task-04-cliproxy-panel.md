---
from: delivery.md
status: completed
created: "2026-12-04"
approval:
  by: Jack (delegated to the agent, "make the best choices")
  date: "2026-12-04"
depends-on: ["task-03-single-caddy.md"]
work-items: []
---

# Task 04: cliproxy panel

## Objective and coverage

Serve the CLIProxyAPI paired-management panel from a `cliproxy` site with `management`. Covers REQ-06.

## Scope and prerequisites

`lib/web.py`, `lib/runtime.py` render_proxy and extra_snapshot, root `install.sh`; delete `lib/cliproxy-management/install.py` and `gateway.conf.in`.

## Work

- [x] Render the panel, bootstrap, sign-in and management API routes.
- [x] Use the installer's `proxy-management-key` (amended REQ-06), generating it when absent; turn the control panel on.
- [x] Remove the `cliproxy-management` command.

## Acceptance and verification

Live test of the panel injection, sign-in redirect and key substitution against fixtures (A15).

## Evidence

Independently rerun by the coordinating agent on 4 December 2026 in `ubuntu:24.04` with the pinned Caddy 2.11.9 (checksum verified), with `git` and `jq` installed: policy, headscale, private_network, setup, memory, medical, toolchains, officer_code_gateway, agentsview, web, crew_mapping and fleet_checkout pass; sessions fails only `test_the_default_modes_render_byte_for_byte_as_before`, identically on origin/main 7a4889657. shellcheck clean.

- `web_test.py` `LiveSiteTests` (pinned Caddy): `/paired-management.html` without a session 302 to `/subspace-management/sign-in-required` (401); with a session, the panel with the bootstrap script inserted after the first `<head>` and `Cache-Control: private, no-store`; the panel request carried no cookie or authorisation; `bootstrap.js` 200 `application/javascript`; paired management calls reached CLIProxyAPI with the management key and without `Cookie` or `X-Management-Key`, and `Set-Cookie` was removed; a cross-origin PUT 403, a same-origin PUT 200; a wrong session 401; a caller's own key passed through without cookies; the key absent from the session-check requests and the Caddy log.
- `policy_test.py` `SiteTests.test_a_management_site_turns_on_the_cliproxy_panel` passes.
- Not run: CLIProxyAPI's real panel, which needs a fleet with a signed-in Subspace API. The approved spec moved A15 to the AICD migration (REQ-09).
- Offline tests ran in an `ubuntu:24.04` container (Python 3.12.3) with `CADDY` set to the pinned Caddy 2.11.9 linux_arm64 binary (release SHA-256 matched `lib/releases.tsv`). `sessions_test.py` has one failure, `test_the_default_modes_render_byte_for_byte_as_before` (golden `stargate-gateway-agent-vireo.json`), which fails identically on origin/main 7a4889657.
- Review fix: the write-origin check accepted only the first hostname. It now accepts the HTTPS origin of every declared host (with the port when not 443). Live test with a two-host panel site (`cpa`, `cpa2`): a PUT with each host's own origin reaches CLIProxyAPI; `https://evil.example.com`, the origin without the port and the `http://` origin get 403 without reaching it.
