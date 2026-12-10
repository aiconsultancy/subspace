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

# Task 05: firewall audit

## Objective and coverage

Firewall access for the web account and audit reporting. Covers REQ-07.

## Scope and prerequisites

`lib/network.py`, `lib/runtime.py` render_firewall, `vm/audit.sh`.

## Work

- [x] Admit `ss-fleet-web` only to the named services' loopback ports.
- [x] Audit reports each listener in `web-listeners`, passing only private ones.

## Acceptance and verification

Tests in `tests/policy_test.py` and `tests/private_network_test.py` (A16).

## Evidence

Independently rerun by the coordinating agent on 4 December 2026 in `ubuntu:24.04` with the pinned Caddy 2.11.9 (checksum verified), with `git` and `jq` installed: policy, headscale, private_network, setup, memory, medical, toolchains, officer_code_gateway, agentsview, web, crew_mapping and fleet_checkout pass; sessions fails only `test_the_default_modes_render_byte_for_byte_as_before`, identically on origin/main 7a4889657. shellcheck clean.

- `policy_test.py` `SiteTests.test_the_web_server_reaches_only_the_services_its_sites_name`: the web UID appears only in the AgentsView and CLIProxyAPI rules its sites name, not the dashboard or Fleet API.
- `private_network_test.py` (35 tests OK in Linux) including `test_the_web_server_passes_only_on_its_recorded_private_site_listeners`: PASS lines for recorded IPv4 and IPv6 listeners, FAIL for an unrecorded Caddy listener and for a recorded public one (A16).
- smoke.sh: `check_shape` saw the web UID only in the AgentsView rule; the container lacked nftables privileges, so kernel enforcement was not exercised.
- Offline tests ran in an `ubuntu:24.04` container (Python 3.12.3) with `CADDY` set to the pinned Caddy 2.11.9 linux_arm64 binary (release SHA-256 matched `lib/releases.tsv`). `sessions_test.py` has one failure, `test_the_default_modes_render_byte_for_byte_as_before` (golden `stargate-gateway-agent-vireo.json`), which fails identically on origin/main 7a4889657.
