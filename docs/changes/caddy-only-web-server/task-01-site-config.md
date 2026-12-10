---
from: delivery.md
status: completed
created: "2026-12-04"
approval:
  by: Jack (delegated to the agent, "make the best choices")
  date: "2026-12-04"
depends-on: []
work-items: []
---

# Task 01: site config

## Objective and coverage

Add the `sites` array to `fleet.json` and refuse structural problems in `validate()`. Covers REQ-02 and the structural part of REQ-03.

## Scope and prerequisites

`lib/web.py`, `lib/runtime.py` validate. No prerequisites.

## Work

- [x] Add `web.config()` for the schema in delivery.md.
- [x] Refuse unspecified, public and non-private addresses, unknown upstreams, unavailable named upstreams, empty or malformed allow lists, read-gateway sources outside `allow`, duplicate hosts on one address and port (with officer code names) and fleet service ports.
- [x] Remove officer code proxy mode and `mockupPreviews.proxyUser`.

## Acceptance and verification

Unit tests in `tests/web_test.py` and `tests/policy_test.py` cover each refusal (A4).

## Evidence

Independently rerun by the coordinating agent on 4 December 2026 in `ubuntu:24.04` with the pinned Caddy 2.11.9 (checksum verified), with `git` and `jq` installed: policy, headscale, private_network, setup, memory, medical, toolchains, officer_code_gateway, agentsview, web, crew_mapping and fleet_checkout pass; sessions fails only `test_the_default_modes_render_byte_for_byte_as_before`, identically on origin/main 7a4889657. shellcheck clean.

- `python3 -B subspace-installer/tests/web_test.py`: ConfigTests pass (normalisation, 17 refusal cases including `0.0.0.0`, `::`, a public and a loopback address, unknown upstream, fleet port, empty allow, duplicate host with a site and with OfficerCode).
- `python3 -B subspace-installer/tests/policy_test.py`: 142 tests OK, including `SiteTests.test_sites_are_checked_against_the_fleet` and the proxy-mode refusals in `OfficerCodeTests` and `FleetPolicyTests`.
- Offline tests ran in an `ubuntu:24.04` container (Python 3.12.3) with `CADDY` set to the pinned Caddy 2.11.9 linux_arm64 binary (release SHA-256 matched `lib/releases.tsv`). `sessions_test.py` has one failure, `test_the_default_modes_render_byte_for_byte_as_before` (golden `stargate-gateway-agent-vireo.json`), which fails identically on origin/main 7a4889657.
- Approved-spec amendments reconciled: `dashboard` upstream kept; read-gateway sources must be in `allow` (as implemented); loopback addresses only with `overlayUser` (task-07); `api` upstream added (task-08). `web_test.py` 13 tests OK in ubuntu:24.04 with the pinned Caddy.
